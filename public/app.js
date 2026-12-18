// Voice assistant web app: talks to this app's own server over one WebSocket.
// The server holds the conversation and calls KiriTTS and Claude; this page
// handles the microphone, the speaker, and the screen.

import { MicCapture, StreamPlayer } from './audio.js';
import { offerWebMcpTools } from './webmcp.js';

const $ = (id) => document.getElementById(id);

const ui = {
  app: $('app'),
  brandName: $('brand-name'),
  conn: $('conn'),
  connLabel: $('conn-label'),
  newChat: $('new-chat'),
  openSettings: $('open-settings'),
  banner: $('key-banner'),
  bannerText: $('key-banner-text'),
  bannerOpen: $('banner-open'),
  bannerDismiss: $('banner-dismiss'),
  orb: $('orb'),
  stateLabel: $('state-label'),
  live: $('live'),
  start: $('start'),
  startLabel: $('start-label'),
  ptt: $('ptt'),
  interrupt: $('interrupt'),
  hint: $('hint'),
  log: $('log'),
  empty: $('empty'),
  emptyWake: $('empty-wake'),
  emptySkills: $('empty-skills'),
  jobs: $('jobs'),
  composer: $('composer'),
  message: $('message'),
  toasts: $('toasts'),
  // settings
  dialog: $('settings'),
  closeSettings: $('close-settings'),
  welcome: $('welcome'),
  kiriKey: $('kiri-key'),
  kiriKeyHint: $('kiri-key-hint'),
  claudeKey: $('claude-key'),
  claudeKeyHint: $('claude-key-hint'),
  remember: $('remember-keys'),
  testKeys: $('test-keys'),
  keyResult: $('key-result'),
  voice: $('voice'),
  voiceHint: $('voice-hint'),
  preview: $('preview-voice'),
  speed: $('speed'),
  speedOut: $('speed-out'),
  style: $('style'),
  styleHint: $('style-hint'),
  language: $('language'),
  bargeIn: $('barge-in'),
  activation: $('activation'),
  wakePhrases: $('wake-phrases'),
  wakeHint: $('wake-hint'),
  micDevice: $('mic-device'),
  assistantName: $('assistant-name'),
  persona: $('persona'),
  vocabulary: $('vocabulary'),
  webSearch: $('web-search'),
  model: $('model'),
  effort: $('effort'),
  webmcpStatus: $('webmcp-status'),
  personaCount: $('persona-count'),
  skillsSettings: $('skills-settings'),
  services: $('services'),
  memorySettings: $('memory-settings'),
  memory: $('memory'),
  recapAt: $('recap-at'),
  memoryUsage: $('memory-usage'),
  notes: $('notes'),
  notesHint: $('notes-hint'),
  forget: $('forget'),
  fileTemplate: $('file-template'),
};

const STORE = {
  settings: 's2s.settings.v1',
  keys: 's2s.keys.v1',
  mic: 's2s.mic.v1',
  welcomed: 's2s.welcomed.v1',
  banner: 's2s.banner-dismissed.v1',
};

const app = {
  defaults: {},
  server: { hasKiriKey: false, hasClaudeKey: false, model: '', wakeSeconds: 30 },
  configured: null, // what the server reported after our last configure
  models: [], // the Claude models to choose from: { id, label, about }
  settings: {},
  settingsRev: 0, // the last change of settings the server told this page about (see applyPushed)
  keys: { kiri: '', claude: '' },
  remember: false,
  micDevice: '',
  ws: null,
  reconnectDelay: 500,
  wantListening: false, // the user pressed Start
  listening: false, // the server's speech recognition is live
  serverState: 'idle',
  turns: new Map(), // turnId -> transcript bubble
  pttPressed: false, // key or button is down
  pttHeld: false, // ...and the server was told to record
  pttStartedAt: 0,
  lastSystem: { text: '', at: 0 },
  awake: false, // wake-phrase mode: it heard a phrase, and answers without one for now
  quiet: false, // it was told to stop listening: it waits for a wake phrase, whatever the settings say
  detached: false, // another tab or window took the saved conversation over
  connectedBefore: false,
  notesDirty: false, // notes typed in Settings that the server hasn't confirmed yet
  jobs: new Map(), // job id -> { job, el, ... }: the cards of the background jobs
  services: new Map(), // service name -> its row in Settings
};

const RECAP_LINE = 'The older part of this conversation was recapped here, so it can keep going.';
const NOTES_UPDATING = 'Writing notes from your last conversation…';

// ───────────────────────────── audio ─────────────────────────────

const player = new StreamPlayer({
  onSegmentStart: (turnId, segment) => send({ type: 'playback', event: 'segment', turnId, segment }),
  onDone: (turnId) => send({ type: 'playback', event: 'done', turnId }),
});

const mic = new MicCapture({
  onChunk: (pcm) => {
    if (!app.listening || app.ws?.readyState !== WebSocket.OPEN) return;
    if (app.settings.inputMode === 'ptt' && !app.pttHeld) return;
    app.ws.send(pcm);
  },
  onEnded: () => {
    if (!app.wantListening) return;
    stopListening();
    toast('The microphone was disconnected.', 'error');
  },
});

// ─────────────────────────── storage ───────────────────────────

function loadJson(storage, key, fallback) {
  try {
    const value = JSON.parse(storage.getItem(key) ?? 'null');
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
}

function loadKeys() {
  const saved = loadJson(localStorage, STORE.keys, null);
  const session = loadJson(sessionStorage, STORE.keys, null);
  app.remember = Boolean(saved);
  const source = saved ?? session ?? {};
  app.keys.kiri = typeof source.kiri === 'string' ? source.kiri : '';
  app.keys.claude = typeof source.claude === 'string' ? source.claude : '';
}

function saveKeys() {
  const data = JSON.stringify(app.keys);
  if (app.remember) {
    localStorage.setItem(STORE.keys, data);
    sessionStorage.removeItem(STORE.keys);
  } else {
    sessionStorage.setItem(STORE.keys, data);
    localStorage.removeItem(STORE.keys);
  }
}

function saveSettings() {
  localStorage.setItem(STORE.settings, JSON.stringify(app.settings));
}

function hasKey(kind) {
  if (kind === 'kiri') return Boolean(app.keys.kiri || app.server.hasKiriKey);
  return Boolean(app.keys.claude || app.server.hasClaudeKey);
}

// ─────────────────────────── server link ───────────────────────────

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  app.ws = ws;
  setConn('connecting');

  ws.onopen = () => {
    app.reconnectDelay = 500;
    setConn('online');
    player.resetTurns(); // the new session numbers its turns from 1 again
    // With memory on, the server sends the saved conversation next. With it off,
    // a new connection knows nothing of what is on screen.
    if (app.connectedBefore && !app.settings.memory && ui.log.querySelector('.msg.user, .msg.assistant')) {
      addSystem('The connection was restarted. Memory is off, so a new conversation starts here.');
    }
    app.connectedBefore = true;
    app.settingsRev = 0; // a new session counts from the start
    app.quiet = false; // and knows nothing of a quiet that was asked for
    sendConfigure();
    if (app.wantListening) send({ type: 'listen', on: true });
    if (app.notesDirty) saveNotes();
    if (ui.dialog.open) send({ type: 'services.get' }); // Settings is open: the new session is asked again
  };

  ws.onmessage = ({ data }) => {
    if (typeof data !== 'string') {
      onAudio(data);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    onEvent(msg);
  };

  ws.onclose = () => {
    if (app.ws !== ws) return;
    app.ws = null;
    app.listening = false;
    app.awake = false;
    player.stop();
    setConn('offline');
    setServerState('idle');
    setTimeout(connect, app.reconnectDelay);
    app.reconnectDelay = Math.min(app.reconnectDelay * 2, 8000);
  };
}

function send(msg) {
  if (app.ws?.readyState === WebSocket.OPEN) app.ws.send(JSON.stringify(msg));
}

/**
 * Sends something the user did in this tab. Settings they changed a moment
 * ago go first, and the saved conversation comes (back) to this tab.
 */
function act(msg) {
  flushSettings();
  app.detached = false;
  send(msg);
}

function sendConfigure() {
  const s = app.settings;
  unsent = false;
  clearTimeout(configureTimer);
  send({
    type: 'configure',
    keys: { ...app.keys },
    // A tab that handed the conversation to another one doesn't take it back just by reconnecting.
    detached: app.detached,
    rev: app.settingsRev,
    // The app's code as it was when this page was loaded: after an update the
    // server answers that the page needs a reload.
    build: app.server.build,
    settings: {
      voice: s.voice,
      language: s.language,
      speed: Number(s.speed),
      style: s.style,
      assistantName: s.assistantName,
      persona: s.persona,
      vocabulary: s.vocabulary,
      webSearch: s.webSearch,
      model: s.model,
      effort: s.effort,
      inputMode: s.inputMode,
      bargeIn: s.bargeIn,
      activation: s.activation,
      wakePhrases: s.wakePhrases,
      memory: s.memory,
      recapAt: Number(s.recapAt),
      timeZone: s.timeZone,
    },
  });
}

function setConn(status) {
  ui.conn.dataset.status = status;
  ui.connLabel.textContent = { online: 'Connected', offline: 'Reconnecting…', connecting: 'Connecting…' }[status];
}

function onAudio(buffer) {
  if (buffer.byteLength <= 12) return;
  const view = new DataView(buffer);
  const turnId = view.getUint32(0, true);
  const segment = view.getUint32(4, true);
  const sampleRate = view.getUint32(8, true);
  const pcm = new Int16Array(buffer, 12, (buffer.byteLength - 12) >> 1);
  player.push(turnId, segment, sampleRate, pcm);
}

function onEvent(msg) {
  switch (msg.type) {
    case 'configured':
      app.configured = { hasKiriKey: msg.hasKiriKey, hasClaudeKey: msg.hasClaudeKey };
      updateBanner();
      break;
    case 'state':
      setServerState(msg.state);
      break;
    case 'listening':
      app.listening = Boolean(msg.on);
      if (!msg.on && app.wantListening) {
        app.wantListening = false;
        app.pttHeld = false;
        mic.stop();
      }
      updateControls();
      break;
    case 'user.partial':
      setLive(msg.text ? `“${msg.text}”` : '');
      break;
    case 'user.ignored':
      setLive(`Heard “${msg.text}”. Say “${wakePhrase()}” first.`, true);
      break;
    case 'wake':
      app.awake = Boolean(msg.on);
      // Told to stop listening, it waits for a wake phrase in every listening mode.
      app.quiet = Boolean(msg.quiet);
      if (msg.chime) player.chime(app.awake ? 'wake' : 'sleep');
      if (app.awake) setLive('');
      ui.emptyWake.hidden = !wakeMode();
      updateStateLabel();
      break;
    case 'history':
      showHistory(msg);
      break;
    case 'assistant.recap':
      addSystem(RECAP_LINE, '', { before: app.turns.get(msg.turnId)?.el, repeat: true });
      break;
    case 'turn.end':
      if (ui.dialog.open) send({ type: 'memory.get' }); // keeps the size shown in Settings current
      break;
    case 'memory':
      showMemory(msg);
      break;
    case 'memory.saved':
      app.notesDirty = false;
      ui.notesHint.textContent = 'Saved. Used from your next new conversation (+ button).';
      break;
    case 'detached':
      app.detached = true;
      player.stop();
      addSystem(
        'This conversation is now open in another tab or window. Press Start or type here to continue it in this one.',
        '',
        { repeat: true },
      );
      break;
    case 'user.final':
      setLive('');
      addUserMessage(msg.text, msg.source);
      break;
    case 'assistant.start':
      startAssistant(msg.turnId, Boolean(msg.news));
      break;
    case 'assistant.delta':
      appendAssistant(msg.turnId, msg.text);
      break;
    case 'assistant.tool':
      showTool(msg.turnId, msg);
      break;
    case 'assistant.file':
      showFile(msg);
      break;
    case 'assistant.end':
      endAssistant(msg.turnId, msg.stopReason);
      break;
    case 'audio.end':
      player.end(msg.turnId);
      break;
    case 'interrupted':
      player.stop();
      markInterrupted(msg.turnId);
      break;
    case 'duck':
      player.duck(Boolean(msg.on));
      break;
    case 'error':
      showError(msg);
      break;
    case 'notice':
      toast(msg.message);
      // One that belongs to a reply goes above it, like the things that led up to it.
      if (msg.keep) addSystem(msg.message, '', { before: app.turns.get(msg.turnId)?.el });
      break;
    case 'settings':
      applyPushed(msg);
      break;
    case 'jobs':
      showJobs(msg);
      break;
    case 'job':
      showJob(msg.job);
      break;
    case 'services':
      showServices(msg.services);
      break;
    case 'service.error':
      showServiceError(msg);
      break;
    case 'reset':
      clearLog();
      break;
    default:
      break;
  }
}

// ─────────────────────────── listening ───────────────────────────

function micErrorMessage(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access is blocked. Allow it from the icon in the address bar, then press Start again.';
    case 'NotFoundError':
      return 'No microphone found. Plug one in and press Start again.';
    case 'NotReadableError':
      return 'The microphone is busy in another app. Close it and press Start again.';
    case 'InsecureContext':
      return 'The microphone only works on http://localhost or https. Open the app at http://localhost.';
    default:
      return `Could not start the microphone: ${err?.message ?? err}`;
  }
}

async function startListening() {
  if (!hasKey('kiri')) {
    toast('Add your KiriTTS API key first.', 'error');
    openSettings();
    return;
  }
  await player.unlock();
  try {
    await mic.start(app.micDevice);
  } catch (err) {
    toast(micErrorMessage(err), 'error');
    return;
  }
  app.wantListening = true;
  act({ type: 'listen', on: true });
  updateControls();
  refreshMicList();
}

function stopListening() {
  app.wantListening = false;
  app.listening = false;
  app.pttHeld = false;
  ui.app.classList.remove('ptt-active');
  mic.stop();
  send({ type: 'listen', on: false });
  updateControls();
}

function interrupt() {
  const busy = app.serverState === 'thinking' || app.serverState === 'speaking';
  if (!busy && !player.playing) return;
  player.stop();
  send({ type: 'interrupt' });
}

function isTyping(target) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  return target.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'button'].includes(target.type);
}

async function pttDown() {
  if (app.pttPressed || app.pttHeld || app.settings.inputMode !== 'ptt') return;
  app.pttPressed = true;
  await player.unlock();
  if (!app.pttPressed) return; // released while the audio was unlocking
  if (!app.listening) {
    app.pttPressed = false;
    if (!app.wantListening) await startListening();
    if (app.wantListening) toast('The microphone is starting. Hold to talk again in a moment.');
    return;
  }
  app.pttHeld = true;
  app.pttStartedAt = performance.now();
  player.stop();
  act({ type: 'ptt', down: true });
  ui.app.classList.add('ptt-active');
  updateStateLabel();
}

function pttUp() {
  app.pttPressed = false;
  if (!app.pttHeld) return;
  const tap = performance.now() - app.pttStartedAt < 300;
  ui.app.classList.remove('ptt-active');
  // Let the last ~100 ms of captured audio reach the server before ending the turn.
  setTimeout(() => {
    app.pttHeld = false;
    send({ type: 'ptt', down: false, cancel: tap });
    updateStateLabel();
  }, 180);
}

// ─────────────────────────── screen state ───────────────────────────

function setServerState(state) {
  app.serverState = state;
  ui.app.dataset.state = state === 'idle' && app.wantListening ? 'connecting' : state;
  ui.interrupt.disabled = !(state === 'thinking' || state === 'speaking');
  updateStateLabel();
}

/** Hands-free with wake phrases: it answers only after hearing one. */
function wakeMode() {
  return (app.settings.activation === 'wake' || app.quiet) && app.settings.inputMode === 'handsfree';
}

function wakePhrase() {
  return app.settings.wakePhrases?.[0] ?? 'Hey Kiri';
}

/** “Hey Kiri”, “Kiri talk” or “Let's start” */
function listPhrases(phrases) {
  const quoted = phrases.map((phrase) => `“${phrase}”`);
  if (quoted.length < 2) return quoted.join('');
  return `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`;
}

/** The microphone is on, but it is waiting for a wake phrase. */
function asleep() {
  return app.serverState === 'listening' && wakeMode() && !app.awake;
}

function updateStateLabel() {
  const s = app.settings;
  let label;
  switch (app.serverState) {
    case 'thinking':
      label = 'Thinking…';
      break;
    case 'speaking':
      label = 'Speaking…';
      break;
    case 'connecting':
      label = 'Connecting…';
      break;
    case 'listening':
      if (s.inputMode === 'ptt') label = app.pttHeld ? 'Listening… release to send' : 'Hold Space to talk';
      else if (asleep()) label = app.quiet ? `Quiet until you say “${wakePhrase()}”` : `Say “${wakePhrase()}” to start`;
      else label = 'Listening…';
      break;
    default:
      label = app.wantListening ? 'Starting…' : 'Press Start and talk';
  }
  ui.stateLabel.textContent = label;
  ui.app.toggleAttribute('data-asleep', asleep());
}

function updateControls() {
  const on = app.wantListening;
  ui.start.classList.toggle('active', on);
  ui.start.setAttribute('aria-pressed', String(on));
  ui.startLabel.textContent = on ? 'Stop listening' : 'Start';
  const ptt = app.settings.inputMode === 'ptt';
  ui.ptt.hidden = !ptt;
  ui.hint.textContent = ptt
    ? 'Hold Space to talk · Esc stops the reply · or type below'
    : 'Esc stops the reply · or type below';
  setServerState(app.serverState);
}

let liveTimer;
function setLive(text, muted = false) {
  clearTimeout(liveTimer);
  ui.live.textContent = text;
  ui.live.classList.toggle('muted', muted);
  if (muted) liveTimer = setTimeout(() => setLive(''), 4000);
}

function updateBanner() {
  const status = app.configured;
  if (!status) return;
  const missing = [];
  if (!status.hasKiriKey) missing.push('KiriTTS');
  if (!status.hasClaudeKey) missing.push('Anthropic');
  const id = missing.join('+');
  ui.banner.hidden = missing.length === 0 || sessionStorage.getItem(STORE.banner) === id;
  ui.bannerText.textContent = `Add your ${missing.join(' and ')} API key${missing.length > 1 ? 's' : ''} to get started.`;
}

let smoothLevel = 0;
function animateOrb() {
  let level = 0;
  if (app.serverState === 'speaking') level = player.level() * 2.6;
  else if (app.serverState === 'listening' && mic.running) {
    if (app.settings.inputMode !== 'ptt' || app.pttHeld) level = mic.level * (asleep() ? 1.2 : 4);
  }
  smoothLevel += (Math.min(1, level) - smoothLevel) * 0.25;
  ui.orb.style.setProperty('--level', smoothLevel.toFixed(3));
  requestAnimationFrame(animateOrb);
}

// ─────────────────────────── transcript ───────────────────────────

function nearBottom() {
  return ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < 120;
}

function appendToLog(el) {
  const stick = nearBottom();
  ui.empty.hidden = true;
  ui.log.append(el);
  if (stick) ui.log.scrollTop = ui.log.scrollHeight;
}

function addUserMessage(text, source) {
  const el = document.createElement('div');
  el.className = `msg user${source === 'text' ? ' typed' : ''}`;
  el.textContent = text;
  appendToLog(el);
}

/**
 * A line from the app itself. The same line twice in a row is shown once,
 * unless `repeat` is set. `before` puts it above that message.
 */
function addSystem(text, kind = '', { before = null, repeat = false } = {}) {
  const now = Date.now();
  if (!repeat && app.lastSystem.text === text && now - app.lastSystem.at < 10_000) return;
  app.lastSystem = { text, at: now };
  const el = document.createElement('div');
  el.className = `msg system ${kind}`;
  el.textContent = text;
  if (before?.isConnected) before.before(el);
  else appendToLog(el);
}

/** A finished reply from a saved conversation. */
function addAssistantMessage({ text, interrupted, at, files, lost }) {
  const el = document.createElement('div');
  el.className = `msg assistant${interrupted ? ' interrupted' : ''}`;
  if (at) el.dataset.at = at; // a file that is still being fetched finds its reply by this
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = app.settings.assistantName;
  el.append(who);
  if (text) {
    const body = document.createElement('span');
    body.className = 'text';
    body.textContent = text;
    el.append(body);
  }
  if (lost) {
    const note = document.createElement('div');
    note.className = 'tool';
    note.textContent =
      lost === 1 ? 'A file made here is no longer available.' : `${lost} files made here are no longer available.`;
    el.append(note);
  }
  for (const file of files ?? []) attachFile(el, file);
  hideIfEmpty(el); // its file may still be on the way
  appendToLog(el);
}

/** A reply with nothing in it takes no room. A file that arrives later brings it back. */
function hideIfEmpty(el) {
  el.hidden = el.childElementCount <= 1;
}

// ── files the assistant made ──

const FILE_KINDS = {
  docx: 'Word document',
  doc: 'Word document',
  xlsx: 'Excel workbook',
  xls: 'Excel workbook',
  csv: 'CSV table',
  pptx: 'PowerPoint slides',
  pdf: 'PDF',
  txt: 'Text file',
  md: 'Text file',
  png: 'Image',
  jpg: 'Image',
  jpeg: 'Image',
  gif: 'Image',
  svg: 'Image',
  zip: 'Zip archive',
};

function fileKind(name) {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1].toLowerCase() ?? '';
  return FILE_KINDS[ext] ?? (ext ? `${ext.toUpperCase()} file` : 'File');
}

function fileSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Puts a file's download card at the bottom of a reply. The same file again only refreshes its card. */
function attachFile(el, file) {
  if (!file?.id || !file.url) return;
  let list = el.querySelector(':scope > .files');
  if (!list) {
    list = document.createElement('div');
    list.className = 'files';
    el.append(list);
  }
  let card = [...list.children].find((child) => child.dataset.file === file.id);
  if (!card) {
    card = ui.fileTemplate.content.firstElementChild.cloneNode(true);
    card.dataset.file = file.id;
    list.append(card);
  }
  const details = [fileKind(file.name), fileSize(file.size)].filter(Boolean).join(' · ');
  card.href = file.url;
  card.download = file.name;
  card.title = file.name; // a long name is cut short on screen
  card.setAttribute('aria-label', `Download ${file.name}, ${details}`);
  card.querySelector('.file-name').textContent = file.name;
  card.querySelector('.file-meta').textContent = details;
}

/** A file has arrived: for the reply being written, or for one from the saved conversation. */
function showFile({ turnId, at, file }) {
  const el =
    app.turns.get(turnId)?.el ?? [...ui.log.querySelectorAll('.msg.assistant')].find((msg) => at && msg.dataset.at === String(at));
  if (!el?.isConnected) return; // not on screen any more; it comes back with the saved conversation
  const stick = nearBottom();
  el.classList.remove('pending');
  attachFile(el, file);
  el.hidden = false;
  if (stick) ui.log.scrollTop = ui.log.scrollHeight;
}

/** Shows the saved conversation in place of whatever was on screen. */
function showHistory({ items = [], earlier = false }) {
  app.detached = false; // the server sends this when this tab holds the conversation
  clearLog();
  if (earlier) addSystem('Earlier messages are saved, but not shown here.', '', { repeat: true });
  for (const item of items) {
    if (item.role === 'recap') addSystem(RECAP_LINE, '', { repeat: true });
    else if (item.role === 'assistant' && (item.text || item.files)) addAssistantMessage(item);
    else if (!item.text) continue;
    else if (item.role === 'user') addUserMessage(item.text, item.source);
  }
  ui.log.scrollTop = ui.log.scrollHeight;
}

/** `news`: the app reading out news of a job, not a reply. */
function startAssistant(turnId, news = false) {
  const el = document.createElement('div');
  el.className = 'msg assistant pending';
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = news ? `${app.settings.assistantName} · job update` : app.settings.assistantName;
  el.append(who);
  appendToLog(el);
  app.turns.set(turnId, { el, text: null, tool: null, chimed: false });
  for (const id of app.turns.keys()) {
    if (app.turns.size <= 30) break;
    app.turns.delete(id);
  }
}

function appendAssistant(turnId, text) {
  const turn = app.turns.get(turnId);
  if (!turn) return;
  const stick = nearBottom();
  turn.el.classList.remove('pending');
  if (!turn.text) {
    turn.text = document.createElement('span');
    turn.text.className = 'text';
    turn.el.insertBefore(turn.text, turn.el.querySelector(':scope > .files'));
    turn.tool = null;
    text = text.replace(/^\s+/, ''); // a new line starts clean
  }
  turn.text.textContent += text;
  if (stick) ui.log.scrollTop = ui.log.scrollHeight;
}

const WORKING = 'Working on it…';

/**
 * A small line under the reply while the assistant searches the web or runs
 * code, or once it has changed a setting because it was asked to (`note`).
 */
function showTool(turnId, { name, query, done, note }) {
  const turn = app.turns.get(turnId);
  if (!turn) return;
  if (note) {
    const chip = document.createElement('div');
    chip.className = 'tool';
    chip.textContent = note;
    turn.el.insertBefore(chip, turn.el.querySelector(':scope > .files'));
    turn.el.classList.remove('pending');
    turn.text = null; // text after this starts a new line
    turn.tool = null; // and a search after it gets a line of its own
    return;
  }
  const search = name === 'web_search';
  if (done) {
    // Code has finished. What it made shows as a file; a search it ran stays listed.
    for (const chip of turn.el.querySelectorAll(':scope > .tool')) {
      if (chip.textContent !== WORKING) continue;
      chip.remove();
      if (turn.tool === chip) turn.tool = null;
    }
    return;
  }
  if (!turn.tool) {
    turn.tool = document.createElement('div');
    turn.tool.className = 'tool';
    turn.el.insertBefore(turn.tool, turn.el.querySelector(':scope > .files'));
    turn.text = null; // text after this starts a new line
  }
  if (search) turn.tool.textContent = query ? `Searched the web: ${query}` : 'Searching the web…';
  else if (!query) turn.tool.textContent = WORKING;
  if (!turn.chimed) {
    turn.chimed = true;
    player.chime();
  }
}

function endAssistant(turnId, stopReason) {
  const turn = app.turns.get(turnId);
  if (!turn) return;
  turn.el.classList.remove('pending');
  if (stopReason === 'max_tokens') turn.el.classList.add('cut');
  if (stopReason === 'error') hideIfEmpty(turn.el);
}

function markInterrupted(turnId) {
  const turn = app.turns.get(turnId);
  if (!turn) return;
  turn.el.classList.remove('pending');
  turn.el.classList.add('interrupted');
  hideIfEmpty(turn.el); // stopped before it said anything
}

// ── background jobs (skills) ──

const JOB_STATUS = { working: 'Working', waiting: 'Needs your answer', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

function elapsed(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return 'just started';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function make(tag, className, text = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** The jobs there are, and the skills that can start one. */
function showJobs({ jobs = [], skills = [] }) {
  for (const card of app.jobs.values()) card.el.remove();
  app.jobs.clear();
  for (const job of [...jobs].reverse()) showJob(job); // the newest ends up on top
  ui.jobs.hidden = !app.jobs.size;
  const ready = skills.filter((skill) => skill.ready).map((skill) => skill.title);
  ui.emptySkills.hidden = !ready.length;
  ui.emptySkills.textContent = ready.length ? `You can also ask me to make: ${ready.join(' · ')}.` : '';
}

/** One job changed, or is new. Its card is updated in place, so an answer being typed stays. */
function showJob(job) {
  if (!job?.id) return;
  let card = app.jobs.get(job.id);
  if (job.hidden) {
    card?.el.remove();
    app.jobs.delete(job.id);
    ui.jobs.hidden = !app.jobs.size;
    return;
  }
  if (!card) {
    card = buildJobCard(job.id);
    app.jobs.set(job.id, card);
    ui.jobs.prepend(card.el);
  }
  card.job = job;
  const working = job.status === 'working';
  // A job that a sign-in stopped: while the sign-in is open in the browser, its card waits for the user.
  const signing = Boolean(job.signingIn);
  card.el.dataset.status = signing ? 'waiting' : job.status;
  card.title.textContent = job.title;
  card.request.textContent = job.request;
  card.step.textContent = working ? job.step || 'Starting…' : '';
  card.step.hidden = !working;
  card.say.textContent = working ? '' : signing ? job.step : job.say || job.error;
  card.say.hidden = !card.say.textContent;
  card.details.textContent = working ? '' : job.details;
  card.details.hidden = !card.details.textContent;

  card.files.replaceChildren(
    ...job.files.map((file) => {
      const button = make('button', 'job-file');
      button.type = 'button';
      button.title = `Open ${file.path} on this computer`;
      button.append(make('span', 'job-file-name', file.name), make('span', 'job-file-meta', fileSize(file.size)));
      button.addEventListener('click', () => send({ type: 'job.open', id: job.id, file: file.index }));
      return button;
    }),
  );
  card.files.hidden = !job.files.length;

  // An answer can go to a job that has stopped for one, and to one that can be continued.
  card.answer.hidden = working || !job.canAnswer;
  card.input.placeholder =
    job.status === 'waiting' ? 'Your answer, or what to change…' : job.status === 'done' ? 'Ask for a change…' : 'Say how to continue…';
  card.quick.hidden = job.status === 'done';
  card.quick.textContent = job.status === 'waiting' ? 'Approve' : 'Continue';
  card.signIn.hidden = !job.signIn;
  card.signIn.textContent = `Sign in to ${job.signIn || 'it'}`;
  card.cancelSignIn.hidden = !signing;
  card.stop.hidden = !working;
  card.dismiss.hidden = working || signing;
  // A first press on Stop stays armed while the job reports what it is doing.
  if (!working) disarm(card.stop);
  ui.jobs.hidden = false;
  tickJobs();
}

function disarm(button) {
  clearTimeout(button.armed);
  button.armed = null;
  button.textContent = 'Stop';
}

function buildJobCard(id) {
  const el = make('article', 'job');
  el.dataset.job = id;
  const head = make('header', 'job-head');
  const title = make('span', 'job-title');
  const status = make('span', 'job-status');
  head.append(title, status);
  const request = make('p', 'job-request');
  const step = make('p', 'job-step');
  const say = make('p', 'job-say');
  const details = make('p', 'job-details');
  const files = make('div', 'job-files');

  const answer = make('form', 'job-answer');
  answer.autocomplete = 'off';
  const input = make('input');
  input.type = 'text';
  input.maxLength = 2000;
  input.setAttribute('aria-label', 'Answer for this job');
  const sendButton = make('button', 'btn small', 'Send');
  sendButton.type = 'submit';
  const quick = make('button', 'btn small');
  quick.type = 'button';
  answer.append(input, sendButton, quick);
  const reply = (message) => {
    if (!message.trim()) return;
    send({ type: 'job.answer', id, message: message.trim() });
    input.value = '';
  };
  answer.addEventListener('submit', (event) => {
    event.preventDefault();
    reply(input.value);
  });
  quick.addEventListener('click', () =>
    reply(app.jobs.get(id)?.job.status === 'waiting' ? 'Approved. Please continue.' : 'Continue from where you stopped.'),
  );

  const actions = make('div', 'job-actions');
  // Claude Code's own sign-in for the service this job was missing: its page opens in the browser.
  const signIn = make('button', 'btn small primary', 'Sign in');
  signIn.type = 'button';
  signIn.addEventListener('click', () => send({ type: 'job.signin', id }));
  const cancelSignIn = make('button', 'btn small', 'Cancel sign-in');
  cancelSignIn.type = 'button';
  cancelSignIn.addEventListener('click', () => send({ type: 'job.signin.cancel', id }));
  const folder = make('button', 'btn small', 'Open folder');
  folder.type = 'button';
  folder.addEventListener('click', () => send({ type: 'job.open', id }));
  const stop = make('button', 'btn small danger', 'Stop');
  stop.type = 'button';
  // Stopping takes two presses: a job can be hours of work.
  stop.addEventListener('click', () => {
    if (stop.armed) {
      disarm(stop);
      send({ type: 'job.stop', id });
      return;
    }
    stop.textContent = 'Press again to stop';
    stop.armed = setTimeout(() => disarm(stop), 4000);
  });
  const dismiss = make('button', 'btn small', 'Dismiss');
  dismiss.type = 'button';
  dismiss.addEventListener('click', () => send({ type: 'job.dismiss', id }));
  actions.append(signIn, cancelSignIn, folder, stop, dismiss);

  el.append(head, request, step, say, details, files, answer, actions);
  return { el, job: null, title, status, request, step, say, details, files, answer, input, quick, signIn, cancelSignIn, stop, dismiss };
}

// ── the services the skills work with (Settings → Skills) ──
// Such a service (KiriTTS, for a video's narration) is signed in to inside
// Claude Code, not with the keys of this page. The server asks Claude Code how
// each one stands, and runs Claude Code's own sign-in when Sign in is pressed.

const SERVICE_STATUS = {
  ready: 'Signed in',
  'needs-auth': 'Not signed in',
  failed: 'Could not be reached',
  disabled: 'Switched off in Claude Code',
  missing: 'Not set up in Claude Code',
  unknown: 'Could not check',
  checking: 'Checking…',
  'signing-in': 'Waiting for you to approve in your browser…',
};

function buildServiceRow(name) {
  const el = make('div', 'service');
  el.dataset.service = name;
  const head = make('div', 'service-head');
  const status = make('span', 'service-status');
  status.setAttribute('role', 'status');
  head.append(make('span', 'service-name', name), status);
  const used = make('small', 'service-used');
  const actions = make('div', 'service-actions');
  const signIn = make('button', 'btn small', 'Sign in');
  signIn.type = 'button';
  signIn.addEventListener('click', () => send({ type: 'service.signin', name }));
  const cancel = make('button', 'btn small', 'Cancel sign-in');
  cancel.type = 'button';
  cancel.addEventListener('click', () => send({ type: 'service.signin.cancel', name }));
  const check = make('button', 'btn small', 'Check again');
  check.type = 'button';
  check.addEventListener('click', () => send({ type: 'services.get', fresh: true }));
  actions.append(signIn, cancel, check);
  const note = make('small', 'service-note');
  note.setAttribute('role', 'status');
  el.append(head, used, actions, note);
  return { el, status, used, signIn, cancel, check, note };
}

/** How each service stands inside Claude Code. Rows are updated in place, so a button being pressed stays where it is. */
function showServices(services = []) {
  const list = Array.isArray(services) ? services.filter((service) => typeof service?.name === 'string') : [];
  for (const [name, row] of app.services) {
    if (list.some((service) => service.name === name)) continue;
    row.el.remove();
    app.services.delete(name);
  }
  for (const service of list) {
    let row = app.services.get(service.name);
    if (!row) {
      row = buildServiceRow(service.name);
      app.services.set(service.name, row);
      ui.services.append(row.el);
    }
    const signing = service.status === 'signing-in';
    const checking = service.status === 'checking';
    const ready = service.status === 'ready';
    row.el.dataset.status = service.status;
    row.status.textContent = SERVICE_STATUS[service.status] ?? service.status;
    const usedBy = Array.isArray(service.usedBy) ? service.usedBy : [];
    row.used.textContent = usedBy.length ? `Used by: ${usedBy.join(' · ')}` : '';
    row.used.hidden = !usedBy.length;
    row.signIn.textContent = ready ? 'Sign in again' : 'Sign in';
    row.signIn.classList.toggle('primary', !ready);
    row.signIn.hidden = signing || service.status === 'missing'; // one that is not set up there has nothing to sign in to
    row.signIn.disabled = checking;
    row.cancel.hidden = !signing;
    row.check.hidden = signing;
    row.check.disabled = checking;
    row.note.textContent = service.note || '';
    row.note.hidden = !service.note;
    // What to do while a sign-in is open is neither good news nor bad.
    row.note.className = `service-note${service.note && !signing ? (service.ok ? ' ok' : ' bad') : ''}`;
  }
  ui.skillsSettings.hidden = !list.length;
}

/** Why a press on Sign in could not be acted on. It is said in the row: Settings covers the pop-ups. */
function showServiceError({ name, message }) {
  const row = app.services.get(name);
  if (!row || !message) {
    if (message) toast(message, 'error');
    return;
  }
  row.note.textContent = message;
  row.note.hidden = false;
  row.note.className = 'service-note bad';
}

/** Keeps "Working · 12 min" current. */
function tickJobs() {
  for (const { job, status } of app.jobs.values()) {
    if (!job) continue;
    const label = job.signingIn ? 'Signing in' : (JOB_STATUS[job.status] ?? job.status);
    status.textContent = job.status === 'working' ? `${label} · ${elapsed(Date.now() - job.startedAt)}` : label;
  }
}
setInterval(tickJobs, 20_000);

function clearLog() {
  app.turns.clear();
  app.lastSystem = { text: '', at: 0 };
  for (const el of [...ui.log.children]) if (el !== ui.empty) el.remove();
  ui.empty.hidden = false;
  setLive('');
}

function showError(msg) {
  const text = msg.message || 'Something went wrong.';
  toast(text, 'error');
  addSystem(text, 'error');
  if (msg.code === 'missing_key') openSettings();
}

function toast(message, kind = 'info') {
  for (const el of ui.toasts.children) if (el.textContent === message) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = message;
  ui.toasts.append(el);
  while (ui.toasts.children.length > 3) ui.toasts.firstElementChild.remove();
  const life = kind === 'error' ? 7000 : 4000;
  setTimeout(() => el.classList.add('leaving'), life);
  setTimeout(() => el.remove(), life + 350);
}

// ─────────────────────────── settings ───────────────────────────

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.error) data.error = `Request failed (${res.status}).`;
  return data;
}

function openSettings(welcome = false) {
  ui.welcome.hidden = !welcome;
  if (!ui.dialog.open) ui.dialog.showModal();
  send({ type: 'memory.get' }); // the notes and the conversation's size, as they are now
  send({ type: 'services.get' }); // how the skills' services stand inside Claude Code, as they are now
}

// ── memory (Settings → Memory) ──

let memoryPoll;
function showMemory({ available = true, notes = '', updating = false, tokens = 0, recapAt = 0 }) {
  ui.memorySettings.hidden = !available;
  // While notes are being written, an edit here would be overwritten or overwrite them.
  ui.notes.disabled = Boolean(updating);
  if (!app.notesDirty) {
    if (document.activeElement !== ui.notes) ui.notes.value = notes;
    if (updating) ui.notesHint.textContent = NOTES_UPDATING;
    else if (ui.notesHint.textContent === NOTES_UPDATING) ui.notesHint.textContent = '';
  }
  ui.memoryUsage.hidden = !(tokens > 0);
  if (tokens > 0) {
    const percent = recapAt > 0 ? Math.min(100, Math.max(1, Math.round((tokens / recapAt) * 100))) : 0;
    ui.memoryUsage.textContent = `This conversation is at about ${tokens.toLocaleString('en-US')} tokens: ${percent}% of the way to a recap.`;
  }
  clearTimeout(memoryPoll);
  if (updating && ui.dialog.open) memoryPoll = setTimeout(() => send({ type: 'memory.get' }), 2000);
}

let notesTimer;
function saveNotes() {
  clearTimeout(notesTimer);
  if (app.ws?.readyState === WebSocket.OPEN) send({ type: 'memory.notes', notes: ui.notes.value });
  else ui.notesHint.textContent = 'Not connected. Your change will be saved when the connection is back.';
}

function forgetEverything() {
  const sure = confirm(
    `Delete the saved conversation, the files ${app.settings.assistantName} made, and everything it noted about you? This cannot be undone. Files you already downloaded stay where you saved them.`,
  );
  if (!sure) return;
  clearTimeout(notesTimer);
  app.notesDirty = false;
  ui.notesHint.textContent = '';
  player.stop();
  act({ type: 'memory.forget' });
}

function renderSettings() {
  const s = app.settings;
  ui.kiriKey.value = app.keys.kiri;
  ui.claudeKey.value = app.keys.claude;
  ui.remember.checked = app.remember;
  ui.kiriKey.placeholder = app.server.hasKiriKey ? 'Using the key from .env' : 'Paste your KiriTTS key';
  ui.claudeKey.placeholder = app.server.hasClaudeKey ? 'Using the key from .env' : 'Paste your Anthropic key (sk-ant-…)';
  ui.speed.value = String(s.speed);
  ui.style.value = s.style;
  ui.language.value = s.language;
  if (ui.language.value !== s.language) {
    ui.language.append(new Option(s.language, s.language));
    ui.language.value = s.language;
  }
  for (const radio of document.querySelectorAll('input[name="inputMode"]')) radio.checked = radio.value === s.inputMode;
  ui.bargeIn.checked = s.bargeIn;
  ui.activation.value = s.activation;
  ui.wakePhrases.value = s.wakePhrases.join(', ');
  ui.memory.checked = s.memory;
  ui.recapAt.value = String(s.recapAt);
  if (ui.recapAt.value !== String(s.recapAt)) {
    // A size set in .env that is not one of the choices.
    ui.recapAt.append(new Option(`${Number(s.recapAt).toLocaleString('en-US')} tokens`, String(s.recapAt)));
    ui.recapAt.value = String(s.recapAt);
  }
  ui.assistantName.value = s.assistantName;
  ui.persona.value = s.persona;
  showPersonaCount();
  ui.vocabulary.value = (s.vocabulary ?? []).join(', ');
  ui.webSearch.checked = s.webSearch;
  ui.effort.value = s.effort;
  if (ui.effort.value !== s.effort) {
    // A level set in .env that is not one of the choices.
    ui.effort.append(new Option(s.effort, s.effort));
    ui.effort.value = s.effort;
  }
  fillModelOptions();
  reflectSettings();
}

const OLD_PERSONA_ROOM = 2000; // all that this box took before it got more room

/** How much of the room for instructions is used, once that starts to matter. */
function showPersonaCount() {
  const used = ui.persona.value.length;
  const room = ui.persona.maxLength;
  let text = '';
  if (used >= room) text = `Full: ${room.toLocaleString('en-US')} characters. Anything after that was left out.`;
  else if (used > room * 0.8) text = `${used.toLocaleString('en-US')} of ${room.toLocaleString('en-US')} characters`;
  // As long as the old limit, give or take the line break it ended on: almost certainly a longer text that was cut there.
  else if (used > OLD_PERSONA_ROOM - 3 && used <= OLD_PERSONA_ROOM) text = 'This was cut off at 2,000 characters by an earlier version of the app. Paste your instructions again to have all of them.';
  ui.personaCount.textContent = text;
}

function fillModelOptions() {
  ui.model.replaceChildren(...app.models.map((model) => new Option(`${model.label} · ${model.about}`, model.id)));
  showModel();
}

/** Selects the model in use: the one chosen, or else the server's own. */
function showModel() {
  const id = app.settings.model || app.server.model;
  if (!id) return;
  if (![...ui.model.options].some((option) => option.value === id)) ui.model.append(new Option(id, id));
  ui.model.value = id;
}

/**
 * The server changed a setting itself: the assistant was asked out loud to
 * change its voice or its model, or a model that was chosen could not be used.
 * It is kept and shown like one chosen here. Its number goes back with the
 * settings, so the server can tell a message sent before this from one after.
 */
function applyPushed(msg) {
  if (Number.isInteger(msg.rev)) app.settingsRev = msg.rev;
  const { voice, model } = msg.settings ?? {};
  if (typeof voice === 'string' && voice) {
    app.settings.voice = voice;
    if (![...ui.voice.options].some((option) => option.value === voice)) ui.voice.prepend(new Option(voice, voice));
    ui.voice.value = voice;
  }
  if (typeof model === 'string') {
    app.settings.model = model;
    showModel();
  }
  saveSettings();
}

/** Updates everything on screen that depends on settings. */
function reflectSettings() {
  const s = app.settings;
  ui.speedOut.textContent = `${Number(s.speed).toFixed(2)}×`;
  const normalSpeed = Math.abs(Number(s.speed) - 1) < 0.001;
  ui.style.disabled = !normalSpeed;
  ui.styleHint.textContent = normalSpeed
    ? 'Optional, up to 100 characters.'
    : 'Speaking style works only at normal speed (1.00×).';
  ui.brandName.textContent = s.assistantName;
  document.title = s.assistantName;
  showWakeHint();
  ui.emptyWake.hidden = !wakeMode();
  ui.emptyWake.textContent = `Then say ${listPhrases(s.wakePhrases)} to wake me.`;
  updateControls();
}

function showWakeHint(invalid = false) {
  ui.wakeHint.textContent = invalid
    ? `A phrase needs at least 3 letters. Still using ${listPhrases(app.settings.wakePhrases)}.`
    : app.settings.activation === 'wake'
      ? `Separate phrases with commas. After a reply it keeps listening for ${app.server.wakeSeconds || 30} seconds before it needs one again.`
      : 'Separate phrases with commas. It answers without one. A phrase calls it back after you told it to stop listening.';
}

let configureTimer;
let unsent = false; // settings or keys changed, and the server hasn't been told yet
function update(patch, delay = 250) {
  Object.assign(app.settings, patch);
  saveSettings();
  reflectSettings();
  unsent = true;
  clearTimeout(configureTimer);
  configureTimer = setTimeout(flushSettings, delay);
}

/** Tells the server about changed settings now, rather than when typing pauses. */
function flushSettings() {
  if (unsent) sendConfigure();
}

let keyTimer;
let voicesStale = false;
function setKey(kind, value) {
  app.keys[kind] = value.trim();
  saveKeys();
  if (kind === 'kiri') voicesStale = true;
  unsent = true;
  clearTimeout(keyTimer);
  keyTimer = setTimeout(() => {
    flushSettings();
    if (voicesStale) {
      voicesStale = false;
      loadVoices();
    }
  }, 700);
}

/**
 * WebMCP: an AI agent that works in the browser may read the voice and the
 * model, and change them, as Settings does (see webmcp.js). A browser takes
 * the tools only if it has WebMCP, and Settings says which it is.
 */
async function offerToBrowserAgents() {
  const chosenByAgent = (patch, said) => {
    update(patch);
    flushSettings();
    toast(said);
  };
  const offered = await offerWebMcpTools({
    state: () => ({
      assistantName: app.settings.assistantName,
      voice: app.settings.voice,
      voices: [...ui.voice.options].map((option) => ({ name: option.textContent, value: option.value })),
      model: app.settings.model || app.server.model,
      models: app.models,
    }),
    setVoice: (voice) => {
      ui.voice.value = voice;
      chosenByAgent({ voice }, `A browser agent changed the voice to ${ui.voice.selectedOptions[0]?.textContent || voice}.`);
    },
    setModel: (model) => {
      chosenByAgent({ model }, `A browser agent switched the model to ${app.models.find((m) => m.id === model)?.label ?? model}.`);
      showModel();
    },
  }).catch((err) => ({ available: true, tools: [], error: String(err?.message ?? err) }));
  ui.webmcpStatus.textContent = !offered.available
    ? 'Browser agents (WebMCP): off. This browser has no WebMCP, or it is not switched on.'
    : offered.error
      ? `Browser agents (WebMCP): the browser did not take the tools (${offered.error}).`
      : 'Browser agents (WebMCP): on. An AI agent in this browser can read the voice and the model here, and change them.';
}

/** Wake phrases as the server accepts them: at least 3 letters each, no repeats, up to 10. */
function parsePhrases(text) {
  const seen = new Set();
  const phrases = [];
  for (const part of text.split(/[,\n、，]/)) {
    const phrase = part.trim().replace(/\s+/g, ' ').slice(0, 40);
    const letters = (phrase.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]/gu) ?? []).join('');
    if (letters.length < 3 || seen.has(letters)) continue;
    seen.add(letters);
    phrases.push(phrase);
    if (phrases.length >= 10) break;
  }
  return phrases;
}

function parseVocabulary(text) {
  return text
    .split(/[,\n、，]/)
    .map((term) => term.trim())
    .filter(Boolean)
    .slice(0, 50);
}

function fillVoiceOptions(voices) {
  const current = app.settings.voice;
  ui.voice.replaceChildren();
  const groups = [
    ['Your cloned voices', voices.filter((v) => v.cloned)],
    ['Female', voices.filter((v) => !v.cloned && v.gender === 'female')],
    ['Male', voices.filter((v) => !v.cloned && v.gender === 'male')],
    ['Other', voices.filter((v) => !v.cloned && v.gender !== 'female' && v.gender !== 'male')],
  ];
  for (const [label, list] of groups) {
    if (!list.length) continue;
    const group = document.createElement('optgroup');
    group.label = label;
    for (const v of [...list].sort((a, b) => a.name.localeCompare(b.name))) group.append(new Option(v.name, v.value));
    ui.voice.append(group);
  }
  if (current && ![...ui.voice.options].some((o) => o.value === current)) {
    ui.voice.prepend(new Option(current, current));
  }
  ui.voice.value = current;
}

async function loadVoices() {
  ui.voiceHint.textContent = 'Loading voices…';
  try {
    const res = await postJson('/api/voices', { kiriKey: app.keys.kiri });
    fillVoiceOptions(res.voices ?? []);
    if (res.live) ui.voiceHint.textContent = `${res.voices.length} voices available on your KiriTTS account.`;
    else ui.voiceHint.textContent = `${res.error ? `${res.error} ` : ''}Showing the built-in voices.`;
  } catch {
    ui.voiceHint.textContent = 'Could not load voices.';
  }
}

let previewAudio;
async function previewVoice() {
  ui.preview.disabled = true;
  try {
    const name = app.settings.assistantName;
    const text = app.settings.language.startsWith('km')
      ? `សួស្តី! ខ្ញុំឈ្មោះ ${name}។ តើមានអ្វីឱ្យខ្ញុំជួយទេ?`
      : `Hi, I'm ${name}. How can I help you today?`;
    const res = await fetch('/api/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kiriKey: app.keys.kiri,
        voice: app.settings.voice,
        speed: Number(app.settings.speed),
        style: app.settings.style,
        text,
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Preview failed (${res.status}).`);
    }
    const url = URL.createObjectURL(await res.blob());
    previewAudio?.pause();
    previewAudio = new Audio(url);
    previewAudio.onended = () => URL.revokeObjectURL(url);
    await previewAudio.play();
  } catch (err) {
    ui.voiceHint.textContent = err.message;
  } finally {
    ui.preview.disabled = false;
  }
}

async function testKeys() {
  ui.testKeys.disabled = true;
  ui.keyResult.textContent = 'Checking…';
  try {
    const result = await postJson('/api/check', {
      kiriKey: app.keys.kiri,
      claudeKey: app.keys.claude,
      model: app.settings.model,
    });
    const line = (label, r) => {
      const div = document.createElement('div');
      div.className = r?.ok ? 'ok' : 'bad';
      div.textContent = `${r?.ok ? '✓' : '✗'} ${label}: ${r?.message ?? result.error ?? 'no answer'}`;
      return div;
    };
    ui.keyResult.replaceChildren(line('KiriTTS', result.kiri), line('Claude', result.claude));
  } catch (err) {
    ui.keyResult.textContent = `Could not check: ${err.message}`;
  } finally {
    ui.testKeys.disabled = false;
  }
}

async function refreshMicList() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices;
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  } catch {
    return;
  }
  ui.micDevice.replaceChildren(new Option('Default microphone', ''));
  devices.forEach((d, i) => {
    if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return;
    ui.micDevice.append(new Option(d.label || `Microphone ${i + 1}`, d.deviceId));
  });
  ui.micDevice.value = app.micDevice;
  if (ui.micDevice.value !== app.micDevice) ui.micDevice.value = '';
}

async function changeMic(deviceId) {
  app.micDevice = deviceId;
  localStorage.setItem(STORE.mic, deviceId);
  if (!mic.running) return;
  mic.stop();
  try {
    await mic.start(deviceId);
  } catch (err) {
    toast(micErrorMessage(err), 'error');
    stopListening();
  }
}

// ─────────────────────────── wiring ───────────────────────────

function bindUi() {
  ui.start.addEventListener('click', () => (app.wantListening ? stopListening() : startListening()));
  ui.interrupt.addEventListener('click', interrupt);
  ui.newChat.addEventListener('click', () => {
    player.stop();
    act({ type: 'reset' });
  });
  ui.openSettings.addEventListener('click', () => openSettings());
  ui.closeSettings.addEventListener('click', () => ui.dialog.close());
  ui.dialog.addEventListener('click', (e) => {
    if (e.target !== ui.dialog) return;
    const r = ui.dialog.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) ui.dialog.close();
  });
  // However it was closed: the services are no longer shown, so the server need not keep them current.
  ui.dialog.addEventListener('close', () => send({ type: 'services.stop' }));
  ui.bannerOpen.addEventListener('click', () => openSettings(true));
  ui.bannerDismiss.addEventListener('click', () => {
    const missing = [];
    if (!app.configured?.hasKiriKey) missing.push('KiriTTS');
    if (!app.configured?.hasClaudeKey) missing.push('Anthropic');
    sessionStorage.setItem(STORE.banner, missing.join('+'));
    ui.banner.hidden = true;
  });

  ui.composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = ui.message.value.trim();
    if (!text) return;
    if (app.ws?.readyState !== WebSocket.OPEN) {
      toast('Not connected to the app yet. Try again in a moment.', 'error');
      return;
    }
    await player.unlock();
    player.stop();
    act({ type: 'text', text });
    ui.message.value = '';
  });

  ui.ptt.addEventListener('pointerdown', (e) => {
    ui.ptt.setPointerCapture(e.pointerId);
    pttDown();
  });
  ui.ptt.addEventListener('pointerup', pttUp);
  ui.ptt.addEventListener('pointercancel', pttUp);

  document.addEventListener('keydown', (e) => {
    if (ui.dialog.open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      interrupt();
    } else if (e.code === 'Space' && app.settings.inputMode === 'ptt' && !isTyping(e.target)) {
      e.preventDefault();
      if (!e.repeat) pttDown();
    }
  });
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && (app.pttPressed || app.pttHeld)) {
      e.preventDefault();
      pttUp();
    }
  });
  window.addEventListener('blur', pttUp);

  // settings
  ui.kiriKey.addEventListener('input', () => setKey('kiri', ui.kiriKey.value));
  ui.claudeKey.addEventListener('input', () => setKey('claude', ui.claudeKey.value));
  ui.remember.addEventListener('change', () => {
    app.remember = ui.remember.checked;
    saveKeys();
  });
  for (const button of document.querySelectorAll('[data-reveal]')) {
    button.addEventListener('click', () => {
      const input = $(button.dataset.reveal);
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.textContent = show ? 'Hide' : 'Show';
    });
  }
  ui.testKeys.addEventListener('click', testKeys);
  ui.voice.addEventListener('change', () => update({ voice: ui.voice.value }));
  ui.preview.addEventListener('click', previewVoice);
  ui.speed.addEventListener('input', () => update({ speed: Number(ui.speed.value) }, 400));
  ui.style.addEventListener('input', () => update({ style: ui.style.value }, 700));
  ui.language.addEventListener('change', () => update({ language: ui.language.value }));
  for (const radio of document.querySelectorAll('input[name="inputMode"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      app.pttHeld = false;
      ui.app.classList.remove('ptt-active');
      update({ inputMode: radio.value });
    });
  }
  ui.bargeIn.addEventListener('change', () => update({ bargeIn: ui.bargeIn.checked }));
  ui.activation.addEventListener('change', () => update({ activation: ui.activation.value }));
  ui.wakePhrases.addEventListener('input', () => {
    const phrases = parsePhrases(ui.wakePhrases.value);
    // Without a usable phrase there would be no way to wake it, so the last ones stay.
    if (phrases.length) update({ wakePhrases: phrases }, 900);
    showWakeHint(phrases.length === 0);
  });
  ui.wakePhrases.addEventListener('blur', () => {
    ui.wakePhrases.value = app.settings.wakePhrases.join(', ');
    showWakeHint();
  });
  ui.memory.addEventListener('change', () => update({ memory: ui.memory.checked }));
  ui.recapAt.addEventListener('change', () => update({ recapAt: Number(ui.recapAt.value) }));
  ui.notes.addEventListener('input', () => {
    app.notesDirty = true;
    ui.notesHint.textContent = 'Saving…';
    clearTimeout(notesTimer);
    notesTimer = setTimeout(saveNotes, 900);
  });
  ui.forget.addEventListener('click', forgetEverything);
  ui.micDevice.addEventListener('change', () => changeMic(ui.micDevice.value));
  ui.assistantName.addEventListener('input', () =>
    update({ assistantName: ui.assistantName.value.trim() || app.defaults.assistantName || 'Kiri' }, 900),
  );
  ui.persona.addEventListener('input', () => {
    showPersonaCount();
    update({ persona: ui.persona.value }, 900);
  });
  ui.vocabulary.addEventListener('input', () => update({ vocabulary: parseVocabulary(ui.vocabulary.value) }, 900));
  ui.webSearch.addEventListener('change', () => update({ webSearch: ui.webSearch.checked }));
  ui.model.addEventListener('change', () => update({ model: ui.model.value }));
  ui.effort.addEventListener('change', () => update({ effort: ui.effort.value }));

  navigator.mediaDevices?.addEventListener?.('devicechange', refreshMicList);
}

async function init() {
  loadKeys();
  let cfg = {};
  try {
    cfg = await (await fetch('/api/config')).json();
  } catch {
    // server unreachable; the WebSocket retry loop will show it
  }
  app.defaults = cfg.defaults ?? {};
  app.server = { ...app.server, ...cfg.server };
  app.models = Array.isArray(cfg.models) ? cfg.models : [];
  const stored = loadJson(localStorage, STORE.settings, {});
  if (!Array.isArray(stored.wakePhrases) || !stored.wakePhrases.length) {
    // Saved before wake phrases existed. Back then "Whenever I speak" and the
    // name Jarvis were the defaults, so they say nothing about what the user wants now.
    delete stored.wakePhrases;
    if (stored.activation === 'name' && stored.assistantName && stored.assistantName !== 'Jarvis') {
      stored.wakePhrases = [`Hey ${stored.assistantName}`, stored.assistantName]; // "only when I say its name"
    }
    delete stored.activation;
    if (stored.assistantName === 'Jarvis') delete stored.assistantName;
  }
  app.settings = {
    voice: 'Maly',
    language: 'km-KH,en-US',
    speed: 1,
    style: '',
    assistantName: 'Kiri',
    persona: '',
    vocabulary: [],
    webSearch: true,
    model: '',
    effort: 'high',
    inputMode: 'handsfree',
    bargeIn: true,
    activation: 'wake',
    wakePhrases: ['Hey Kiri', 'Kiri talk', "Let's start"],
    memory: true,
    recapAt: 900_000,
    ...app.defaults,
    ...stored,
  };
  if (app.settings.activation !== 'always') app.settings.activation = 'wake';
  app.settings.memory = app.settings.memory !== false;
  // A model that is no longer offered gives way to the server's own.
  if (app.models.length && !app.models.some((model) => model.id === app.settings.model)) app.settings.model = '';
  app.settings.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  app.micDevice = localStorage.getItem(STORE.mic) ?? '';

  fillVoiceOptions(cfg.voices ?? []);
  renderSettings();
  bindUi();
  connect();
  loadVoices();
  refreshMicList();
  offerToBrowserAgents();
  requestAnimationFrame(animateOrb);

  if ((!hasKey('kiri') || !hasKey('claude')) && !localStorage.getItem(STORE.welcomed)) {
    localStorage.setItem(STORE.welcomed, '1');
    openSettings(true);
  }
}

init();

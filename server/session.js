// One VoiceSession per browser tab. It wires the pipeline together:
//
//   mic PCM ──► KiriTTS realtime STT ──► transcript ──► Claude (streaming)
//                                                          │ text deltas
//   speaker ◄── PCM frames ◄── KiriTTS streaming TTS ◄── sentence chunker
//
// and handles turn taking: interrupting the assistant by voice (barge-in),
// push-to-talk, wake phrases, and keeping the assistant from answering its
// own voice (echo).
//
// With memory on, the conversation is saved after every turn and continued by
// the next session (a reload, a restart). One tab at a time owns the saved
// conversation: the tab used last. A saved conversation that began with older
// instructions and tools than the app has now is carried over to the current
// ones when it is picked up (restoreSaved), so an update of the app reaches it
// without the user having to start a new conversation.
//
// A file Claude makes is fetched to this computer as soon as its id arrives,
// and offered under the reply as a download (see files.js).
//
// Claude can change the voice and the Claude model when the user asks out loud
// (the tools in claude.js; runTool here carries them out). A setting changed
// that way is sent to the browser, which keeps the settings.
//
// Claude can also have things made with the user's skills (skills.js): each is
// a background job that Claude Code does on this computer (jobs.js). Jobs
// belong to the app, not to a tab: every tab shows them, and when one finishes
// or needs an answer, one tab that the user is using reads that out.
//
// Browser → server: JSON control messages, plus binary 16 kHz PCM16 mic audio.
// Server → browser: JSON events, plus binary audio frames with a 12-byte
// header [uint32 turnId][uint32 segment][uint32 sampleRate] then PCM16 mono.

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { ROOT, config, MAX_RECAP_AT, MIN_RECAP_AT } from './config.js';
import { STARTED_WITH, codeChanged } from './build.js';
import { JobError } from './jobs.js';
import { findSkill, loadSkills, skillLines } from './skills.js';
import { KiriTranscriber } from './kiri-stt.js';
import { FALLBACK_VOICES, KiriError, listVoices, streamSpeech } from './kiri.js';
import {
  ClaudeConversation,
  EFFORTS,
  MODEL_CHOICES,
  buildSystemPrompt,
  canSwitchModels,
  createClient,
  deleteOutputFile,
  describeClaudeError,
  describeFileError,
  fetchOutputFile,
  isFileGone,
  latestRecap,
  modelCaps,
  modelLabel,
  outputFileIds,
  setupId,
} from './claude.js';
import { fileUrl } from './files.js';
import { MAX_NOTES_CHARS, MAX_TRANSCRIPT, RECORD_VERSION, keyFingerprint } from './memory.js';
import { writeNotes } from './notes.js';
import { DEFAULT_WAKE_PHRASES, cleanWakePhrases, compileWakePhrases, findWakePhrase } from './wake.js';
import { SentenceChunker } from './chunker.js';
import { toSpeakable } from './speakable.js';
import { isLikelyEcho, normalizeForMatch } from './echo-guard.js';

const AUDIO_HEADER_BYTES = 12;
const MAX_AUDIO_FRAME = 64 * 1024;
const MAX_TEXT_INPUT = 4000;
const TTS_BATCH_CHARS = 360; // sentences waiting for TTS are merged up to this size
const BACKCHANNEL_CHARS = 5; // shorter utterances ("ok", "mm") don't interrupt the assistant
const ECHO_TAIL_MS = 4000; // keep checking for echo this long after the assistant stops
const PLAYBACK_SLACK_MS = 4000;
const HISTORY_ITEMS = 100; // past messages shown when a saved conversation is reopened
const NOTES_WAIT_MS = 20_000; // a new conversation waits this long for notes still being written
const FILE_FETCH_MS = 120_000; // how long fetching one file Claude made may take
const VOICES_TTL_MS = 5 * 60_000; // the list of voices is asked for again after this long
const VOICES_WAIT_MS = 5000; // Claude waits this long for that list; then the built-in one is used
export const MAX_PERSONA_CHARS = 20_000; // the user's own instructions; the page allows as many

export const DEFAULT_SETTINGS = Object.freeze({
  voice: config.kiri.voice,
  language: config.kiri.language,
  speed: 1,
  style: '',
  assistantName: config.assistant.name,
  persona: '',
  vocabulary: [],
  webSearch: true,
  model: '', // the Claude model; '' = the server's own (ASSISTANT_MODEL)
  effort: config.claude.effort, // how hard Claude thinks before it answers (EFFORTS in claude.js)
  inputMode: 'handsfree', // or 'ptt'
  bargeIn: true,
  activation: 'wake', // 'wake': after a wake phrase · 'always': whenever the user speaks
  wakePhrases: DEFAULT_WAKE_PHRASES,
  memory: true, // save the conversation and keep notes, on this computer
  recapAt: config.memory.recapAt, // tokens
  timeZone: '',
});

/** The Claude models to choose from: the usual ones, and the server's own if it is another. */
export function modelOptions() {
  const options = MODEL_CHOICES.map(({ id, label, about }) => ({ id, label, about }));
  if (!options.some((option) => option.id === config.claude.model)) {
    options.unshift({ id: config.claude.model, label: config.claude.model, about: 'set in .env' });
  }
  return options;
}

const LANGUAGE_RE = /^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*(,[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)*)$/;

export function sanitizeSettings(raw = {}, base = DEFAULT_SETTINGS) {
  const s = { ...base };
  if (!raw || typeof raw !== 'object') return s;
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : undefined);

  const voice = text(raw.voice, 80);
  if (voice) s.voice = voice;
  if (typeof raw.language === 'string' && LANGUAGE_RE.test(raw.language.trim())) s.language = raw.language.trim();
  if (Number.isFinite(raw.speed)) s.speed = Math.min(1.2, Math.max(0.7, Math.round(raw.speed * 100) / 100));
  if (typeof raw.style === 'string') s.style = text(raw.style, 100);
  const name = text(raw.assistantName, 40);
  if (name) s.assistantName = name;
  if (typeof raw.persona === 'string') s.persona = text(raw.persona, MAX_PERSONA_CHARS);
  if (Array.isArray(raw.vocabulary)) {
    s.vocabulary = raw.vocabulary
      .filter((term) => typeof term === 'string')
      .map((term) => term.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 50);
  }
  if (typeof raw.webSearch === 'boolean') s.webSearch = raw.webSearch;
  if (typeof raw.model === 'string') {
    const model = raw.model.trim();
    if (!model || modelOptions().some((option) => option.id === model)) s.model = model;
  }
  if (EFFORTS.includes(raw.effort)) s.effort = raw.effort;
  if (raw.inputMode === 'handsfree' || raw.inputMode === 'ptt') s.inputMode = raw.inputMode;
  if (typeof raw.bargeIn === 'boolean') s.bargeIn = raw.bargeIn;
  if (raw.activation === 'always' || raw.activation === 'wake') s.activation = raw.activation;
  else if (raw.activation === 'name') s.activation = 'wake'; // its name before wake phrases existed
  const wakePhrases = cleanWakePhrases(raw.wakePhrases);
  if (wakePhrases.length) s.wakePhrases = wakePhrases;
  if (typeof raw.memory === 'boolean') s.memory = raw.memory;
  if (Number.isFinite(raw.recapAt)) s.recapAt = Math.min(MAX_RECAP_AT, Math.max(MIN_RECAP_AT, Math.round(raw.recapAt)));
  if (typeof raw.timeZone === 'string' && /^[A-Za-z0-9_+\-/]{1,64}$/.test(raw.timeZone)) s.timeZone = raw.timeZone;
  return s;
}

/**
 * Words the speech recognizer should expect. The wake phrases are among them
 * in every listening mode: after "stop listening", saying one is the way back
 * (see keepQuiet).
 */
function vocabularyFor(settings) {
  const terms = [settings.assistantName, ...settings.vocabulary, ...settings.wakePhrases];
  return [...new Set(terms.filter(Boolean))];
}

function cleanKey(value) {
  return typeof value === 'string' ? value.trim().slice(0, 400) : '';
}

/** The files of a transcript entry that are on this computer, as the browser gets them. */
function shownFiles(files) {
  return (files ?? [])
    .filter((file) => file.name && !file.gone)
    .map((file) => ({ id: file.id, name: file.name, size: file.size, url: fileUrl(file) }));
}

/** The ids of every file a transcript lists. */
function fileIdsIn(transcript) {
  return (Array.isArray(transcript) ? transcript : []).flatMap((entry) => entry?.files ?? []).map((file) => file.id);
}

/** True for the same name, however it is typed: Claude writes down what the user said aloud. */
function sameName(a, b) {
  const plain = (name) => String(name).normalize('NFKC').trim().toLowerCase();
  return plain(a) === plain(b);
}

/** A voice as Claude is told it, e.g. "Bora (male)". */
function voiceName(voice) {
  return voice.cloned ? `${voice.name} (the user's own cloned voice)` : `${voice.name}${voice.gender ? ` (${voice.gender})` : ''}`;
}

/** The voices there are, as Claude is told them. */
function voicesLine(voices) {
  const names = (list) =>
    list
      .map((voice) => voice.name)
      .sort((a, b) => a.localeCompare(b))
      .join(', ');
  const groups = [
    ['female', voices.filter((v) => !v.cloned && v.gender === 'female')],
    ['male', voices.filter((v) => !v.cloned && v.gender === 'male')],
    ['other', voices.filter((v) => !v.cloned && v.gender !== 'female' && v.gender !== 'male')],
    ["the user's own cloned voices", voices.filter((v) => v.cloned)],
  ].filter(([, list]) => list.length);
  return `Voices to choose from: ${groups.map(([label, list]) => `${label}: ${names(list)}`).join('; ')}.`;
}

/** Said to Claude with the built-in voices when KiriTTS could not be asked which voices the account has. */
const VOICES_NOT_LISTED =
  "KiriTTS could not be asked for the voices just now, so only the built-in ones are known. The user's account may have more, such as voices they cloned.";

/** The wake phrases, as Claude is told them: "Hey Kiri", "Kiri talk" or "Let's start". */
function phraseList(phrases) {
  const quoted = phrases.map((phrase) => `"${phrase}"`);
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`;
}

/** The models there are, as Claude is told them. */
function modelsLine() {
  return `Models to choose from: ${MODEL_CHOICES.map((c) => `${c.key} (${c.label}: ${c.about})`).join('; ')}.`;
}

/** The skills written down for this app, as the files are now. */
export function readSkills() {
  return loadSkills(config.jobs.skillsDir, ROOT);
}

const JOBS_TOLD = 8; // how many jobs Claude is told about when it asks

const sentence = (text) => (/[.!?…។"”)]$/.test(text) ? text : `${text}.`);

function duration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes < 60) return count(minutes, 'minute');
  const rest = minutes % 60;
  return count(Math.floor(minutes / 60), 'hour') + (rest ? ` ${count(rest, 'minute')}` : '');
}

/** A job in a few words, as Claude is told it: j1 (Short science video: "Why does ice float?"). */
function jobName(job) {
  const request = job.request.length > 80 ? `${job.request.slice(0, 79).trimEnd()}…` : job.request;
  return `${job.id} (${job.title}: "${request}")`;
}

/** How a job stands, as Claude is told it. */
function jobLine(job) {
  const parts = [];
  if (job.status === 'working') {
    parts.push(`${jobName(job)}: working, for ${duration(Date.now() - job.startedAt)} so far.`);
    if (job.step) parts.push(`Right now: ${sentence(job.step)}`);
  } else if (job.status === 'waiting') {
    parts.push(`${jobName(job)}: waiting for the user's answer.`);
  } else if (job.signingIn) {
    parts.push(`${jobName(job)}: waiting for the user to sign in.`);
  } else if (job.status === 'failed') {
    parts.push(`${jobName(job)}: failed.`);
  } else {
    parts.push(`${jobName(job)}: ${job.status}.`);
  }
  if (job.status !== 'working') {
    if (job.signingIn) {
      parts.push(
        'A service it works with was not signed in inside Claude Code. The user has opened the sign-in: once they approve in their browser, the job starts again by itself.',
      );
    } else if (job.say) parts.push(`It said: ${sentence(job.say)}`);
    else if (job.error) parts.push(sentence(job.error));
    if (job.details) parts.push(`Details: ${sentence(job.details.replace(/\s+/g, ' '))}`);
    if (job.files.length) parts.push(`Its files, which the user can open on the screen: ${job.files.map((file) => file.name).join(', ')}.`);
    if (job.canAnswer && job.status !== 'waiting') parts.push('It can be continued with answer_job.');
  }
  return parts.join(' ');
}

/**
 * News of a job, as a note for Claude. `spoken`: the app read it out to the
 * user (true), was cut short doing so ('part'), the user dealt with the job on
 * the screen instead ('seen'), or none of these (false). `canAct`: this
 * conversation has the tools for jobs.
 */
function newsNote(job, spoken, canAct) {
  const what =
    job.status === 'done'
      ? 'has finished'
      : job.status === 'waiting'
        ? "has stopped, and waits for the user's approval or answer"
        : 'has failed';
  const parts = [`the job ${jobName(job)} ${what}.`];
  const said = job.say || job.error;
  if (said) parts.push(`It said: ${sentence(said)}`);
  if (job.files.length) parts.push(`Its files are on the user's screen: ${job.files.map((file) => file.name).join(', ')}.`);
  parts.push(
    spoken === true
      ? 'The app has already read this out to the user, so do not repeat it unless they ask.'
      : spoken === 'part'
        ? 'The app was reading this out when the user interrupted it, so they may not have heard all of it.'
        : spoken === 'seen'
          ? 'The user has seen this on the screen, so do not repeat it unless they ask.'
          : 'The user has not heard this yet: tell them, briefly, along with your answer.',
  );
  if (!canAct && job.status === 'waiting') {
    parts.push('This conversation cannot answer jobs: the user answers it on the screen, or reloads the page and then tells you.');
  }
  return `[Voice system note: ${parts.join(' ')}]`;
}

/** What the app says aloud when a job has news. */
function newsLine(job) {
  if (job.status !== 'failed') return job.say;
  return /[\u1780-\u17FF]/.test(job.say) ? job.say : `${job.title}: the job failed. ${sentence(job.error || job.say)}`;
}

/** A short apology in the user's language, for requests Claude declines. */
function refusalLine(userText) {
  return /[\u1780-\u17FF]/.test(userText)
    ? 'សូមទោស ខ្ញុំមិនអាចជួយរឿងនេះបានទេ។'
    : "Sorry, I can't help with that one.";
}

class Turn {
  constructor(id) {
    this.id = id;
    this.abort = new AbortController();
    this.chunker = new SentenceChunker();
    this.queue = []; // sentences waiting for TTS
    this.segments = []; // { index, text } sent to TTS, in order
    this.ttsBusy = false;
    this.ttsBroken = false;
    this.textEnded = false;
    this.committed = false; // Claude's reply is in the conversation history
    this.audioStarted = false;
    this.audioEndSent = false;
    this.playbackEndEstimate = 0;
    this.heardSegment = -1; // last segment the browser started playing
    this.fullText = '';
    this.watchdog = null;
    this.said = null; // { text, source }: what the user said to start this turn
    this.inTranscript = false; // the user's words are in the saved transcript
    this.entry = null; // the reply's entry in the saved transcript
    this.files = []; // files Claude made in this turn: { id }, plus { name, size } once fetched
    this.orphans = 0; // how many of them are left without their reply in Claude's history
    // What Claude changed in this turn: settings by name, and what it did with
    // jobs in a few words each: { voice?, model?, jobs?: ['started the job j1 …'] }
    this.changes = {};
    this.orphanChanges = null; // those, once their reply is no longer in Claude's history
    this.gap = false; // Claude went on to use a tool: the next text does not run on from the last
    this.news = ''; // the id of the job whose news this turn reads out: the app speaking, not Claude
    this.fresh = false; // Claude was asked for a new conversation: it begins when this reply has ended
    this.hush = false; // Claude was told to stop listening, in this reply
  }

  get aborted() {
    return this.abort.signal.aborted;
  }

  heardText() {
    return this.segments
      .filter((segment) => segment.index <= this.heardSegment)
      .map((segment) => segment.text)
      .join(' ');
  }

  /** What the speakers are (or will shortly be) saying, for echo checks. */
  echoReference() {
    return this.segments
      .filter((segment) => segment.index <= this.heardSegment + 1)
      .map((segment) => segment.text)
      .join(' ');
  }
}

export class VoiceSession {
  constructor(ws, { log, memory = null, files = null, jobs = null }) {
    this.ws = ws;
    this.log = log;
    this.files = files; // FileStore shared by all tabs, or null
    this.jobs = jobs; // JobManager shared by all tabs, or null
    this.engaged = false; // the user has used this tab (Start, a typed message): it can play sound, so it may speak up
    this.announcements = []; // jobs whose news waits to be read out here
    this.onJob = (job) => this.send({ type: 'job', job });
    this.onNews = (job) => this.announce(job);
    jobs?.on('job', this.onJob);
    jobs?.on('news', this.onNews);
    this.servicesShown = false; // Settings is open in this tab's page: it is told when a service's standing changes
    this.onServices = () => {
      if (this.servicesShown && !this.closed) this.sendServices().catch((err) => this.log.error('could not list the services', err));
    };
    jobs?.on('services', this.onServices);
    this.fileQueue = Promise.resolve(); // files are fetched one at a time, in the order they were made
    this.settings = { ...DEFAULT_SETTINGS };
    this.settingsRev = 0; // how many times a setting was changed here, not in the browser
    this.voices = null; // { key, at, list }: the voices of the KiriTTS key, as last listed
    this.pageBuild = ''; // the app's code as it was when this tab's page was loaded (see build.js)
    this.buildTold = ''; // the notice about an update of the app that this tab was last given
    this.before = null; // a stored conversation as it was before it was carried over, until it is saved again
    this.keys = { kiri: '', claude: '' };
    this.configured = false;
    this.chat = null;
    this.chatKeyId = ''; // fingerprint of the key this.chat was made with
    this.conversation = null; // { id, createdAt } of this.chat
    this.transcript = []; // what was said in this.chat, for the screen and the notes
    this.memory = memory; // MemoryStore shared by all tabs, or null
    this.memoryOn = false; // this tab saves to it
    this.detached = false; // another tab took the saved conversation over
    this.resuming = null; // set while this tab is taking the conversation back
    this.listenSeq = 0; // Start/Stop presses and push-to-talk presses, counted, so
    this.pttSeq = 0; //    one that had to wait is dropped if a later one came meanwhile
    this.saved = null; // a stored conversation that this key can't continue (yet)
    this.notes = '';
    this.ready = Promise.resolve(); // settles when saved memory has been read
    this.attachSeq = 0;
    this.saveFailed = false;
    this.wakePatterns = compileWakePhrases(this.settings.wakePhrases);
    this.awakeUntil = 0;
    this.sleepTimer = null;
    this.wakeShown = null; // the wake state the browser was last told
    this.quiet = false; // the user told it to stop listening: only a wake phrase is heard (see keepQuiet)
    this.quietShown = false; // the browser was told so
    this.stt = null;
    this.listening = false; // the user wants the mic on
    this.listenGeneration = 0;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.turn = null;
    this.turnSeq = 0;
    this.lastState = '';
    this.pttDown = false;
    this.bargeCandidate = false;
    this.lastSpoken = { text: '', until: 0 };
    this.closed = false;

    ws.on('message', (data, isBinary) => {
      if (isBinary) this.onAudio(data);
      else this.onControl(data);
    });
    ws.on('close', () => this.dispose());
    ws.on('error', () => this.dispose());
  }

  // ───────────────────────────── messaging ─────────────────────────────

  send(payload) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
  }

  error(source, message, extra = {}) {
    this.log.warn(`[${source}] ${message}`);
    this.send({ type: 'error', source, message, ...extra });
  }

  get kiriKey() {
    return this.keys.kiri || config.kiri.apiKey;
  }

  get claudeKey() {
    return this.keys.claude || config.claude.apiKey;
  }

  /** The Claude model the user wants: chosen in Settings or by asking, else the server's own. */
  get model() {
    return this.settings.model || config.claude.model;
  }

  state() {
    if (this.turn) return this.turn.audioStarted ? 'speaking' : 'thinking';
    if (this.listening) return this.stt?.isOpen ? 'listening' : 'connecting';
    return 'idle';
  }

  publishState() {
    const state = this.state();
    if (state === this.lastState) return;
    this.lastState = state;
    this.send({ type: 'state', state });
  }

  assistantActive() {
    return Boolean(this.turn);
  }

  // ─────────────────────────── control messages ───────────────────────────

  async onControl(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    try {
      switch (msg.type) {
        case 'configure':
          this.configure(msg);
          break;
        // Using a tab that had handed the conversation over takes it back first.
        // Only then is there anything to wait for: otherwise a message takes
        // effect at once, so the audio right behind a press is not overtaken.
        case 'listen': {
          const press = ++this.listenSeq;
          if (msg.on) this.engaged = true;
          const taking = msg.on ? this.resume() : null;
          if (taking) await taking;
          if (press !== this.listenSeq) break; // pressed again meanwhile: the later press decides
          if (msg.on && this.quiet) {
            // Pressing Start is asking to be heard: a quiet the user had asked for is over.
            this.quiet = false;
            this.publishWake();
          }
          await this.setListening(Boolean(msg.on));
          // News of a job that came while nobody was here to hear it.
          if (msg.on && !this.closed) for (const job of this.jobs?.unheardNews() ?? []) this.announce(job);
          break;
        }
        case 'text': {
          if (typeof msg.text !== 'string') break;
          this.engaged = true;
          const taking = this.resume();
          if (taking) await taking;
          this.userSaid(msg.text.slice(0, MAX_TEXT_INPUT), 'text');
          break;
        }
        case 'ptt': {
          const press = ++this.pttSeq;
          if (msg.down) this.engaged = true;
          const taking = msg.down ? this.resume() : null;
          if (taking) await taking;
          if (press !== this.pttSeq) break; // released meanwhile
          this.onPushToTalk(Boolean(msg.down), Boolean(msg.cancel));
          break;
        }
        case 'interrupt':
          this.interrupt('user');
          break;
        case 'playback':
          this.onPlayback(msg);
          break;
        case 'reset': {
          const taking = this.resume();
          if (taking) await taking;
          await this.resetConversation();
          break;
        }
        case 'memory.get':
          await this.sendMemory();
          break;
        case 'memory.notes':
          if (typeof msg.notes === 'string') await this.editNotes(msg.notes);
          break;
        case 'memory.forget':
          await this.forgetEverything();
          break;
        case 'job.answer':
        case 'job.stop':
        case 'job.open':
        case 'job.dismiss':
        case 'job.signin':
        case 'job.signin.cancel':
          await this.onJobControl(msg);
          break;
        case 'services.get':
          this.servicesShown = true;
          await this.sendServices(msg.fresh === true);
          break;
        case 'services.stop': // Settings was closed: Claude Code is not asked for a page nobody looks at
          this.servicesShown = false;
          break;
        case 'service.signin':
        case 'service.signin.cancel':
          await this.onServiceControl(msg);
          break;
        default:
          break;
      }
    } catch (err) {
      this.log.error('control message failed', err);
      this.error('server', `Something went wrong: ${err.message}`);
    }
  }

  /** The user did something with a job on the screen. */
  async onJobControl(msg) {
    if (!this.jobs || typeof msg.id !== 'string') return;
    try {
      if (msg.type === 'job.answer') this.jobs.answer(msg.id, typeof msg.message === 'string' ? msg.message : '');
      else if (msg.type === 'job.stop') await this.jobs.stop(msg.id);
      else if (msg.type === 'job.open') this.jobs.open(msg.id, Number.isInteger(msg.file) ? msg.file : undefined);
      // The sign-in goes on by itself from here: how it ends shows on the job's card.
      else if (msg.type === 'job.signin') this.jobs.signIn(msg.id, (name) => findSkill(readSkills(), name));
      else if (msg.type === 'job.signin.cancel') await this.jobs.cancelSignIn(msg.id);
      else this.jobs.dismiss(msg.id);
    } catch (err) {
      if (!(err instanceof JobError)) throw err;
      this.send({ type: 'notice', message: err.message });
    }
  }

  /** Tells the browser the jobs there are, and the skills that can start one. */
  sendJobs() {
    if (!this.jobs) return;
    this.send({
      type: 'jobs',
      jobs: this.jobs.list(),
      skills: readSkills().map(({ name, title, ready }) => ({ name, title, ready })),
    });
  }

  /** The user pressed Sign in, or Cancel, for a service in Settings. How it goes shows there. */
  async onServiceControl(msg) {
    if (!this.jobs || typeof msg.name !== 'string') return;
    try {
      if (msg.type === 'service.signin') this.jobs.signInService(msg.name, readSkills());
      else await this.jobs.cancelServiceSignIn(msg.name);
    } catch (err) {
      if (!(err instanceof JobError)) throw err;
      // Said in that service's row: the Settings window covers the pop-ups.
      this.send({ type: 'service.error', name: msg.name.slice(0, 60), message: err.message });
    }
  }

  /**
   * Tells the browser how the services stand that the skills work with
   * (Settings shows them): at once as far as is known, and once more when
   * Claude Code has been asked.
   * @param {boolean} [fresh] ask Claude Code even if it was asked a moment ago
   */
  async sendServices(fresh = false) {
    if (!this.jobs) {
      this.send({ type: 'services', services: [] });
      return;
    }
    const skills = readSkills();
    const since = fresh ? Date.now() : 0;
    const known = this.jobs.knownServices(skills, { since });
    this.send({ type: 'services', services: known });
    if (!known.some((service) => service.status === 'checking')) return;
    this.send({ type: 'services', services: await this.jobs.checkServices(skills, { since }) });
  }

  /**
   * Says so, once, when the running app or this page is older than the app's
   * files on disk. An update takes both: the app started again, and the page
   * reloaded. Without it, whatever was updated seems not to work, with no sign of why.
   */
  checkBuild() {
    let message = '';
    if (codeChanged()) {
      message =
        'The app was updated while it was running, so it is still the old one. Close it (Ctrl+C in its window), start it again, and reload this page.';
    } else if (this.pageBuild && this.pageBuild !== STARTED_WITH) {
      message = 'The app was updated. Reload this page (F5) to finish the update.';
    }
    if (!message || message === this.buildTold) return;
    this.buildTold = message;
    this.send({ type: 'notice', keep: true, message });
  }

  configure(msg) {
    if (typeof msg.build === 'string') this.pageBuild = msg.build.slice(0, 64);
    // A page that does not say which version it is was loaded from a version of
    // the app from before pages did: it is the old page, whatever else it sends.
    else if (!this.configured) this.pageBuild = 'unnamed';
    const before = this.settings;
    this.settings = sanitizeSettings(msg.settings, before);
    const after = this.settings;
    if ((Number(msg.rev) || 0) < this.settingsRev) {
      // Sent before the browser heard that Claude changed the voice or the
      // model (pushSettings): its old values must not undo that.
      after.voice = before.voice;
      after.model = before.model;
    }
    const changed = (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]);
    let claudeKeyChanged = false;

    if (msg.keys && typeof msg.keys === 'object') {
      const kiri = cleanKey(msg.keys.kiri);
      const claude = cleanKey(msg.keys.claude);
      const kiriChanged = kiri !== this.keys.kiri;
      claudeKeyChanged = claude !== this.keys.claude;
      this.keys = { kiri, claude };
      if (claudeKeyChanged && this.chat) {
        // A conversation's thinking is tied to the account that produced it, so
        // it can't continue with a different key.
        if (this.chat.started) {
          if (this.memoryOn) {
            // It stays stored: if its own key comes back before the next turn, it continues.
            this.saved = this.record();
          } else {
            this.send({ type: 'notice', keep: true, message: 'Claude key changed, so a new conversation starts.' });
          }
        }
        this.chat = null;
      }
      if (kiriChanged && this.stt) this.restartStt();
    }

    // The system prompt and tools are fixed per conversation (see claude.js), so
    // new settings reach a running conversation as a note, or wait for the next one.
    if (this.chat) {
      this.chat.recapAt = after.recapAt;
      this.chat.timeZone = after.timeZone;
      this.chat.effort = after.effort; // no part of the history: the next reply already thinks that hard
      if (!this.chat.started && !this.turn) {
        if (['assistantName', 'persona', 'webSearch', 'timeZone', 'model'].some(changed)) this.chat = null;
      } else {
        if (changed('model')) this.moveToModel();
        if (changed('assistantName') || changed('persona')) {
          this.chat.noteSettings({
            ...(changed('assistantName') ? { name: after.assistantName } : {}),
            ...(changed('persona') ? { persona: after.persona } : {}),
          });
          this.persist();
        }
        if (changed('webSearch')) {
          this.send({ type: 'notice', message: 'Web search changes apply from the next new conversation (+).' });
        }
      }
    }

    // A tab that had handed the conversation to another one stays passive when
    // its connection comes back. Using it again takes the conversation back.
    if (!this.configured && msg.detached === true) this.detached = true;

    const wantsMemory = Boolean(this.memory) && after.memory;
    if (wantsMemory && !this.memoryOn && !this.detached) {
      this.ready = this.attachMemory();
    } else if (!wantsMemory && this.memoryOn) {
      // Stop saving. What is already on disk stays until "Forget everything".
      this.memoryOn = false;
      this.saved = null;
      this.memory.release(this);
    } else if (this.memoryOn && claudeKeyChanged && this.saved && !this.turn) {
      if (this.restoreSaved()) this.sendHistory(); // the stored conversation's own key is back
    }

    if (!this.configured || ['activation', 'inputMode', 'wakePhrases'].some(changed)) {
      this.wakePatterns = compileWakePhrases(after.wakePhrases);
      // The user set anew how it listens: a quiet they had asked for is over.
      if (changed('activation') || changed('inputMode')) this.quiet = false;
      this.wakeShown = null;
      this.publishWake();
    }

    if (this.stt) {
      const hearsDifferently =
        changed('language') || JSON.stringify(vocabularyFor(before)) !== JSON.stringify(vocabularyFor(after));
      if (hearsDifferently) {
        this.restartStt();
      } else if (changed('inputMode')) {
        this.pttDown = false;
        this.stt.clear();
        this.stt.setSilence(this.silenceMs());
      }
    }
    const first = !this.configured;
    this.configured = true;
    this.send({
      type: 'configured',
      hasKiriKey: Boolean(this.kiriKey),
      hasClaudeKey: Boolean(this.claudeKey),
    });
    if (first) this.sendJobs();
    this.checkBuild();
  }

  /** Another model was chosen in Settings while a conversation is running: it carries on there. */
  moveToModel() {
    const chat = this.chat;
    if (!chat || chat.model === this.model) return;
    if (!canSwitchModels(chat.provenModel, this.model)) {
      this.send({
        type: 'notice',
        message: `This conversation stays on ${modelLabel(chat.provenModel)}. The new model applies from the next new conversation (+).`,
      });
      return;
    }
    // On trial until it answers; see modelRejected for what happens if it doesn't.
    chat.switchModel(this.model);
  }

  /**
   * A setting was changed here, not in the browser: by Claude, when asked out
   * loud, or because a model could not be used. The browser keeps the settings,
   * so it is told, and saves and shows the new value.
   */
  pushSettings(patch) {
    Object.assign(this.settings, patch);
    this.settingsRev++;
    this.send({ type: 'settings', rev: this.settingsRev, settings: patch });
  }

  /** Starts a new conversation. With memory on, the old one is first kept as notes. */
  async resetConversation() {
    this.interrupt('reset');
    await this.ready;
    await this.endConversation();
  }

  /**
   * Ends the conversation as it stands: off the screen, and out of what Claude
   * is given. With memory on, it is first kept as notes. Everything but the
   * disk is done before this returns, so what the user says next is already
   * part of a new conversation.
   */
  endConversation() {
    const old = this.chat?.started ? this.record() : this.saved;
    this.dropConversation();
    this.send({ type: 'reset' });
    if (!this.memoryOn || !this.memory.ownedBy(this)) return Promise.resolve();
    if (old) this.archive(old);
    return this.memory.clearConversation().catch((err) => this.log.error('could not clear the saved conversation', err));
  }

  /**
   * The user asked Claude for a new conversation, and the reply that said so
   * has ended, however it ended (see planNewConversation).
   */
  startAfresh() {
    this.endConversation();
    this.send({ type: 'notice', message: 'New conversation started.' });
  }

  dropConversation() {
    this.chat = null;
    this.saved = null;
    this.before = null;
    this.conversation = null;
    this.transcript = [];
  }

  /** What a conversation needs besides its history. */
  chatOptions() {
    return {
      apiKey: this.claudeKey,
      model: this.model,
      effort: this.settings.effort,
      maxTokens: config.claude.maxTokens,
      timeZone: this.settings.timeZone,
      recapAt: this.settings.recapAt,
      cacheTtl: config.claude.cacheTtl,
    };
  }

  async ensureChat() {
    if (this.chat) return this.chat;
    if (this.saved && !this.restoreSaved()) {
      // Stored with another key, or with a model that this one can't take over from.
      this.send({
        type: 'notice',
        keep: true,
        message: 'The Claude key or model changed, so a new conversation starts. Notes about you are kept.',
      });
      this.archive(this.saved);
      this.dropConversation();
    }
    if (this.chat) return this.chat;

    // Notes from the conversation that just ended may still be on their way.
    if (this.memoryOn && this.memory.notesJob) {
      await Promise.race([this.memory.notesJob, new Promise((resolve) => setTimeout(resolve, NOTES_WAIT_MS))]);
    }
    if (this.memoryOn) this.notes = await this.memory.loadNotes().catch(() => this.notes);
    if (this.chat) return this.chat; // another turn got here first

    this.chat = new ClaudeConversation(this.conversationSetup());
    this.chatKeyId = keyFingerprint(this.claudeKey);
    this.conversation = { id: randomUUID(), createdAt: new Date().toISOString() };
    this.transcript = [];
    return this.chat;
  }

  /**
   * What a conversation that begins now is given: its instructions and its
   * tools, as the app and the user's settings and skills are at this moment.
   * `setup` identifies the app's part of it (setupId in claude.js).
   */
  conversationSetup() {
    const s = this.settings;
    // Files only make sense if they can reach the user (see collectFile).
    const files = Boolean(this.files) && modelCaps(this.model).sandbox;
    // The skills as they are written down now.
    const skills = skillLines(this.jobs ? readSkills().filter((skill) => skill.ready) : []);
    return {
      ...this.chatOptions(),
      webSearch: s.webSearch,
      files,
      settingsTools: true,
      sessionTools: true,
      jobTools: skills.length > 0,
      setup: setupId(skills),
      system: buildSystemPrompt({
        name: s.assistantName,
        persona: s.persona,
        webSearch: s.webSearch,
        timeZone: s.timeZone,
        memory: this.memoryOn,
        notes: this.memoryOn ? this.notes : '',
        files,
        settings: true,
        session: true,
        skills,
      }),
    };
  }

  // ─────────────────────────────── memory ───────────────────────────────

  /** Makes this tab the one that saves, and picks up the stored conversation. */
  async attachMemory() {
    const attempt = ++this.attachSeq;
    // Switched on while a conversation is running: that one becomes the saved one.
    // (A message that arrives while the disk is being read is not that case: it
    // waits for this, and continues what was saved.)
    const midConversation = Boolean(this.chat?.started || this.turn);
    this.memoryOn = true;
    this.memory.claim(this);
    let record = null;
    try {
      [record, this.notes] = await Promise.all([this.memory.loadConversation(), this.memory.loadNotes()]);
    } catch (err) {
      this.log.error('could not read saved memory', err);
      this.send({ type: 'notice', message: `Couldn't read the saved conversation: ${err.message}` });
    }
    if (this.closed || attempt !== this.attachSeq || !this.memoryOn || !this.memory.ownedBy(this)) return;

    if (midConversation) {
      // An older stored conversation is kept as notes.
      if (record && record.id !== this.conversation?.id) this.archive(record);
      this.persist();
    } else {
      this.chat = null;
      this.saved = record;
      // Show what is saved, which may be nothing: the screen must not keep a
      // conversation that Claude no longer has. (One that this key can't
      // continue is not shown; see ensureChat.)
      if (!record || this.restoreSaved()) this.sendHistory();
    }
    this.sendMemory();
  }

  /** Continues the stored conversation, if this key can and the model chosen now can take it over. */
  restoreSaved() {
    const record = this.saved;
    if (!record || record.keyId !== keyFingerprint(this.claudeKey) || !canSwitchModels(record.model, this.model)) {
      return false;
    }
    const now = this.conversationSetup();
    if (record.claude.setup === now.setup) {
      this.chat = ClaudeConversation.restore(record.claude, this.chatOptions());
      this.before = null;
    } else {
      // It began with instructions and tools that the app no longer gives (the
      // app was updated, or the skills changed): what was said goes on under
      // the current ones. The record as it was is kept until this is saved.
      this.chat = ClaudeConversation.carryOver(record.claude, now);
      this.before = record;
      this.log.debug('the saved conversation was carried over to the current instructions and tools');
    }
    // It may have run on another model last time. The one chosen now takes it
    // over, on trial until it answers (see switchModel in claude.js).
    if (this.chat.model !== this.model) this.chat.switchModel(this.model);
    this.chatKeyId = record.keyId;
    this.conversation = { id: record.id, createdAt: record.createdAt };
    this.transcript = Array.isArray(record.transcript) ? record.transcript : [];
    this.saved = null;
    // Files are found in the history as it was stored: a carried-over one no longer lists them.
    this.recoverFiles(record.claude.messages).catch((err) => this.log.error('could not recover files', err));
    return true;
  }

  /** The conversation as it is stored. */
  record() {
    if (this.transcript.length > MAX_TRANSCRIPT) this.transcript = this.transcript.slice(-MAX_TRANSCRIPT);
    return {
      version: RECORD_VERSION,
      id: this.conversation.id,
      createdAt: this.conversation.createdAt,
      updatedAt: new Date().toISOString(),
      model: this.chat.provenModel,
      keyId: this.chatKeyId,
      claude: this.chat.toJSON(),
      transcript: this.transcript,
    };
  }

  /** Saves the conversation. Called whenever a turn changes it. */
  persist() {
    if (!this.memoryOn || !this.chat?.started || !this.memory.ownedBy(this)) return;
    if (this.before) {
      // The first save after a carry-over replaces the conversation as an older
      // version of the app stored it. That one is put aside first, once.
      this.memory.keepBefore(this.before).catch((err) => this.log.warn(`could not keep the conversation as it was: ${err.message}`));
      this.before = null;
    }
    this.memory.saveConversation(this.record()).then(
      () => {
        this.saveFailed = false;
      },
      (err) => {
        this.log.error('could not save the conversation', err);
        if (!this.saveFailed) this.send({ type: 'notice', message: `Couldn't save the conversation: ${err.message}` });
        this.saveFailed = true;
      },
    );
  }

  /** Keeps what matters from a finished conversation as notes. Runs in the background. */
  archive(record) {
    const transcript = Array.isArray(record.transcript) ? record.transcript : [];
    if (!this.memory || !transcript.some((entry) => entry.role === 'user')) return;
    const request = {
      apiKey: this.claudeKey,
      model: this.model,
      name: this.settings.assistantName,
      recap: latestRecap(record.claude?.messages),
      transcript,
    };
    this.memory
      .updateNotes((notes) => writeNotes({ ...request, notes, signal: AbortSignal.timeout(90_000) }))
      .then(
        () => this.log.debug('notes updated'),
        (err) => {
          this.log.warn(`could not update the notes: ${describeClaudeError(err, request.model)}`);
          this.send({ type: 'notice', message: "Couldn't update the notes from the last conversation." });
        },
      )
      .finally(() => !this.closed && this.sendMemory());
  }

  sendHistory() {
    const items = this.transcript.slice(-HISTORY_ITEMS).map(({ role, text, source, interrupted, at, files }) => {
      const lost = files?.filter((file) => file.gone).length;
      return {
        role,
        text,
        source,
        interrupted,
        // `at` lets a file that is still being fetched find its reply later.
        ...(files?.length ? { at, files: shownFiles(files), ...(lost ? { lost } : {}) } : {}),
      };
    });
    const earlier = this.transcript.length > items.length;
    // A message that was waiting for saved memory is already on the user's screen.
    const waiting = this.turn && !this.turn.inTranscript ? this.turn.said : null;
    if (waiting) items.push({ role: 'user', text: waiting.text, source: waiting.source });
    this.send({ type: 'history', items, earlier });
  }

  /** Tells the browser what is remembered, for Settings. */
  async sendMemory() {
    if (this.memory) this.notes = await this.memory.loadNotes().catch(() => this.notes);
    this.send({
      type: 'memory',
      available: Boolean(this.memory),
      notes: this.memory ? this.notes : '',
      updating: Boolean(this.memory?.notesJob),
      tokens: this.chat?.contextTokens ?? this.saved?.claude?.contextTokens ?? 0,
      recapAt: this.settings.recapAt,
    });
  }

  /** The user edited the notes in Settings. They apply from the next new conversation. */
  async editNotes(text) {
    if (!this.memory) return;
    if (this.memory.notesJob) await this.memory.notesJob; // don't let a running update overwrite the edit
    await this.memory.saveNotes(text.slice(0, MAX_NOTES_CHARS));
    this.send({ type: 'memory.saved' });
  }

  async forgetEverything() {
    this.interrupt('reset');
    await this.ready;
    // Files that never got here are not in the store, but Anthropic still has them.
    const made = [...fileIdsIn(this.transcript), ...fileIdsIn(this.saved?.transcript)];
    this.dropConversation();
    this.notes = '';
    if (this.memory) {
      // If another tab holds the conversation, it lets go, so nothing writes it back.
      this.memory.claim(this);
      if (!this.memoryOn) this.memory.release(this);
      await this.memory.forget();
    }
    let left = [];
    if (this.files) {
      const cleared = await this.files.clear().catch((err) => {
        this.log.error('could not delete the stored files', err);
        return { removed: [], left: [] };
      });
      left = cleared.left;
      this.deleteRemoteFiles([...new Set([...cleared.removed.map((entry) => entry.id), ...made])]);
    }
    this.send({ type: 'reset' });
    if (left.length) {
      // Said plainly: "forgot everything" must not hide a file that is still there.
      const names = left.map((entry) => `"${entry.name}"`).join(', ');
      const [it, is] = left.length === 1 ? ['it', 'It'] : ['them', 'They'];
      this.send({
        type: 'notice',
        keep: true,
        message: `Couldn't delete ${names} from ${this.files.dir}. ${is} may be open in another program: close ${it}, then delete ${it} there yourself.`,
      });
    }
    this.send({ type: 'notice', message: `${this.settings.assistantName} forgot everything.` });
    await this.sendMemory();
  }

  /** Another tab took over the saved conversation: stop here, so only one of them talks. */
  onMemoryTaken() {
    if (this.closed || !this.memoryOn) return;
    this.interrupt('moved'); // a reply in progress is saved as interrupted before the conversation moves
    // News of a job that was waiting to be read out here is left for Claude to tell, in the other tab.
    for (const job of this.announcements.splice(0)) this.jobs?.unspoken(job.id);
    this.memoryOn = false;
    this.detached = true;
    this.dropConversation();
    this.setListening(false);
    this.send({ type: 'detached' });
  }

  /**
   * The user is back in this tab: take the conversation over, as the other tab
   * left it. Returns a promise while that is going on, and null when there is
   * nothing to wait for.
   */
  resume() {
    if (!this.detached) return this.resuming;
    this.detached = false;
    if (!this.memory || !this.settings.memory) return null;
    this.ready = this.attachMemory();
    const resuming = this.ready.finally(() => {
      if (this.resuming === resuming) this.resuming = null;
    });
    this.resuming = resuming;
    return resuming;
  }

  // ─────────────────────────── wake phrases ───────────────────────────

  /** It waits for a wake phrase: the user set it up so, or told it to stop listening (keepQuiet). */
  wakeMode() {
    return (this.settings.activation === 'wake' || this.quiet) && this.settings.inputMode === 'handsfree';
  }

  isAwake() {
    // Told to keep quiet, it takes nothing but a wake phrase, also while it speaks and right after.
    return !this.quiet && (this.assistantActive() || Date.now() < this.awakeUntil);
  }

  /** Keeps listening without a wake phrase for a while longer. (Not when it was told to keep quiet.) */
  stayAwake(chime = false) {
    clearTimeout(this.sleepTimer);
    if (this.quiet) {
      this.awakeUntil = 0;
    } else {
      const window = config.assistant.wakeWindowMs;
      this.awakeUntil = Date.now() + window;
      // While a reply is in progress it stays awake anyway; the end of the turn starts the countdown again.
      this.sleepTimer = setTimeout(() => !this.closed && this.publishWake(), window + 20);
    }
    this.publishWake(chime);
  }

  publishWake(chime = false) {
    if (!this.wakeMode()) {
      this.wakeShown = null;
      // The browser knows from the settings that it listens all the time. It is
      // told only that a quiet it had been told of is over.
      if (this.quietShown) {
        this.quietShown = false;
        this.send({ type: 'wake', on: true, ...(chime ? { chime: true } : {}) });
      }
      return;
    }
    const on = this.isAwake();
    if (on === this.wakeShown && this.quiet === this.quietShown && !chime) return;
    this.wakeShown = on;
    this.quietShown = this.quiet;
    this.send({ type: 'wake', on, ...(this.quiet ? { quiet: true } : {}), ...(chime ? { chime: true } : {}) });
  }

  // ─────────────────────────── listening (STT) ───────────────────────────

  silenceMs() {
    return this.settings.inputMode === 'ptt' ? null : config.kiri.vadSilenceMs;
  }

  async setListening(on) {
    const generation = ++this.listenGeneration;
    clearTimeout(this.reconnectTimer);
    if (!on) {
      this.listening = false;
      this.pttDown = false;
      this.closeStt();
      this.publishState();
      this.send({ type: 'listening', on: false });
      return;
    }
    if (!this.kiriKey) {
      this.error('kiri', 'Add your KiriTTS API key in Settings to start listening.', { code: 'missing_key' });
      this.send({ type: 'listening', on: false });
      return;
    }
    this.listening = true;
    this.publishState();
    try {
      await this.openStt();
    } catch (err) {
      if (generation !== this.listenGeneration) return; // a newer call decides
      this.listening = false;
      this.publishState();
      this.error('kiri', err.message, { fatal: true });
      this.send({ type: 'listening', on: false });
      return;
    }
    if (generation !== this.listenGeneration) return; // a newer call decides
    if (!this.listening) {
      this.closeStt();
      return;
    }
    this.reconnectAttempts = 0;
    this.publishState();
    this.send({ type: 'listening', on: true });
  }

  async openStt() {
    if (this.stt) return this.sttReady;
    const stt = new KiriTranscriber({
      apiKey: this.kiriKey,
      url: config.kiri.realtimeUrl,
      language: this.settings.language,
      model: config.kiri.sttModel,
      vocabulary: vocabularyFor(this.settings),
      silenceMs: this.silenceMs(),
    });
    this.stt = stt;
    stt.on('partial', (text) => this.stt === stt && this.onPartial(text));
    stt.on('final', (text) => this.stt === stt && this.onFinal(text));
    stt.on('speech_started', () => this.stt === stt && this.onSpeechStarted());
    stt.on('error', (err) => {
      if (this.stt !== stt) return;
      if (err.realtimeFatal) {
        this.stopListening(err.message);
      } else {
        this.send({ type: 'notice', message: err.message });
      }
    });
    stt.on('close', ({ code, expected, error }) => {
      if (this.stt !== stt) return;
      this.stt = null;
      if (expected || !this.listening) return;
      if (error?.realtimeFatal) {
        this.stopListening(error.message);
        return;
      }
      this.log.warn(`speech recognition socket closed (${code}); reconnecting`);
      this.scheduleReconnect();
    });
    // Callers that arrive while this connection is still opening wait for the same one.
    this.sttReady = stt.connect().catch((err) => {
      if (this.stt === stt) this.stt = null;
      throw err;
    });
    return this.sttReady;
  }

  closeStt() {
    const stt = this.stt;
    this.stt = null;
    stt?.close();
  }

  restartStt() {
    if (!this.listening) return;
    this.closeStt();
    this.setListening(true);
  }

  stopListening(message) {
    this.listening = false;
    this.pttDown = false;
    this.closeStt();
    this.publishState();
    this.error('kiri', message, { fatal: true });
    this.send({ type: 'listening', on: false });
  }

  scheduleReconnect() {
    if (this.closed || !this.listening) return;
    if (this.reconnectAttempts >= 5) {
      this.stopListening('Lost the connection to KiriTTS speech recognition. Press Start to try again.');
      return;
    }
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 10_000);
    this.reconnectAttempts++;
    this.publishState();
    this.send({ type: 'notice', message: 'Reconnecting to speech recognition…' });
    this.reconnectTimer = setTimeout(async () => {
      if (this.closed || !this.listening || this.stt) return;
      const generation = this.listenGeneration;
      try {
        await this.openStt();
        if (generation !== this.listenGeneration) return; // a newer Start/Stop decides
        if (!this.listening) {
          this.closeStt();
          return;
        }
        this.reconnectAttempts = 0;
        this.publishState();
        this.send({ type: 'notice', message: 'Speech recognition reconnected.' });
      } catch (err) {
        if (generation !== this.listenGeneration) return;
        if ((err instanceof KiriError && err.fatal) || err.realtimeFatal) this.stopListening(err.message);
        else this.scheduleReconnect();
      }
    }, delay);
  }

  onAudio(data) {
    const stt = this.stt;
    if (!stt?.isOpen || data.length === 0 || data.length > MAX_AUDIO_FRAME || data.length % 2) return;
    const { inputMode, bargeIn } = this.settings;
    if (inputMode === 'ptt' && !this.pttDown) return;
    if (inputMode === 'handsfree' && !bargeIn && this.assistantActive()) return; // half-duplex
    stt.append(Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  onPushToTalk(down, cancel = false) {
    if (this.settings.inputMode !== 'ptt' || !this.stt?.isOpen) return;
    if (down && !this.pttDown) {
      this.pttDown = true;
      this.interrupt('ptt');
      this.stt.clear();
    } else if (!down && this.pttDown) {
      this.pttDown = false;
      // A tap too short to hold any words is discarded rather than transcribed.
      if (cancel) this.stt.clear();
      else this.stt.commit();
    }
  }

  /** Text that, if transcribed, is most likely the assistant hearing itself. */
  echoReference() {
    const parts = [];
    if (this.turn) parts.push(this.turn.echoReference());
    if (Date.now() < this.lastSpoken.until) parts.push(this.lastSpoken.text);
    return parts.join(' ').trim();
  }

  isEcho(text) {
    if (this.settings.inputMode === 'ptt') return false;
    return isLikelyEcho(text, this.echoReference());
  }

  onSpeechStarted() {
    const { inputMode, bargeIn } = this.settings;
    if (this.assistantActive() && inputMode === 'handsfree' && bargeIn) {
      this.bargeCandidate = true;
      this.send({ type: 'duck', on: true }); // lower the assistant's voice while we listen
    }
  }

  onPartial(text) {
    if (!text || this.isEcho(text)) return;
    this.send({ type: 'user.partial', text });
    if (
      this.bargeCandidate &&
      this.assistantActive() &&
      normalizeForMatch(text).length >= BACKCHANNEL_CHARS &&
      // Told to keep quiet, it is talked over only by someone who calls it.
      (!this.quiet || findWakePhrase(text, this.wakePatterns))
    ) {
      this.bargeCandidate = false;
      this.interrupt('barge-in');
    }
  }

  onFinal(text) {
    this.send({ type: 'user.partial', text: '' });
    if (this.bargeCandidate) {
      this.bargeCandidate = false;
      this.send({ type: 'duck', on: false });
    }
    if (!text) return;
    if (this.isEcho(text)) {
      this.log.debug('ignored a transcript that matched the assistant’s own speech');
      return;
    }
    if (this.assistantActive()) {
      if (this.settings.inputMode === 'handsfree' && !this.settings.bargeIn) return;
      if (normalizeForMatch(text).length < BACKCHANNEL_CHARS) return; // "ok", "mm-hmm"
    }
    if (this.wakeMode() && !this.isAwake()) {
      const wake = findWakePhrase(text, this.wakePatterns);
      if (!wake) {
        this.send({ type: 'user.ignored', text });
        return;
      }
      // The phrase on its own just wakes it (with a chime, so the user knows it
      // heard). With more after it, the whole sentence is the first request.
      this.quiet = false; // called again: a quiet the user had asked for is over
      this.stayAwake(wake.wakeOnly);
      if (wake.wakeOnly) return;
    }
    this.userSaid(text, 'voice');
  }

  // ─────────────────────────────── turns ───────────────────────────────

  userSaid(rawText, source) {
    const text = rawText.trim();
    if (!text) return;
    this.interrupt('new-input');
    const turn = new Turn(++this.turnSeq);
    turn.said = { text, source };
    this.turn = turn;
    this.send({ type: 'user.final', turnId: turn.id, text, source });
    this.publishState();
    this.stayAwake();
    this.runTurn(turn, text, source).catch((err) => {
      this.log.error('turn failed', err);
      this.error('server', `Something went wrong: ${err.message}`);
      this.finishTurn(turn);
    });
  }

  /** Adds the assistant's side of a turn to the saved transcript. */
  logReply(turn, text, interrupted = false) {
    if (!turn.inTranscript) return;
    if (!turn.entry && (text.trim() || turn.files.length)) {
      turn.entry = { role: 'assistant', text: text.trim(), at: Date.now() };
      this.transcript.push(turn.entry);
    }
    // The same list, so a file that is still being fetched shows up in it later.
    if (turn.entry && turn.files.length) turn.entry.files = turn.files;
    if (turn.entry && interrupted) turn.entry.interrupted = true;
  }

  // ─────────────────────────────── files ───────────────────────────────

  /** Claude made a file in this turn: fetch it, and offer it under the reply. */
  collectFile(turn, id) {
    if (!this.files || turn.files.some((file) => file.id === id)) return;
    const file = { id };
    turn.files.push(file);
    if (turn.entry) turn.entry.files = turn.files;
    this.queueFile(file, { turn, client: this.chat?.client });
  }

  /** Fetches one file at a time, in the order Claude made them. */
  queueFile(file, where) {
    // Its conversation is noted now: by the time its turn comes, a new one may have begun.
    const job = { conversation: this.conversation, ...where };
    this.fileQueue = this.fileQueue
      .then(() => this.fetchFile(file, job))
      .catch((err) => this.log.error('could not handle a file', err));
    return this.fileQueue;
  }

  /**
   * Gets a file Claude made onto this computer, then shows it. `file` is its
   * record in the transcript: it gains a name and a size once the file is here.
   * `client` is the one of the conversation that made it: a file can only be
   * fetched with the key it was made with. It is fetched even if that
   * conversation has ended meanwhile, so that it is kept, and can be deleted.
   */
  async fetchFile(file, { turn = null, entry = null, client = null, conversation = this.conversation } = {}) {
    let stored;
    try {
      const api = client ?? createClient(this.claudeKey);
      stored = await this.files.save(file.id, () =>
        fetchOutputFile(api, file.id, { signal: AbortSignal.timeout(FILE_FETCH_MS) }),
      );
    } catch (err) {
      this.log.warn(`could not fetch file ${file.id}: ${err.message}`);
      if (this.closed || this.conversation !== conversation) return; // its conversation is no longer on this screen
      const gone = isFileGone(err);
      if (gone) {
        file.gone = true; // asking again would not help, so the next start doesn't
        this.persist();
      }
      const again = !gone && this.memoryOn ? ' Reload the page to try again.' : '';
      this.send({
        type: 'notice',
        keep: true,
        message: `Couldn't get a file ${this.settings.assistantName} made. ${describeFileError(err)}${again}`,
      });
      return;
    }
    file.name = stored.name;
    file.size = stored.size;
    delete file.gone;
    if (this.closed || this.conversation !== conversation) return; // its reply is no longer on this screen
    const at = (entry ?? turn?.entry)?.at;
    this.send({
      type: 'assistant.file',
      ...(turn ? { turnId: turn.id } : {}),
      ...(at ? { at } : {}),
      file: shownFiles([file])[0],
    });
    this.persist();
  }

  /**
   * After a saved conversation is picked up: finds the files Claude made in it
   * that are not on this computer (the app was closed too soon, the download
   * failed, or an older version saved the conversation), and fetches them.
   */
  async recoverFiles(messages = this.chat?.messages) {
    if (!this.files || !this.chat) return;
    const conversation = this.conversation;
    const transcript = this.transcript;
    const client = this.chat.client;
    // Files in Claude's own history that no reply on screen lists yet. One reply
    // can be several messages in a row: a long tool call is paused and resumed.
    const listed = new Set(fileIdsIn(transcript));
    const written = []; // the content blocks of each reply
    let reply = null;
    for (const { role, content } of Array.isArray(messages) ? messages : []) {
      if (role !== 'assistant') {
        reply = null;
        continue;
      }
      if (!reply) written.push((reply = []));
      if (Array.isArray(content)) reply.push(...content);
    }
    for (const blocks of written) {
      const missing = outputFileIds(blocks).filter((id) => !listed.has(id));
      const entry = missing.length ? this.entryFor(blocks, blocks === written.at(-1)) : null;
      if (!entry) continue;
      entry.files = [...(entry.files ?? []), ...missing.map((id) => ({ id }))];
      missing.forEach((id) => listed.add(id));
    }
    for (const entry of transcript) {
      for (const file of entry.files ?? []) {
        if (file.gone) continue;
        if (this.closed || this.conversation !== conversation) return;
        const stored = await this.files.get(file.id).catch(() => null);
        if (stored && stored.name === file.name) continue; // here already, and shown with the history
        await this.queueFile(file, { entry, client, conversation });
      }
    }
  }

  /** The reply on screen that shows these blocks of Claude's, or null if that can't be told. */
  entryFor(content, latest) {
    const replies = this.transcript.filter((entry) => entry.role === 'assistant');
    const text = content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
      .slice(0, 60);
    const match = text ? replies.findLast((entry) => (entry.text ?? '').includes(text)) : null;
    // Without a match, only Claude's latest message is known to go with the latest reply.
    return match ?? (latest ? (replies.at(-1) ?? null) : null);
  }

  /**
   * Anthropic keeps its own copy of each file Claude made until it is deleted.
   * After "Forget everything" nothing refers to them any more. Best effort.
   */
  deleteRemoteFiles(ids) {
    if (!ids.length) return;
    let client;
    try {
      client = createClient(this.claudeKey);
    } catch {
      return; // no key at hand
    }
    for (const id of ids) {
      deleteOutputFile(client, id, { signal: AbortSignal.timeout(30_000) }).catch((err) =>
        this.log.debug(`could not delete ${id} at Anthropic: ${err.message}`),
      );
    }
  }

  async runTurn(turn, userText, source) {
    let chat;
    try {
      await this.ready; // saved memory is read before the first turn
      chat = await this.ensureChat();
    } catch (err) {
      this.error('claude', describeClaudeError(err, this.model));
      this.finishTurn(turn);
      return;
    }
    if (turn.aborted) return;
    this.checkBuild();
    this.transcript.push({ role: 'user', text: userText, source, at: Date.now() });
    turn.inTranscript = true;
    this.tellNews(chat);
    this.send({ type: 'assistant.start', turnId: turn.id });
    let result;
    try {
      result = await chat.reply({
        userText,
        signal: turn.abort.signal,
        onText: (delta) => {
          if (this.turn !== turn || !delta) return;
          // What Claude writes after a tool call does not run on from what it wrote before.
          const apart = turn.gap && turn.fullText && !/\s$/.test(turn.fullText) && !/^\s/.test(delta);
          const text = apart ? ` ${delta}` : delta;
          turn.gap = false;
          this.send({ type: 'assistant.delta', turnId: turn.id, text });
          this.feedText(turn, text);
        },
        onToolStart: (name, { app }) => {
          if (this.turn !== turn) return;
          this.breakText(turn);
          // Its own tools take a moment, and show once they have done something (runTool).
          if (!app) this.send({ type: 'assistant.tool', turnId: turn.id, name });
        },
        onToolCall: (call) => this.runTool(turn, chat, call),
        onModel: (change) => this.modelChanged(turn, change),
        onModelRejected: (change) => this.modelRejected(turn, change),
        onToolInput: (name, input) => {
          const query = typeof input?.query === 'string' ? input.query : '';
          if (this.turn === turn && query) this.send({ type: 'assistant.tool', turnId: turn.id, name, query });
        },
        onToolDone: (name) => {
          // A search keeps showing what was searched for; running code is simply over.
          if (this.turn === turn && name !== 'web_search') {
            this.send({ type: 'assistant.tool', turnId: turn.id, name, done: true });
          }
        },
        onFile: (id) => {
          if (!turn.aborted) this.collectFile(turn, id);
        },
        onRecap: () => {
          if (this.turn === turn) this.send({ type: 'assistant.recap', turnId: turn.id });
        },
      });
    } catch (err) {
      if (turn.aborted) return; // interrupt() already recorded the turn
      // Complete sentences still get spoken; a half-written one is dropped.
      turn.chunker = new SentenceChunker();
      const spoken = [...turn.segments.map((s) => s.text), ...turn.queue].join(' ');
      chat.abandonTurn(spoken);
      turn.committed = true; // the history now holds what will be spoken
      // Files it had made are on the user's screen, and settings it had changed
      // stay changed, though the history no longer says so.
      turn.orphans = turn.files.length;
      turn.orphanChanges = turn.changes;
      chat.noteFailure({ files: turn.orphans, changes: turn.orphanChanges });
      this.logReply(turn, spoken);
      this.persist();
      this.error('claude', describeClaudeError(err, chat.model));
      this.send({ type: 'assistant.end', turnId: turn.id, stopReason: 'error' });
      this.endText(turn);
      return;
    }
    if (turn.aborted) return;
    turn.committed = true;
    if (result.recapped) this.transcript.push({ role: 'recap', at: Date.now() });
    if (result.refused) {
      // Drop the unspoken part of the declined reply, then apologize.
      turn.chunker = new SentenceChunker();
      turn.queue.length = 0;
      const line = refusalLine(userText);
      const text = turn.fullText ? `\n${line}` : line;
      this.send({ type: 'assistant.delta', turnId: turn.id, text });
      this.feedText(turn, text);
    }
    this.logReply(turn, turn.fullText);
    this.persist();
    this.send({ type: 'assistant.end', turnId: turn.id, stopReason: result.stopReason });
    this.endText(turn);
  }

  feedText(turn, delta) {
    turn.fullText += delta;
    turn.queue.push(...turn.chunker.push(delta));
    this.pumpSpeech(turn);
  }

  endText(turn) {
    turn.queue.push(...turn.chunker.flush());
    turn.textEnded = true;
    this.pumpSpeech(turn);
  }

  /** Claude stopped writing to use a tool: what it wrote so far is spoken without waiting for more. */
  breakText(turn) {
    turn.queue.push(...turn.chunker.flush());
    turn.gap = true;
    this.pumpSpeech(turn);
  }

  // ─────────────────────── settings changed by asking ───────────────────────

  /**
   * Claude used one of the app's own tools (SETTINGS_TOOLS and JOB_TOOLS in
   * claude.js). Returns what Claude is told: { content, isError? }. The input
   * is Claude's own writing and is checked here.
   */
  async runTool(turn, chat, { id, name, input }) {
    switch (name) {
      case 'get_settings':
        return this.describeSettings(turn, chat);
      case 'set_voice':
        return this.changeVoice(turn, input.voice);
      case 'set_model':
        return this.changeModel(turn, chat, input.model, id);
      case 'start_new_conversation':
        return this.planNewConversation(turn);
      case 'stop_listening':
        return this.keepQuiet(turn);
      case 'start_job':
      case 'get_jobs':
      case 'answer_job':
      case 'stop_job':
        return this.jobs ? this.runJobTool(turn, name, input) : null;
      default:
        return null;
    }
  }

  // ─────────────────── the conversation itself, by asking ───────────────────

  /**
   * Claude was asked for a new conversation (start_new_conversation). This one
   * ends when the reply does, so that the user still hears it confirmed: see
   * finishTurn and interrupt.
   */
  planNewConversation(turn) {
    turn.fresh = true;
    if (this.turn === turn) {
      this.send({ type: 'assistant.tool', turnId: turn.id, name: 'start_new_conversation', note: 'New conversation' });
    }
    const kept =
      this.memoryOn && this.memory.ownedBy(this)
        ? ' Your notes about the user are kept, and what matters from this conversation is added to them.'
        : '';
    return {
      content: `Done. This conversation ends when your reply does: it is then cleared from the screen, and what the user says next begins a new one.${kept} Confirm in one short sentence, and say nothing more.`,
    };
  }

  /**
   * Claude was told to stop answering (stop_listening). From here on nothing
   * is taken from the microphone that does not begin with a wake phrase, in
   * every listening mode, also while a reply is spoken. It ends when the user
   * says a wake phrase (onFinal), presses Start again, or sets anew in
   * Settings how it listens. What they type is answered all along.
   */
  keepQuiet(turn) {
    if (this.settings.inputMode === 'ptt') {
      return {
        content:
          'Nothing was changed: the user talks to you by holding a key down, so you hear them only while they hold it. Tell them so in one short sentence.',
      };
    }
    if (!this.listening) {
      return {
        content:
          'Nothing was changed: the microphone is off, so you do not hear the user now. It stays off until they press Start. Tell them so in one short sentence.',
      };
    }
    this.quiet = true;
    turn.hush = true; // the browser is told when the reply ends, with a chime (finishTurn)
    if (this.turn === turn) {
      this.send({ type: 'assistant.tool', turnId: turn.id, name: 'stop_listening', note: 'Stopped listening' });
    }
    return {
      content: `Done. From now on you hear nothing the user says until they call you with a wake phrase: ${phraseList(this.settings.wakePhrases)}. What they type is still answered. Confirm in one short sentence, and say nothing more. Do not say a wake phrase yourself: the microphone would hear it from you.`,
    };
  }

  // ─────────────────────────── skills and jobs ───────────────────────────

  /** Claude used one of the tools for jobs. What the job manager turns down, Claude is told as it is. */
  async runJobTool(turn, name, input) {
    const did = (what, job, chip) => {
      // Kept even if this reply is dropped: the job goes on regardless.
      turn.changes.jobs = [...(turn.changes.jobs ?? []), `${what} ${jobName(job)}`];
      if (this.turn === turn) this.send({ type: 'assistant.tool', turnId: turn.id, name, note: `${chip}: ${job.title}` });
    };
    try {
      if (name === 'get_jobs') return { content: this.describeJobs() };
      if (name === 'start_job') {
        const skills = readSkills();
        const skill = findSkill(skills, input.skill);
        if (!skill) {
          const wanted = typeof input.skill === 'string' ? `"${input.skill.trim().slice(0, 60)}"` : 'that';
          return { isError: true, content: `There is no skill called ${wanted}.\n${this.describeSkills(skills)}` };
        }
        if (typeof input.request !== 'string' || !input.request.trim()) {
          return { isError: true, content: 'Say what to make, in "request".' };
        }
        const job = this.jobs.start(skill, { request: input.request, language: input.language });
        did('started the job', job, 'Job started');
        return {
          content: `Started: the job ${jobName(job)}. It works in the background now, and that can take a long time. A voice system note tells you when it has finished or needs the user's answer. The user can follow it on the screen.`,
        };
      }
      if (name === 'answer_job') {
        const job = this.jobs.answer(input.job, typeof input.message === 'string' ? input.message : '');
        did("passed the user's answer on to the job", job, 'Job continued');
        return {
          content: `Passed on. The job ${jobName(job)} is working again. A voice system note tells you when it has finished or needs another answer.`,
        };
      }
      // stop_job. What is wrong with the call shows at once; the stopping itself takes a moment.
      const stopping = this.jobs.stop(input.job);
      const working = this.jobs.list().find((job) => job.status === 'working');
      if (working) did('stopped the job', working, 'Job stopped');
      const job = await stopping;
      return { content: `Stopped: the job ${jobName(job)}. It can be continued later with answer_job, if the user asks.` };
    } catch (err) {
      if (err instanceof JobError) return { isError: true, content: err.message };
      throw err;
    }
  }

  describeSkills(skills) {
    const lines = skillLines(skills);
    return lines.length ? ['The skills:', ...lines.map((line) => `- ${line}`)].join('\n') : 'There are no skills.';
  }

  /** The skills and the jobs, as Claude is told them when it asks. */
  describeJobs() {
    const jobs = this.jobs.list();
    const shown = jobs.slice(0, JOBS_TOLD);
    return [
      this.describeSkills(readSkills()),
      jobs.length ? `The jobs, newest first${jobs.length > shown.length ? ` (the latest ${shown.length} of ${jobs.length})` : ''}:` : 'No job has been started yet.',
      ...shown.map((job) => `- ${jobLine(job)}`),
    ].join('\n');
  }

  /** News of jobs that Claude has not been told goes in front of what the user says next. */
  tellNews(chat) {
    if (!this.jobs) return;
    // What was still waiting to be read out here is told by Claude instead, in its reply.
    for (const job of this.announcements.splice(0)) this.jobs.unspoken(job.id);
    const canAct = chat.hasTool('answer_job');
    for (const { job, spoken } of this.jobs.takeNews()) chat.addNote(newsNote(job, spoken, canAct));
  }

  /**
   * A job has finished, failed, or waits for an answer. One tab reads that
   * out: one the user is using, since only such a tab may play sound.
   */
  announce(job) {
    if (this.closed || this.detached || !this.engaged || this.ws.readyState !== WebSocket.OPEN) return;
    if (!newsLine(job).trim() || !this.jobs.claimSpeech(job.id)) return; // nothing to say, or another tab says it
    this.announcements.push(job);
    this.speakNews();
  }

  /** Reads out the next piece of news, once nothing else is being said. */
  speakNews() {
    if (this.turn || this.closed || !this.announcements.length) return;
    const job = this.announcements.shift();
    const text = newsLine(job).trim();
    // A turn of the app's own: it is spoken and shown like a reply, but Claude
    // did not write it, and learns of it from the note in tellNews.
    const turn = new Turn(++this.turnSeq);
    turn.news = job.id;
    turn.committed = true;
    this.turn = turn;
    this.send({ type: 'assistant.start', turnId: turn.id, news: true });
    this.publishState();
    this.publishWake(); // it listens for an answer while it speaks, and for a while after
    this.send({ type: 'assistant.delta', turnId: turn.id, text });
    this.feedText(turn, text);
    this.send({ type: 'assistant.end', turnId: turn.id, stopReason: 'end_turn' });
    this.endText(turn);
  }

  /**
   * The voices this KiriTTS key can use, and whether KiriTTS itself listed them
   * (`live`). If it can't be asked right now, only the built-in ones are known:
   * the account may have more, and Claude is told so instead of "no such voice".
   */
  async knownVoices(signal) {
    const key = this.kiriKey;
    const cached = this.voices;
    if (cached && cached.key === key && Date.now() - cached.at < VOICES_TTL_MS) return { list: cached.list, live: true };
    this.voices = null;
    const builtIn = { list: FALLBACK_VOICES, live: false };
    if (!key) return builtIn;
    try {
      const list = await listVoices({
        apiKey: key,
        baseUrl: config.kiri.baseUrl,
        signal: AbortSignal.any([signal, AbortSignal.timeout(VOICES_WAIT_MS)]),
      });
      if (!list.length) return builtIn;
      this.voices = { key, at: Date.now(), list };
      return { list, live: true };
    } catch (err) {
      if (signal.aborted) throw err;
      this.log.warn(`could not list the voices: ${err.message}`);
      return builtIn;
    }
  }

  async describeSettings(turn, chat) {
    const { list: voices, live } = await this.knownVoices(turn.abort.signal);
    const voice = voices.find((v) => v.value === this.settings.voice);
    return {
      content: [
        `Voice now: ${voice ? voiceName(voice) : this.settings.voice}.`,
        voicesLine(voices),
        ...(live ? [] : [VOICES_NOT_LISTED]),
        `Model now: ${modelLabel(chat.model)}.`,
        modelsLine(),
      ].join('\n'),
    };
  }

  async changeVoice(turn, wanted) {
    if (typeof wanted !== 'string' || !wanted.trim()) {
      return { isError: true, content: 'Give the name of the voice to switch to, for example {"voice": "Bora"}.' };
    }
    const { list: voices, live } = await this.knownVoices(turn.abort.signal);
    const voice = voices.find((v) => sameName(v.value, wanted)) ?? voices.find((v) => sameName(v.name, wanted));
    if (!voice) {
      const name = wanted.trim().slice(0, 80);
      return {
        isError: true,
        content: live
          ? `There is no voice called "${name}". ${voicesLine(voices)} If one of these is clearly the voice the user meant, switch to it; otherwise tell them which voices there are.`
          : `"${name}" is not one of the built-in voices. ${VOICES_NOT_LISTED} ${voicesLine(voices)} If one of these is clearly the voice the user meant, switch to it; otherwise tell them that you could not check their voices just now, and that they can ask again in a moment.`,
      };
    }
    if (voice.value === this.settings.voice) return { content: `Your voice is already ${voiceName(voice)}.` };
    this.pushSettings({ voice: voice.value });
    turn.changes.voice = voice.name;
    if (this.turn === turn) {
      this.send({ type: 'assistant.tool', turnId: turn.id, name: 'set_voice', note: `Voice: ${voice.name}` });
    }
    return { content: `Your voice is now ${voiceName(voice)}. Everything you say from here on is spoken in it.` };
  }

  changeModel(turn, chat, wanted, callId) {
    // By the word the user says ("sonnet"), or by the model's full name or id.
    const choice =
      typeof wanted === 'string' &&
      MODEL_CHOICES.find((c) => [c.key, c.label, c.id].some((name) => sameName(name, wanted)));
    if (!choice) {
      return { isError: true, content: `There is no model called "${String(wanted).slice(0, 80)}". ${modelsLine()}` };
    }
    if (choice.id === chat.model) return { content: `You are already running on ${choice.label}.` };
    if (!canSwitchModels(chat.provenModel, choice.id)) {
      return {
        isError: true,
        content: `This conversation runs on ${modelLabel(chat.provenModel)} and can't move to another model. A new conversation can use ${choice.label}: the user starts one with the + button, after choosing the model in Settings.`,
      };
    }
    // On trial until the new model answers; modelChanged then tells the browser.
    chat.switchModel(choice.id, { call: callId });
    return { content: `Switched to ${choice.label}. What you say next is already written by it.` };
  }

  /** A change of model has worked: the new model is answering. */
  modelChanged(turn, { model, byTool }) {
    this.log.debug(`the conversation is now on ${model}`);
    if (!byTool) return; // chosen in Settings, which shows it already
    turn.changes.model = modelLabel(model);
    this.pushSettings({ model });
    if (this.turn === turn) {
      this.send({ type: 'assistant.tool', turnId: turn.id, name: 'set_model', note: `Model: ${modelLabel(model)}` });
    }
  }

  /** A change of model was undone: the new model turned the conversation down. */
  modelRejected(turn, { model, back, reason, byTool }) {
    this.log.warn(`could not switch to ${model}: ${reason}`);
    if (byTool) return; // Claude asked for it, is told why it failed, and tells the user
    // Chosen in Settings: the choice goes back to the model that works, and the
    // user is told why, above the reply that the old model then gives.
    this.pushSettings({ model: back });
    this.send({
      type: 'notice',
      keep: true,
      turnId: turn.id,
      message: `Couldn't switch to ${modelLabel(model)}. ${reason} Still using ${modelLabel(back)}.`,
    });
  }

  /** Speaks queued sentences one request at a time, merging whatever piled up meanwhile. */
  async pumpSpeech(turn) {
    if (turn.ttsBusy || turn.aborted || this.turn !== turn) return;
    if (!this.kiriKey && !turn.ttsBroken) {
      turn.ttsBroken = true;
      this.send({ type: 'notice', message: 'No KiriTTS key yet, so replies are text only. Add it in Settings.' });
    }
    let text = '';
    while (turn.queue.length && !text) {
      text = toSpeakable(turn.queue.shift());
      while (text && turn.queue.length && text.length + turn.queue[0].length < TTS_BATCH_CHARS) {
        const next = toSpeakable(turn.queue.shift());
        if (next) text += ` ${next}`;
      }
    }
    if (!text || turn.ttsBroken) {
      if (turn.ttsBroken) turn.queue.length = 0;
      if (turn.textEnded && turn.queue.length === 0) this.onSpeechComplete(turn);
      return;
    }

    const index = turn.segments.length;
    turn.segments.push({ index, text });
    turn.ttsBusy = true;
    try {
      const audio = streamSpeech({
        apiKey: this.kiriKey,
        baseUrl: config.kiri.baseUrl,
        text,
        voice: this.settings.voice,
        speed: this.settings.speed,
        instructions: this.settings.style,
        signal: turn.abort.signal,
      });
      for await (const { sampleRate, pcm } of audio) {
        if (turn.aborted || this.turn !== turn) break;
        this.sendAudio(turn, index, sampleRate, pcm);
      }
    } catch (err) {
      if (!turn.aborted) {
        if (err instanceof KiriError && err.fatal) turn.ttsBroken = true;
        this.error('kiri', err instanceof KiriError ? err.message : `Speech failed: ${err.message}`, {
          fatal: err instanceof KiriError && err.fatal,
        });
      }
    } finally {
      turn.ttsBusy = false;
    }
    this.pumpSpeech(turn);
  }

  sendAudio(turn, index, sampleRate, pcm) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const header = Buffer.alloc(AUDIO_HEADER_BYTES);
    header.writeUInt32LE(turn.id, 0);
    header.writeUInt32LE(index, 4);
    header.writeUInt32LE(sampleRate, 8);
    this.ws.send(Buffer.concat([header, pcm]), { binary: true });

    // Model the browser's playback clock, for the watchdog below.
    const now = Date.now();
    const seconds = pcm.length / 2 / sampleRate;
    turn.playbackEndEstimate = Math.max(turn.playbackEndEstimate, now + 150) + seconds * 1000;
    if (!turn.audioStarted) {
      turn.audioStarted = true;
      this.publishState();
    }
  }

  onSpeechComplete(turn) {
    if (turn.audioEndSent || this.turn !== turn) return;
    turn.audioEndSent = true;
    if (!turn.audioStarted) {
      this.finishTurn(turn);
      return;
    }
    this.send({ type: 'audio.end', turnId: turn.id });
    // Normally the browser reports when playback finishes; this is the fallback.
    const wait = Math.max(0, turn.playbackEndEstimate - Date.now()) + PLAYBACK_SLACK_MS;
    turn.watchdog = setTimeout(() => this.finishTurn(turn), wait);
  }

  onPlayback(msg) {
    const turn = this.turn;
    if (!turn || msg.turnId !== turn.id) return;
    if (msg.event === 'segment' && Number.isInteger(msg.segment)) {
      turn.heardSegment = Math.max(turn.heardSegment, msg.segment);
    } else if (msg.event === 'done' && turn.audioEndSent) {
      turn.heardSegment = turn.segments.length - 1;
      this.finishTurn(turn);
    }
  }

  finishTurn(turn) {
    if (this.turn !== turn) return;
    clearTimeout(turn.watchdog);
    this.turn = null;
    this.lastSpoken = { text: turn.segments.map((s) => s.text).join(' '), until: Date.now() + ECHO_TAIL_MS };
    this.bargeCandidate = false;
    // In half-duplex mode the mic was muted while the assistant spoke; start the next turn clean.
    if (this.settings.inputMode === 'handsfree' && !this.settings.bargeIn) this.stt?.clear();
    this.send({ type: 'turn.end', turnId: turn.id });
    this.publishState();
    // Follow-ups need no wake phrase for a while. Told in this reply to keep
    // quiet, it sleeps instead, and says so with a chime.
    this.stayAwake(turn.hush && this.quiet);
    if (turn.fresh) this.startAfresh();
    this.speakNews(); // news of a job that came in meanwhile
  }

  /** Stops the current reply. Returns true if there was one. */
  interrupt(reason) {
    const turn = this.turn;
    if (!turn) return false;
    turn.abort.abort();
    clearTimeout(turn.watchdog);
    this.turn = null;

    const heard = turn.heardText();
    if (turn.news) {
      // The app was reading out news of a job. Claude is told that it was cut short.
      if (normalizeForMatch(turn.fullText).length > normalizeForMatch(heard).length + 3) this.jobs?.unspoken(turn.news, true);
    } else if (this.chat) {
      const dropped = !turn.committed; // its reply is not in the history: only what was heard will be
      if (dropped) this.chat.abandonTurn(heard);
      // Mention the interruption if the reply was cut short: still being
      // written, or written but not all heard. Nothing written = nothing to say.
      const unheard = normalizeForMatch(turn.fullText).length > normalizeForMatch(heard).length + 3;
      const cutShort = !turn.committed || unheard;
      // A file made by a reply that is now dropped is still on the user's screen,
      // and a setting it changed stays changed.
      const orphans = dropped ? turn.files.length : turn.orphans;
      const changes = dropped ? turn.changes : turn.orphanChanges;
      const untold = dropped && (orphans > 0 || Boolean(changes.voice || changes.model || changes.jobs?.length));
      if ((turn.fullText.trim() && cutShort) || untold) {
        this.chat.noteInterruption(heard, { files: orphans, changes });
      }
      this.logReply(turn, heard, cutShort);
      this.persist();
    }
    this.lastSpoken = { text: turn.echoReference(), until: Date.now() + ECHO_TAIL_MS };
    this.bargeCandidate = false;
    this.log.debug(`interrupted turn ${turn.id} (${reason})`);
    this.send({ type: 'interrupted', turnId: turn.id, reason });
    this.publishState();
    this.stayAwake();
    // The new conversation that this reply was asked for begins all the same.
    // (Unless a reset stopped the reply: then that is being done already.)
    if (turn.fresh && reason !== 'reset') this.startAfresh();
    return true;
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    // A reply cut off by closing the page is saved like any other interrupted reply.
    this.interrupt('closed');
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.sleepTimer);
    this.jobs?.off('job', this.onJob);
    this.jobs?.off('news', this.onNews);
    this.jobs?.off('services', this.onServices);
    // News that was waiting to be read out here is left for Claude to tell.
    for (const job of this.announcements.splice(0)) this.jobs?.unspoken(job.id);
    this.memory?.release(this);
    this.listening = false;
    this.closeStt();
  }
}

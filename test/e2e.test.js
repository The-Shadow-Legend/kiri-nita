// End-to-end: runs the real server against local mock KiriTTS and Claude
// APIs, and drives it the way the browser does. No real API calls are made.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { keyFingerprint } from '../server/memory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(10);
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function wavHeader(sampleRate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(0xffffffff, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(0xffffffff, 40);
  return h;
}

// ─────────────────────────── mock KiriTTS ───────────────────────────

const USUAL_VOICES = [
  { name: 'Maly', gender: 'female', category: 'Standard' },
  { name: 'My Voice', gender: 'male', category: 'Cloned', owned_by: 'user' },
];

async function startMockKiri() {
  const state = {
    tts: [],
    sttMessages: [],
    stt: null,
    sttConnections: 0,
    ttsChunkDelay: 20,
    voices: USUAL_VOICES, // what "GET /v1/voices" lists
    voiceRequests: 0,
    voicesDown: false, // true: the list of voices cannot be had (the service answers 503)
  };
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer kiri-test') {
      sendJson(res, 401, { detail: 'Invalid credentials' });
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/voices') {
      state.voiceRequests++;
      if (state.voicesDown) sendJson(res, 503, { detail: 'Service unavailable' });
      else sendJson(res, 200, { data: state.voices });
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/audio/speech') {
      const body = JSON.parse(await readBody(req));
      state.tts.push(body);
      if (body.stream_format !== 'audio') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3-fake-mp3'));
        return;
      }
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.write(wavHeader(48000));
      for (let i = 0; i < 5 && !closed; i++) {
        res.write(Buffer.alloc(4800)); // 50 ms of 48 kHz audio
        await sleep(state.ttsChunkDelay);
      }
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    const known = token === 'kiri-test' || token === 'kiri-busy';
    if (url.pathname !== '/v1/realtime' || url.searchParams.get('intent') !== 'transcription' || !known) {
      // Like the real API: a wrong key is refused at the handshake with a bare 403.
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (token === 'kiri-busy') ws.close(4429, 'Too many concurrent connections');
      else wss.emit('connection', ws, req);
    });
  });
  wss.on('connection', (ws) => {
    state.stt = ws;
    state.sttConnections++;
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'input_audio_buffer.append') {
        state.sttMessages.push({ type: msg.type, bytes: Buffer.from(msg.audio, 'base64').length });
      } else {
        state.sttMessages.push(msg);
      }
      if (msg.type === 'transcription_session.update') {
        ws.send(JSON.stringify({ type: 'transcription_session.updated', session: msg.session }));
      }
    });
  });

  const port = await listen(server);
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    /** Sends a realtime transcription event to the app, as KiriTTS would. */
    stt(event) {
      state.stt.send(JSON.stringify(event));
    },
    say(text) {
      this.stt({ type: 'input_audio_buffer.speech_started' });
      this.stt({ type: 'conversation.item.input_audio_transcription.delta', delta: text.slice(0, 8) });
      this.stt({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
    },
    close() {
      for (const client of wss.clients) client.terminate();
      server.close();
    },
  };
}

// ─────────────────────────── mock Claude ───────────────────────────

async function startMockClaude() {
  const state = {
    requests: [],
    scripts: [],
    aborted: 0,
    notes: [],
    noteRequests: [],
    files: new Map(), // file id -> { name, type, bytes }: what the code sandbox "made"
    fileRequests: [], // "GET /v1/files/…" and so on, in order
    fileTrouble: new Map(), // file id -> HTTP status the Files API answers with, for now
    fileDelay: 0, // ms the Files API takes to answer
    expiredContainers: new Set(), // a request that names one of these is turned down
    rejected: 0,
    modelTrouble: new Map(), // model id -> { status, type, message }: what its requests are answered with
    turnedDown: [], // the requests answered that way
  };
  const refuse = (res, { status, type, message }) => {
    // "x-should-retry: false" keeps the SDK from waiting and asking again.
    res.writeHead(status, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
    res.end(JSON.stringify({ type: 'error', error: { type, message } }));
  };
  const notFound = (res, message) =>
    sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message } });
  const server = http.createServer(async (req, res) => {
    const fileRoute = /^\/v1\/files\/([^/?]+)(\/content)?(?:\?|$)/.exec(req.url);
    if (fileRoute) {
      const [, id, content] = fileRoute;
      state.fileRequests.push(`${req.method} ${id}${content ?? ''}`);
      if (state.fileDelay) await sleep(state.fileDelay);
      // The SDK sends the key as a bearer token on the current API version.
      if (req.headers.authorization !== 'Bearer sk-ant-test' && req.headers['x-api-key'] !== 'sk-ant-test') {
        sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        return;
      }
      const made = state.files.get(id);
      if (state.fileTrouble.has(id)) {
        // "x-should-retry: false" keeps the SDK from waiting and asking again.
        res.writeHead(state.fileTrouble.get(id), { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } }));
      } else if (!made) {
        notFound(res, `File ${id} not found.`);
      } else if (req.method === 'DELETE') {
        state.files.delete(id);
        sendJson(res, 200, { id, type: 'file_deleted' });
      } else if (content) {
        res.writeHead(200, { 'Content-Type': made.type, 'Content-Length': made.bytes.length });
        res.end(made.bytes);
      } else {
        sendJson(res, 200, {
          id,
          type: 'file',
          filename: made.name,
          mime_type: made.type,
          size_bytes: made.size ?? made.bytes.length,
          created_at: '2026-12-17T04:31:55Z',
          downloadable: true,
          expires_at: null,
        });
      }
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/models/')) {
      const id = decodeURIComponent(req.url.split('/').pop().split('?')[0]);
      if (state.modelTrouble.has(id)) {
        refuse(res, state.modelTrouble.get(id));
        return;
      }
      sendJson(res, 200, {
        type: 'model',
        id,
        display_name: 'Mock',
        created_at: '2026-01-01T00:00:00Z',
      });
      return;
    }
    if (req.method === 'POST' && req.url.startsWith('/v1/messages')) {
      const body = JSON.parse(await readBody(req));
      if (!body.stream) {
        // The notes writer makes one plain request (see server/notes.js).
        state.noteRequests.push({ headers: req.headers, body });
        const reply = state.notes.shift() ?? { text: '<notes>\n- Nothing yet.\n</notes>' };
        await sleep(reply.delay ?? 0);
        sendJson(res, 200, {
          id: `msg_notes_${state.noteRequests.length}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{ type: 'text', text: reply.text }],
          stop_reason: reply.stopReason ?? 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 30 },
        });
        return;
      }
      if (body.container && state.expiredContainers.has(body.container)) {
        state.rejected++;
        sendJson(res, 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: `container ${body.container} has expired` },
        });
        return;
      }
      if (state.modelTrouble.has(body.model)) {
        state.turnedDown.push({ headers: req.headers, body });
        refuse(res, state.modelTrouble.get(body.model));
        return;
      }
      state.requests.push({ headers: req.headers, body });
      const script = state.scripts.shift() ?? { text: ['Okay.'] };
      let closed = false;
      res.on('close', () => {
        if (!res.writableEnded) state.aborted++;
        closed = true;
      });
      // The model takes its time before it begins to answer.
      await sleep(script.headDelay ?? 0);
      if (closed) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const sse = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      sse('message_start', {
        message: {
          id: `msg_${state.requests.length}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1, ...script.usage },
        },
      });
      let index = 0;
      if (script.recap !== undefined) {
        // The API recapped the conversation: one block, delivered whole.
        sse('content_block_start', {
          index,
          content_block: { type: 'compaction', content: null, encrypted_content: null },
        });
        sse('content_block_delta', {
          index,
          delta: { type: 'compaction_delta', content: script.recap, encrypted_content: 'opaque-1' },
        });
        sse('content_block_stop', { index });
        index++;
      }
      if (script.search) {
        sse('content_block_start', {
          index,
          content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} },
        });
        sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '{"query": ' } });
        sse('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: `${JSON.stringify(script.search)}}` },
        });
        sse('content_block_stop', { index });
        index++;
        sse('content_block_start', {
          index,
          content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
        });
        sse('content_block_stop', { index });
        index++;
      }
      if (script.code) {
        if (script.code.say) {
          sse('content_block_start', { index, content_block: { type: 'text', text: '' } });
          sse('content_block_delta', { index, delta: { type: 'text_delta', text: script.code.say } });
          sse('content_block_stop', { index });
          index++;
        }
        // The same blocks the real API sent when it made a Word file (December 2026).
        sse('content_block_start', {
          index,
          content_block: {
            type: 'server_tool_use',
            id: 'srvtoolu_code',
            name: 'code_execution',
            caller: { type: 'direct' },
            input: {},
          },
        });
        sse('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify({ code: 'import docx  # …' }) },
        });
        sse('content_block_stop', { index });
        index++;
        await sleep(script.code.delay ?? 0);
        if (closed) return;
        sse('content_block_start', {
          index,
          content_block: {
            type: 'code_execution_tool_result',
            tool_use_id: 'srvtoolu_code',
            content: {
              type: 'code_execution_result',
              stdout: '',
              stderr: '',
              return_code: 0,
              content: script.code.files.map((id) => ({ type: 'code_execution_output', file_id: id })),
              abort_reason: null,
            },
          },
        });
        sse('content_block_stop', { index });
        index++;
      }
      await sleep(script.initialDelay ?? 0);
      // `calls`: Claude asks the app to do something, after any text.
      const calls = script.calls ?? [];
      if (script.text?.length || !calls.length) {
        sse('content_block_start', { index, content_block: { type: 'text', text: '' } });
        for (const piece of script.text ?? []) {
          if (closed) return;
          sse('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
          await sleep(script.delay ?? 5);
        }
        if (closed) return;
        if (script.error) {
          sse('error', { error: { type: script.error, message: 'Overloaded' } });
          res.end();
          return;
        }
        sse('content_block_stop', { index });
        index++;
      }
      for (const call of calls) {
        sse('content_block_start', {
          index,
          content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
        });
        const json = JSON.stringify(call.input ?? {});
        const half = Math.ceil(json.length / 2);
        sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(0, half) } });
        sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(half) } });
        sse('content_block_stop', { index });
        index++;
      }
      sse('message_delta', {
        delta: {
          stop_reason: script.stopReason ?? (calls.length ? 'tool_use' : 'end_turn'),
          stop_sequence: null,
          ...(script.container ? { container: { id: script.container, expires_at: '2026-12-17T05:31:55Z' } } : {}),
        },
        usage: { output_tokens: 20 },
      });
      sse('message_stop');
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listen(server);
  return { state, url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

// ─────────────────────────── app + browser stand-in ───────────────────────────

class TestClient {
  constructor(url, headers = {}) {
    this.ws = new WebSocket(url, { headers });
    this.queue = [];
    this.pos = 0;
    this.waiter = null;
    this.ws.on('message', (data, isBinary) => {
      let event;
      if (isBinary) {
        const b = Buffer.from(data);
        event = {
          type: '#audio',
          turnId: b.readUInt32LE(0),
          segment: b.readUInt32LE(4),
          sampleRate: b.readUInt32LE(8),
          bytes: b.length - 12,
        };
      } else {
        event = JSON.parse(data.toString());
      }
      this.queue.push(event);
      this.waiter?.();
    });
  }

  async open() {
    await once(this.ws, 'open');
  }

  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }

  audio(bytes = 3200) {
    this.ws.send(Buffer.alloc(bytes), { binary: true });
  }

  /** Waits for the next event matching `match`, consuming events in order. */
  next(match, timeout = 6000) {
    const pred = typeof match === 'string' ? (e) => e.type === match : match;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        const recent = this.queue.slice(-10).map((e) => e.type);
        reject(new Error(`timed out waiting for ${typeof match === 'string' ? match : 'event'}; recent: ${recent}`));
      }, timeout);
      const scan = () => {
        while (this.pos < this.queue.length) {
          const event = this.queue[this.pos++];
          if (pred(event)) {
            clearTimeout(timer);
            this.waiter = null;
            resolve(event);
            return;
          }
        }
      };
      this.waiter = scan;
      scan();
    });
  }

  since(mark, type) {
    return this.queue.slice(mark).filter((e) => e.type === type);
  }

  close() {
    this.ws.close();
  }
}

let kiri;
let claude;
let appProcess;
let port;
let appBuild = ''; // the version of its code that the app under test says it runs: a page names it when it connects
let dataDir; // where the app under test keeps its memory
let jobsDir; // its skills, the folder its jobs work in, and what the stand-in for Claude Code is told to do
const skillsDir = () => path.join(jobsDir, 'skills');
const workDir = () => path.join(jobsDir, 'work');
const planFile = () => path.join(jobsDir, 'plan.json');

async function startApp() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ANTHROPIC_|KIRITTS_|CLAUDE_|ASSISTANT_)/.test(key)),
  );
  Object.assign(env, {
    ASSISTANT_HOST: '127.0.0.1',
    ASSISTANT_PORT: '0',
    KIRITTS_API_KEY: 'kiri-test',
    KIRITTS_BASE_URL: `${kiri.url}/v1`,
    KIRITTS_REALTIME_URL: `${kiri.wsUrl}/v1/realtime`,
    KIRITTS_VOICE: 'Maly',
    KIRITTS_LANGUAGE: 'km-KH,en-US',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    ANTHROPIC_BASE_URL: claude.url,
    ASSISTANT_MODEL: 'claude-opus-5-5',
    ASSISTANT_EFFORT: 'low',
    ASSISTANT_NAME: 'Jarvis',
    ASSISTANT_DATA_DIR: dataDir,
    ASSISTANT_WAKE_WINDOW_MS: '1500',
    ASSISTANT_RECAP_AT: '900000',
    ASSISTANT_CACHE_TTL: '1h',
    KIRITTS_VAD_SILENCE_MS: '700',
    ASSISTANT_ALLOWED_ORIGINS: '',
    ASSISTANT_DEBUG: '',
    // Skills start jobs with a stand-in for Claude Code. The folder has no
    // skills in it unless a test writes one (see addSkill).
    ASSISTANT_SKILLS_DIR: skillsDir(),
    ASSISTANT_CLAUDE_CODE: path.join(ROOT, 'test-support', 'fake-claude.mjs'),
    FAKE_CLAUDE_PLAN: planFile(),
  });
  appProcess = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  appProcess.stderr.on('data', (chunk) => {
    output += chunk;
    if (process.env.S2S_TEST_SHOW_APP) process.stderr.write(chunk); // for looking into a failing test
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 15_000);
    appProcess.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /Open http:\/\/localhost:(\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    appProcess.on('exit', (code) => reject(new Error(`server exited (${code}):\n${output}`)));
  });
}

function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.setHeader('Content-Type', 'application/json');
      req.end(JSON.stringify(body));
    } else {
      req.end();
    }
  });
}

/** Connects like a browser tab. Wake phrases and memory are off unless a test turns them on. */
async function connectClient(settings = {}) {
  const client = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await client.open();
  client.send({
    type: 'configure',
    build: appBuild,
    settings: { timeZone: 'Asia/Phnom_Penh', activation: 'always', memory: false, ...settings },
    keys: {},
  });
  const configured = await client.next('configured');
  assert.equal(configured.hasKiriKey, true);
  assert.equal(configured.hasClaudeKey, true);
  return client;
}

/** Acts like the browser's player: reports each segment and the end of playback. */
async function playThrough(client, turnId) {
  let segment = -1;
  for (;;) {
    const event = await client.next((e) => (e.type === '#audio' && e.turnId === turnId) || (e.type === 'audio.end' && e.turnId === turnId));
    if (event.type === 'audio.end') break;
    if (event.segment > segment) {
      segment = event.segment;
      client.send({ type: 'playback', event: 'segment', turnId, segment });
    }
  }
  client.send({ type: 'playback', event: 'done', turnId });
  await client.next((e) => e.type === 'turn.end' && e.turnId === turnId);
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 's2s-test-'));
  jobsDir = await mkdtemp(path.join(os.tmpdir(), 's2s-test-jobs-'));
  mkdirSync(skillsDir());
  mkdirSync(workDir());
  kiri = await startMockKiri();
  claude = await startMockClaude();
  port = await startApp();
  appBuild = (await request('/api/config')).json.server.build;
});

beforeEach(() => {
  claude.state.scripts.length = 0; // a test's unused replies must not leak into the next
  claude.state.notes.length = 0;
  claude.state.files.clear();
  claude.state.fileRequests.length = 0;
  claude.state.fileTrouble.clear();
  claude.state.fileDelay = 0;
  claude.state.expiredContainers.clear();
  claude.state.modelTrouble.clear();
  claude.state.turnedDown.length = 0;
  kiri.state.voices = USUAL_VOICES;
  kiri.state.voicesDown = false;
  for (const name of readdirSync(skillsDir())) rmSync(path.join(skillsDir(), name)); // no skills, unless the test adds one
});

after(async () => {
  appProcess?.kill();
  kiri?.close();
  claude?.close();
  if (appProcess && appProcess.exitCode === null) await once(appProcess, 'exit');
  if (dataDir) await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (jobsDir) await rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ─────────────────────────────── tests ───────────────────────────────

test('serves the app with security headers and blocks other websites', async () => {
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.match(page.raw.toString(), /<script type="module" src="\/app.js">/);

  const config = await request('/api/config');
  assert.equal(config.json.server.hasKiriKey, true);
  assert.equal(config.json.defaults.voice, 'Maly');
  assert.ok(!JSON.stringify(config.json).includes('kiri-test'), 'keys never leave the server');

  const foreign = await request('/api/voices', { method: 'POST', headers: { Origin: 'http://evil.example' }, body: {} });
  assert.equal(foreign.status, 403);
  const rebinding = await request('/', { headers: { Host: `evil.example:${port}` } });
  assert.equal(rebinding.status, 403);
  const traversal = await request('/..%2fpackage.json');
  assert.ok([403, 404].includes(traversal.status));

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: 'http://evil.example' } });
  const [, res] = await once(ws, 'unexpected-response');
  assert.equal(res.statusCode, 403);
});

test('lists voices, checks keys and previews a voice through the server', async () => {
  const voices = await request('/api/voices', { method: 'POST', body: {} });
  assert.equal(voices.json.live, true);
  assert.deepEqual(
    voices.json.voices.map((v) => [v.value, v.cloned]),
    [
      ['Maly', false],
      ['My Voice', true],
    ],
  );

  const wrongKey = await request('/api/voices', { method: 'POST', body: { kiriKey: 'wrong' } });
  assert.equal(wrongKey.json.live, false);
  assert.match(wrongKey.json.error, /rejected the API key/);

  const check = await request('/api/check', { method: 'POST', body: {} });
  assert.equal(check.json.kiri.ok, true);
  assert.equal(check.json.claude.ok, true);

  const preview = await request('/api/preview', { method: 'POST', body: { voice: 'Maly', text: 'Hello' } });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers['content-type'], 'audio/mpeg');
  const ttsBody = kiri.state.tts.at(-1);
  assert.equal(ttsBody.response_format, 'mp3');
  assert.equal(ttsBody.input, 'Hello');
});

test('a spoken turn flows through speech recognition, Claude and speech', async () => {
  const client = await connectClient();
  client.send({ type: 'listen', on: true });
  assert.deepEqual(await client.next('listening'), { type: 'listening', on: true });

  const update = kiri.state.sttMessages.findLast((m) => m.type === 'transcription_session.update');
  assert.deepEqual(update.session.input_audio_format, { type: 'audio/pcm', rate: 16000 });
  assert.equal(update.session.input_audio_transcription.language, 'km-KH,en-US');
  assert.deepEqual(update.session.input_audio_transcription.custom_vocabulary, ['Jarvis', 'Hey Kiri', 'Kiri talk', "Let's start"]);
  assert.equal(update.session.turn_detection.type, 'server_vad');
  assert.equal(update.session.turn_detection.silence_duration_ms, 700);

  const appendsBefore = kiri.state.sttMessages.filter((m) => m.type === 'input_audio_buffer.append').length;
  client.audio(3200);
  client.audio(3200);
  await sleep(150);
  const appends = kiri.state.sttMessages.filter((m) => m.type === 'input_audio_buffer.append');
  assert.equal(appends.length - appendsBefore, 2);
  assert.equal(appends.at(-1).bytes, 3200);

  claude.state.scripts.push({ text: ['Sure! ', 'It is sunny ', 'and 32 degrees today. ', 'Anything else?'] });
  const ttsBefore = kiri.state.tts.length;
  kiri.say('What is the weather today?');

  assert.equal((await client.next('user.partial')).text, 'What is ');
  const final = await client.next('user.final');
  assert.equal(final.text, 'What is the weather today?');
  assert.equal(final.source, 'voice');
  const start = await client.next('assistant.start');
  const frame = await client.next('#audio');
  assert.equal(frame.turnId, start.turnId);
  assert.equal(frame.segment, 0);
  assert.equal(frame.sampleRate, 48000);
  await playThrough(client, start.turnId);

  // What Claude was asked
  const { headers, body } = claude.state.requests.at(-1);
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.fallbacks, 'default');
  assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.match(headers['anthropic-beta'], /compact-2026-01-12/);
  assert.deepEqual(body.output_config, { effort: 'low' });
  assert.deepEqual(body.cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.equal(body.thinking, undefined);
  assert.equal(body.tools[0].type, 'web_search_20260318');
  assert.equal(body.tools[0].user_location.timezone, 'Asia/Phnom_Penh');
  const [recap] = body.context_management.edits;
  assert.equal(recap.type, 'compact_20260112');
  assert.deepEqual(recap.trigger, { type: 'input_tokens', value: 900000 });
  assert.match(recap.instructions, /<summary><\/summary>/);
  assert.match(recap.instructions, /Do not call any tools/);
  assert.match(body.system, /You are Jarvis/);
  assert.doesNotMatch(body.system, /This conversation is saved/); // memory is off in this test
  assert.deepEqual(body.messages, [{ role: 'user', content: 'What is the weather today?' }]);

  // What KiriTTS was asked to say: the first sentence alone (fast start), then the rest.
  const tts = kiri.state.tts.slice(ttsBefore);
  assert.equal(tts[0].input, 'Sure!');
  assert.equal(tts.map((t) => t.input).join(' '), 'Sure! It is sunny and 32 degrees today. Anything else?');
  for (const t of tts) {
    assert.equal(t.model, 'kiritts');
    assert.equal(t.voice, 'Maly');
    assert.equal(t.response_format, 'wav');
    assert.equal(t.stream_format, 'audio');
    assert.equal(t.speed, undefined);
  }
  client.close();
});

test('talking over the assistant interrupts it, and Claude learns what was heard', async () => {
  const client = await connectClient();
  client.send({ type: 'listen', on: true });
  await client.next('listening');

  // Turn 1, typed.
  claude.state.scripts.push({ text: ['Hello there.'] });
  client.send({ type: 'text', text: 'Hi' });
  const first = await client.next('assistant.start');
  await playThrough(client, first.turnId);

  // Turn 2: a long, slow reply.
  claude.state.scripts.push({
    delay: 120,
    text: [
      'Once upon a time, ',
      'there was a small village by the river. ',
      'Every morning ',
      'the fishermen sang ',
      'as they pulled in their nets. ',
      'One day ',
      'a stranger arrived ',
      'with a strange map. ',
      'Nobody knew ',
      'where he came from.',
    ],
  });
  const ttsBefore = kiri.state.tts.length;
  client.send({ type: 'text', text: 'Tell me a story' });
  const story = await client.next('assistant.start');
  const frame = await client.next((e) => e.type === '#audio' && e.turnId === story.turnId);
  client.send({ type: 'playback', event: 'segment', turnId: story.turnId, segment: frame.segment });

  kiri.stt({ type: 'input_audio_buffer.speech_started' });
  assert.equal((await client.next('duck')).on, true);
  kiri.stt({ type: 'conversation.item.input_audio_transcription.delta', delta: 'No wait, ' });
  const interrupted = await client.next('interrupted');
  assert.equal(interrupted.turnId, story.turnId);
  assert.equal(interrupted.reason, 'barge-in');

  claude.state.scripts.push({ text: ['Sure, here is one.'] });
  kiri.stt({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'No wait, tell me a joke instead.' });
  const next = await client.next('assistant.start');
  await playThrough(client, next.turnId);

  const heard = kiri.state.tts[ttsBefore].input;
  assert.equal(heard, 'Once upon a time, there was a small village by the river.');
  const { body } = claude.state.requests.at(-1);
  assert.equal(body.messages.length, 5);
  assert.deepEqual(body.messages[2], { role: 'user', content: 'Tell me a story' });
  assert.deepEqual(body.messages[3], { role: 'assistant', content: [{ type: 'text', text: heard }] });
  assert.equal(body.messages[4].role, 'user');
  assert.match(body.messages[4].content[0].text, /^\[Voice system note: the user interrupted/);
  assert.ok(body.messages[4].content[0].text.includes(heard));
  assert.equal(body.messages[4].content[1].text, 'No wait, tell me a joke instead.');
  assert.ok(claude.state.aborted >= 1, 'the interrupted Claude stream was cancelled');
  client.close();
});

test('stopping a reply before it says anything keeps the question, with no note', async () => {
  const client = await connectClient();
  claude.state.scripts.push({ initialDelay: 1500, text: ['The answer is 42.'] });
  const requests = claude.state.requests.length;
  client.send({ type: 'text', text: 'Big question' });
  await client.next('assistant.start');
  await waitUntil(() => claude.state.requests.length > requests); // Claude is now "thinking"
  client.send({ type: 'interrupt' });
  assert.equal((await client.next('interrupted')).reason, 'user');

  claude.state.scripts.push({ text: ['Okay.'] });
  client.send({ type: 'text', text: 'Actually, a small one' });
  const next = await client.next('assistant.start');
  await playThrough(client, next.turnId);
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [
    { role: 'user', content: 'Big question' },
    { role: 'user', content: 'Actually, a small one' },
  ]);
  client.close();
});

test('interrupting a finished reply mid-playback keeps it and notes what was heard', async () => {
  const client = await connectClient();
  claude.state.scripts.push({ text: ['First point. ', 'Second point is longer. ', 'Third point ends it.'] });
  client.send({ type: 'text', text: 'Give me three points' });
  const turn = await client.next('assistant.start');
  await client.next('assistant.end'); // Claude is done; speech is still playing
  const frame = await client.next((e) => e.type === '#audio' && e.turnId === turn.turnId);
  client.send({ type: 'playback', event: 'segment', turnId: turn.turnId, segment: frame.segment });
  client.send({ type: 'interrupt' });
  await client.next('interrupted');

  claude.state.scripts.push({ text: ['Sure.'] });
  client.send({ type: 'text', text: 'Go back to the first one' });
  const next = await client.next('assistant.start');
  await playThrough(client, next.turnId);
  const { messages } = claude.state.requests.at(-1).body;
  assert.equal(messages.length, 3);
  assert.equal(messages[1].role, 'assistant');
  assert.equal(
    messages[1].content.map((b) => b.text).join(''),
    'First point. Second point is longer. Third point ends it.',
    'the full reply stays in history (append-only)',
  );
  assert.match(messages[2].content[0].text, /They heard it only up to: "First point\."/);
  assert.equal(messages[2].content[1].text, 'Go back to the first one');
  client.close();
});

test("the assistant ignores transcripts of its own voice (echo)", async () => {
  const client = await connectClient();
  client.send({ type: 'listen', on: true });
  await client.next('listening');

  claude.state.scripts.push({ text: ['The capital of Cambodia is Phnom Penh.'] });
  client.send({ type: 'text', text: 'What is the capital of Cambodia?' });
  const turn = await client.next('assistant.start');
  await playThrough(client, turn.turnId);

  const mark = client.queue.length;
  const requestsBefore = claude.state.requests.length;
  kiri.stt({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: 'the capital of cambodia is phnom penh',
  });
  await sleep(400);
  assert.equal(client.since(mark, 'user.final').length, 0);
  assert.equal(claude.state.requests.length, requestsBefore);

  kiri.say('And what about Thailand?');
  assert.equal((await client.next('user.final')).text, 'And what about Thailand?');
  const reply = await client.next('assistant.start');
  await playThrough(client, reply.turnId);
  client.close();
});

test('push-to-talk sends audio only while held and commits on release', async () => {
  const client = await connectClient({ inputMode: 'ptt' });
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  const update = kiri.state.sttMessages.findLast((m) => m.type === 'transcription_session.update');
  assert.equal(update.session.turn_detection, null);

  const count = (type) => kiri.state.sttMessages.filter((m) => m.type === type).length;
  const appends = count('input_audio_buffer.append');
  client.audio();
  await sleep(100);
  assert.equal(count('input_audio_buffer.append'), appends, 'not held: nothing sent');

  const clears = count('input_audio_buffer.clear');
  client.send({ type: 'ptt', down: true });
  client.audio();
  client.audio();
  client.send({ type: 'ptt', down: false });
  await sleep(150);
  assert.equal(count('input_audio_buffer.clear'), clears + 1);
  assert.equal(count('input_audio_buffer.append'), appends + 2);
  assert.equal(kiri.state.sttMessages.at(-1).type, 'input_audio_buffer.commit');

  // A short tap is discarded instead of transcribed.
  client.send({ type: 'ptt', down: true });
  client.send({ type: 'ptt', down: false, cancel: true });
  await sleep(150);
  assert.equal(kiri.state.sttMessages.at(-1).type, 'input_audio_buffer.clear');

  // The press and the release took effect in that order: the button is not
  // left "held", so audio after the tap goes nowhere.
  const afterTap = count('input_audio_buffer.append');
  client.audio();
  await sleep(100);
  assert.equal(count('input_audio_buffer.append'), afterTap);
  client.close();
});

test('web search activity is shown, and refusals are spoken as a short apology', async () => {
  const client = await connectClient();

  claude.state.scripts.push({ search: 'weather Phnom Penh', text: ['It is 31 degrees.'] });
  client.send({ type: 'text', text: 'Weather?' });
  const turn = await client.next('assistant.start');
  assert.deepEqual(await client.next('assistant.tool'), { type: 'assistant.tool', turnId: turn.turnId, name: 'web_search' });
  assert.equal((await client.next('assistant.tool')).query, 'weather Phnom Penh');
  await playThrough(client, turn.turnId);

  claude.state.scripts.push({ text: ['I'], stopReason: 'refusal' });
  const ttsBefore = kiri.state.tts.length;
  client.send({ type: 'text', text: 'Something it declines' });
  const refused = await client.next('assistant.start');
  const end = await client.next('assistant.end');
  assert.equal(end.stopReason, 'refusal');
  await playThrough(client, refused.turnId);
  assert.deepEqual(
    kiri.state.tts.slice(ttsBefore).map((t) => t.input),
    ["Sorry, I can't help with that one."],
  );

  claude.state.scripts.push({ text: ['Okay.'] });
  client.send({ type: 'text', text: 'Never mind' });
  const after = await client.next('assistant.start');
  await playThrough(client, after.turnId);
  const { body } = claude.state.requests.at(-1);
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ['user', 'assistant', 'user'],
    'the declined exchange is not in the history',
  );
  assert.equal(body.messages[2].content, 'Never mind');
  client.close();
});

test('if Claude fails mid-reply, finished sentences are still spoken and remembered', async () => {
  const client = await connectClient();
  claude.state.scripts.push({ text: ['The first part is done. ', 'And the second'], error: 'overloaded_error' });
  const ttsBefore = kiri.state.tts.length;
  client.send({ type: 'text', text: 'Explain' });
  const turn = await client.next('assistant.start');
  const error = await client.next('error');
  assert.equal(error.source, 'claude');
  assert.match(error.message, /overloaded/);
  await playThrough(client, turn.turnId);
  assert.deepEqual(
    kiri.state.tts.slice(ttsBefore).map((t) => t.input),
    ['The first part is done.'],
    'the half-written sentence is not spoken',
  );

  claude.state.scripts.push({ text: ['Sure.'] });
  client.send({ type: 'text', text: 'Go on' });
  const next = await client.next('assistant.start');
  await playThrough(client, next.turnId);
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [
    { role: 'user', content: 'Explain' },
    { role: 'assistant', content: [{ type: 'text', text: 'The first part is done.' }] },
    { role: 'user', content: 'Go on' },
  ]);
  client.close();
});

test('pressing Start twice quickly opens one working listening connection', async () => {
  const client = await connectClient();
  const connections = kiri.state.sttConnections;
  client.send({ type: 'listen', on: true });
  client.send({ type: 'listen', on: true });
  assert.equal((await client.next('listening')).on, true); // the newer request reports
  await sleep(100);
  assert.equal(kiri.state.sttConnections - connections, 1);
  assert.equal(client.since(0, 'listening').filter((e) => !e.on).length, 0, 'never reported as stopped');
  const appends = kiri.state.sttMessages.filter((m) => m.type === 'input_audio_buffer.append').length;
  client.audio();
  await sleep(100);
  assert.equal(kiri.state.sttMessages.filter((m) => m.type === 'input_audio_buffer.append').length, appends + 1);
  client.close();
});

test('if the listening connection drops, it reconnects by itself', async () => {
  const client = await connectClient();
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  const connections = kiri.state.sttConnections;
  kiri.state.stt.close(1011, 'server restart');
  assert.match((await client.next('notice')).message, /Reconnecting/);
  await client.next((e) => e.type === 'notice' && /reconnected/.test(e.message));
  assert.equal(kiri.state.sttConnections, connections + 1);

  claude.state.scripts.push({ text: ['Still here.'] });
  kiri.say('Are you there?');
  assert.equal((await client.next('user.final')).text, 'Are you there?');
  const turn = await client.next('assistant.start');
  await playThrough(client, turn.turnId);
  client.close();
});

test('a bad KiriTTS key stops listening with a clear error', async () => {
  const client = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await client.open();
  client.send({ type: 'configure', build: appBuild, settings: {}, keys: { kiri: 'wrong-key' } });
  await client.next('configured');
  client.send({ type: 'listen', on: true });
  const error = await client.next('error');
  assert.equal(error.source, 'kiri');
  assert.match(error.message, /Check your KiriTTS API key/);
  assert.deepEqual(await client.next('listening'), { type: 'listening', on: false });
  client.close();
});

test('hitting the live-connection limit explains what to do', async () => {
  const client = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await client.open();
  client.send({ type: 'configure', build: appBuild, settings: {}, keys: { kiri: 'kiri-busy' } });
  await client.next('configured');
  client.send({ type: 'listen', on: true });
  const error = await client.next('error');
  assert.match(error.message, /only a few live listening connections/);
  assert.deepEqual(await client.next('listening'), { type: 'listening', on: false });
  client.close();
});

// ─────────────────────────── wake phrases ───────────────────────────

/** Types a message and plays the reply to its end. */
async function ask(client, text) {
  client.send({ type: 'text', text });
  const start = await client.next('assistant.start');
  await playThrough(client, start.turnId);
}

test('with wake phrases on, it stays quiet until it hears one', async () => {
  const client = await connectClient({ activation: 'wake' });
  // It starts asleep. (connectClient already read past this event.)
  assert.deepEqual(
    client.queue.find((e) => e.type === 'wake'),
    { type: 'wake', on: false },
  );
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  const update = kiri.state.sttMessages.findLast((m) => m.type === 'transcription_session.update');
  assert.deepEqual(update.session.input_audio_transcription.custom_vocabulary, [
    'Jarvis',
    'Hey Kiri',
    'Kiri talk',
    "Let's start",
  ]);

  // Ordinary speech is heard but not answered.
  const asked = claude.state.requests.length;
  kiri.say('What is the weather today?');
  assert.equal((await client.next('user.ignored')).text, 'What is the weather today?');

  // The phrase alone wakes it, with a chime, and asks Claude nothing.
  kiri.say('Hey Kiri');
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true, chime: true });
  await sleep(100);
  assert.equal(claude.state.requests.length, asked);

  // Awake: the next sentence needs no phrase.
  claude.state.scripts.push({ text: ['It is sunny.'] });
  kiri.say('What is the weather today?');
  assert.equal((await client.next('user.final')).text, 'What is the weather today?');
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [
    { role: 'user', content: 'What is the weather today?' },
  ]);

  // After a quiet while (1.5 s in this test) it needs the phrase again.
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: false });
  kiri.say('And tomorrow?');
  assert.equal((await client.next('user.ignored')).text, 'And tomorrow?');

  // A phrase with a request after it is answered in one go, phrase included.
  claude.state.scripts.push({ text: ['Rain tomorrow.'] });
  kiri.say("Okay, let's start. What about tomorrow?");
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true });
  assert.equal((await client.next('user.final')).text, "Okay, let's start. What about tomorrow?");
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.equal(claude.state.requests.at(-1).body.messages.at(-1).content, "Okay, let's start. What about tomorrow?");
  client.close();
});

test('typed messages and push-to-talk never need a wake phrase', async () => {
  const client = await connectClient({ activation: 'wake' });
  claude.state.scripts.push({ text: ['Typed reply.'] });
  await ask(client, 'A typed question');
  assert.equal(claude.state.requests.at(-1).body.messages.at(-1).content, 'A typed question');

  // Push-to-talk: no wake state at all, and what is said goes straight through.
  const mark = client.queue.length;
  client.send({ type: 'configure', settings: { inputMode: 'ptt' }, keys: {} });
  await client.next('configured');
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  client.send({ type: 'ptt', down: true });
  client.send({ type: 'ptt', down: false });
  claude.state.scripts.push({ text: ['Spoken reply.'] });
  kiri.say('No wake phrase here');
  assert.equal((await client.next('user.final')).text, 'No wake phrase here');
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.equal(client.since(mark, 'user.ignored').length, 0);
  client.close();
});

test('the old "only when I say its name" setting becomes wake-phrase mode', async () => {
  const client = await connectClient({ activation: 'name', wakePhrases: ['  Jarvis ', 'jarvis', 'x'] });
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  kiri.say('Just talking to someone else');
  await client.next('user.ignored');
  claude.state.scripts.push({ text: ['Yes?'] });
  kiri.say('Jarvis, are you there?');
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true });
  await playThrough(client, (await client.next('assistant.start')).turnId);
  client.close();
});

// ───────────────────────────── memory ─────────────────────────────

/** A tab with memory on and nothing saved yet. */
async function connectFresh(settings = {}) {
  const client = await connectClient({ memory: true, ...settings });
  client.send({ type: 'memory.forget' });
  await client.next('reset');
  await client.next((e) => e.type === 'memory' && e.notes === '');
  return client;
}

const savedFile = () => path.join(dataDir, 'conversation.json');
const notesFile = () => path.join(dataDir, 'notes.md');

test('with memory on, the conversation continues after the app is reopened', async () => {
  const first = await connectFresh();
  claude.state.scripts.push({
    text: ['Nice to meet you, Dara.'],
    usage: { input_tokens: 5, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300 },
  });
  await ask(first, 'My name is Dara.');
  const firstRequest = claude.state.requests.at(-1).body;
  assert.match(firstRequest.system, /This conversation is saved/);

  // It is on disk: the exact messages, a transcript for the screen, and no key.
  await waitUntil(() => existsSync(savedFile()));
  const text = readFileSync(savedFile(), 'utf8');
  const saved = JSON.parse(text);
  assert.equal(saved.model, 'claude-opus-5-5');
  assert.equal(saved.claude.system, firstRequest.system);
  assert.deepEqual(saved.claude.messages[0], { role: 'user', content: 'My name is Dara.' });
  assert.deepEqual(
    saved.transcript.map((entry) => [entry.role, entry.text]),
    [
      ['user', 'My name is Dara.'],
      ['assistant', 'Nice to meet you, Dara.'],
    ],
  );
  assert.ok(!text.includes('sk-ant-test'), 'the API key is not written to disk');
  assert.match(saved.keyId, /^[0-9a-f]{16}$/);

  first.send({ type: 'memory.get' });
  const usage = await first.next('memory');
  assert.equal(usage.tokens, 5 + 1200 + 300 + 20); // everything Claude read, plus its reply
  assert.equal(usage.recapAt, 900000);
  first.close();

  // A new session (a reload, a restart) shows the conversation and continues it.
  const second = await connectClient({ memory: true });
  const history = await second.next('history');
  assert.deepEqual(
    history.items.map((item) => [item.role, item.text]),
    [
      ['user', 'My name is Dara.'],
      ['assistant', 'Nice to meet you, Dara.'],
    ],
  );
  claude.state.scripts.push({ text: ['You are Dara.'] });
  await ask(second, 'What is my name?');
  const body = claude.state.requests.at(-1).body;
  assert.equal(body.system, firstRequest.system); // sent exactly as it was stored
  assert.deepEqual(body.tools, firstRequest.tools);
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.deepEqual(body.messages[0], { role: 'user', content: 'My name is Dara.' });
  assert.equal(body.messages[1].content.map((b) => b.text).join(''), 'Nice to meet you, Dara.');
  assert.equal(body.messages[2].content, 'What is my name?');

  // With memory off, a tab neither sees nor changes what is saved.
  const before = readFileSync(savedFile(), 'utf8');
  const guest = await connectClient();
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(guest, 'Who am I?');
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [{ role: 'user', content: 'Who am I?' }]);
  assert.equal(guest.queue.filter((e) => e.type === 'history').length, 0);
  assert.equal(readFileSync(savedFile(), 'utf8'), before);
  guest.close();
  second.close();
});

test('a new conversation starts with notes kept from the last one', async () => {
  const client = await connectFresh();
  claude.state.scripts.push({ text: ['Hello Dara.'] });
  await ask(client, 'Call me Dara. I live in Phnom Penh.');

  // "+": the conversation ends, and Claude is asked for notes about it.
  const noted = claude.state.noteRequests.length;
  claude.state.notes.push({
    text: 'Let me think.\n<notes>\n- The user is called Dara.\n- Dara lives in Phnom Penh.\n</notes>',
    delay: 200,
  });
  client.send({ type: 'reset' });
  await client.next('reset');
  await waitUntil(() => !existsSync(savedFile()));

  // The first message of the new conversation waits for those notes.
  claude.state.scripts.push({ text: ['Hi again.'] });
  await ask(client, 'Hello?');
  assert.equal(claude.state.noteRequests.length, noted + 1);
  const request = claude.state.noteRequests.at(-1).body;
  assert.equal(request.model, 'claude-opus-5-5');
  assert.deepEqual(request.output_config, { effort: 'low' });
  assert.equal(request.fallbacks, 'default');
  const given = request.messages[0].content.map((block) => block.text).join('\n');
  assert.match(given, /\(none yet\)/);
  assert.match(given, /User: Call me Dara\. I live in Phnom Penh\.\nJarvis: Hello Dara\./);

  const body = claude.state.requests.at(-1).body;
  assert.match(body.system, /- The user is called Dara\.\n- Dara lives in Phnom Penh\./);
  assert.doesNotMatch(body.system, /Let me think/);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hello?' }]);
  assert.equal(readFileSync(notesFile(), 'utf8'), '- The user is called Dara.\n- Dara lives in Phnom Penh.\n');

  // Settings shows the notes, and the user can correct them.
  client.send({ type: 'memory.get' });
  const shown = await client.next((e) => e.type === 'memory' && !e.updating);
  assert.equal(shown.notes, '- The user is called Dara.\n- Dara lives in Phnom Penh.');
  client.send({ type: 'memory.notes', notes: '- The user is called Dara.\n- Dara lives in Siem Reap.' });
  await client.next('memory.saved');

  // The next notes request starts from the corrected notes.
  claude.state.notes.push({ text: '<notes>\n- The user is called Dara.\n- Dara lives in Siem Reap.\n</notes>' });
  client.send({ type: 'reset' });
  await client.next('reset');
  claude.state.scripts.push({ text: ['Hi.'] });
  await ask(client, 'Hello once more');
  const second = claude.state.noteRequests.at(-1).body.messages[0].content.map((block) => block.text).join('\n');
  assert.match(second, /<notes_so_far>\n- The user is called Dara\.\n- Dara lives in Siem Reap\.\n<\/notes_so_far>/);
  assert.match(claude.state.requests.at(-1).body.system, /Dara lives in Siem Reap\./);

  // "Forget everything" deletes the conversation and the notes.
  client.send({ type: 'memory.forget' });
  await client.next('reset');
  const forgotten = await client.next((e) => e.type === 'memory' && e.notes === '');
  assert.equal(forgotten.tokens, 0);
  assert.equal(existsSync(savedFile()), false);
  assert.equal(existsSync(notesFile()), false);
  claude.state.scripts.push({ text: ['Hello, stranger.'] });
  await ask(client, 'Do you know me?');
  assert.doesNotMatch(claude.state.requests.at(-1).body.system, /Dara/);
  client.close();
});

test('a recap replaces the older conversation, and is never spoken', async () => {
  const client = await connectFresh({ recapAt: 200000 });
  claude.state.scripts.push({ text: ['First answer.'] });
  await ask(client, 'First question');

  // The API decides to recap during the second turn.
  const spokenBefore = kiri.state.tts.length;
  claude.state.scripts.push({ recap: '<summary>They asked a first question.</summary>', text: ['Second answer.'] });
  client.send({ type: 'text', text: 'Second question' });
  const start = await client.next('assistant.start');
  assert.equal((await client.next('assistant.recap')).turnId, start.turnId);
  await playThrough(client, start.turnId);
  assert.deepEqual(claude.state.requests.at(-1).body.context_management.edits[0].trigger, {
    type: 'input_tokens',
    value: 200000,
  });
  assert.deepEqual(
    kiri.state.tts.slice(spokenBefore).map((t) => t.input),
    ['Second answer.'],
  );

  // From now on the recap stands in for everything before it, exactly as the API returned it.
  claude.state.scripts.push({ text: ['Third answer.'] });
  await ask(client, 'Third question');
  const { messages } = claude.state.requests.at(-1).body;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'assistant');
  assert.deepEqual(messages[0].content[0], {
    type: 'compaction',
    content: '<summary>They asked a first question.</summary>',
    encrypted_content: 'opaque-1',
  });
  assert.equal(messages[0].content[1].text, 'Second answer.');
  assert.deepEqual(messages[1], { role: 'user', content: 'Third question' });
  client.close();

  // Reopened: the screen still shows everything that was said, with a mark where the recap happened.
  const again = await connectClient({ memory: true });
  const history = await again.next('history');
  assert.deepEqual(
    history.items.map((item) => item.role),
    ['user', 'assistant', 'user', 'recap', 'assistant', 'user', 'assistant'],
  );
  claude.state.scripts.push({ text: ['Fourth answer.'] });
  await ask(again, 'Fourth question');
  const continued = claude.state.requests.at(-1).body.messages;
  assert.equal(continued.length, 4);
  assert.equal(continued[0].content[0].type, 'compaction');

  // Ending this conversation hands its recap to the notes writer too.
  claude.state.notes.push({ text: '<notes>\n- Asks many questions.\n</notes>' });
  again.send({ type: 'reset' });
  await again.next('reset');
  await again.next((e) => e.type === 'memory' && e.notes === '- Asks many questions.');
  const given = claude.state.noteRequests.at(-1).body.messages[0].content.map((block) => block.text).join('\n');
  assert.match(given, /<recap_of_the_older_part_of_the_conversation>\n<summary>They asked a first question\.<\/summary>/);
  assert.match(given, /User: First question/);
  again.close();
});

test('renaming the assistant reaches a running conversation as a note', async () => {
  const client = await connectFresh();
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(client, 'Hi');
  const system = claude.state.requests.at(-1).body.system;

  client.send({ type: 'configure', settings: { assistantName: 'Kiri', persona: 'Call me boss.' }, keys: {} });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Yes, boss.'] });
  await ask(client, 'What is your name?');
  const body = claude.state.requests.at(-1).body;
  assert.equal(body.system, system); // the system prompt of a running conversation never changes
  assert.deepEqual(body.messages.at(-1).content, [
    {
      type: 'text',
      text: '[Voice system note: the user changed your settings. Your name is now Kiri. Their instructions for you are now: Call me boss.]',
    },
    { type: 'text', text: 'What is your name?' },
  ]);

  // Said once: the next turn carries no note.
  claude.state.scripts.push({ text: ['Sure.'] });
  await ask(client, 'Thanks');
  assert.equal(claude.state.requests.at(-1).body.messages.at(-1).content, 'Thanks');
  client.close();
});

test('the tab used last owns the saved conversation, and the other one stops', async () => {
  const first = await connectFresh();
  first.send({ type: 'listen', on: true });
  await first.next('listening');
  claude.state.scripts.push({ text: ['Hello from the first tab.'] });
  await ask(first, 'Hello');

  // A second tab opens: it takes the conversation over, and the first stops listening.
  const mark = first.queue.length;
  const second = await connectClient({ memory: true });
  assert.equal((await second.next('history')).items.length, 2);
  await first.next('detached');
  assert.deepEqual(first.since(mark, 'listening'), [{ type: 'listening', on: false }]);

  claude.state.scripts.push({ text: ['Hello from the second tab.'] });
  await ask(second, 'Second tab here');

  // Using the first tab again takes it back, including what the second tab added.
  claude.state.scripts.push({ text: ['Welcome back.'] });
  first.send({ type: 'text', text: 'Back in the first tab' });
  assert.equal((await first.next('history')).items.length, 4);
  await second.next('detached');
  await playThrough(first, (await first.next('assistant.start')).turnId);
  assert.deepEqual(
    claude.state.requests.at(-1).body.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
  );
  first.close();
  second.close();
});

test('a reply cut off by closing the page is saved as far as it was heard', async () => {
  const client = await connectFresh();
  claude.state.scripts.push({
    delay: 120,
    text: [
      'Once upon a time, ',
      'there was a small village by the river. ',
      'Every morning ',
      'the fishermen sang ',
      'as they pulled in their nets. ',
      'One day ',
      'a stranger arrived.',
    ],
  });
  client.send({ type: 'text', text: 'Tell me a story' });
  const story = await client.next('assistant.start');
  const frame = await client.next((e) => e.type === '#audio' && e.turnId === story.turnId);
  client.send({ type: 'playback', event: 'segment', turnId: story.turnId, segment: frame.segment });
  await sleep(60); // the first sentence is playing; now the page is closed
  client.close();

  const stored = () => (existsSync(savedFile()) ? JSON.parse(readFileSync(savedFile(), 'utf8')) : null);
  await waitUntil(() => stored()?.transcript.length === 2);
  assert.deepEqual(
    stored().transcript.map((entry) => [entry.role, entry.text, Boolean(entry.interrupted)]),
    [
      ['user', 'Tell me a story', false],
      ['assistant', 'Once upon a time, there was a small village by the river.', true],
    ],
  );

  // Reopened: the screen shows it as interrupted, and Claude is told on the next turn.
  const again = await connectClient({ memory: true });
  const history = await again.next('history');
  assert.deepEqual(
    history.items.map((item) => [item.role, Boolean(item.interrupted)]),
    [
      ['user', false],
      ['assistant', true],
    ],
  );
  claude.state.scripts.push({ text: ['As I was saying.'] });
  await ask(again, 'Go on');
  const { messages } = claude.state.requests.at(-1).body;
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.deepEqual(messages[1].content, [
    { type: 'text', text: 'Once upon a time, there was a small village by the river.' },
  ]);
  assert.deepEqual(
    messages[2].content.map((block) => block.text),
    [
      '[Voice system note: the user interrupted your previous reply. They heard it only up to: "Once upon a time, there was a small village by the river."]',
      'Go on',
    ],
  );
  again.close();
});

test('a message sent while saved memory is still being read continues the saved conversation', async () => {
  const first = await connectFresh();
  claude.state.scripts.push({ text: ['Noted, Dara.'] });
  await ask(first, 'My name is Dara.');
  await waitUntil(() => existsSync(savedFile()));
  first.close();

  // The first message arrives together with the settings, before the disk was read.
  const noted = claude.state.noteRequests.length;
  claude.state.scripts.push({ text: ['You are Dara.'] });
  const client = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await client.open();
  client.send({ type: 'configure', build: appBuild, settings: { timeZone: 'Asia/Phnom_Penh', activation: 'always', memory: true }, keys: {} });
  client.send({ type: 'text', text: 'What is my name?' });

  // The history that arrives includes the message that was waiting for it.
  const history = await client.next('history');
  assert.deepEqual(
    history.items.map((item) => [item.role, item.text]),
    [
      ['user', 'My name is Dara.'],
      ['assistant', 'Noted, Dara.'],
      ['user', 'What is my name?'],
    ],
  );
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.deepEqual(
    claude.state.requests.at(-1).body.messages.map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.equal(claude.state.noteRequests.length, noted, 'the saved conversation was continued, not put away as notes');
  client.close();
});

test('a tab that handed the conversation over stays passive when it reconnects', async () => {
  const first = await connectFresh();
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(first, 'Hello');
  const second = await connectClient({ memory: true });
  await second.next('history');
  await first.next('detached');
  first.close();

  // The first tab's connection comes back (it says it had handed the conversation over).
  const mark = second.queue.length;
  const back = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await back.open();
  back.send({
    type: 'configure',
    build: appBuild,
    detached: true,
    settings: { timeZone: 'Asia/Phnom_Penh', activation: 'always', memory: true },
    keys: {},
  });
  await back.next('configured');
  await sleep(150);
  assert.equal(second.since(mark, 'detached').length, 0, 'the tab in use keeps the conversation');
  assert.equal(back.queue.filter((e) => e.type === 'history').length, 0);

  // The second tab carries on undisturbed.
  claude.state.scripts.push({ text: ['Still here.'] });
  await ask(second, 'Are you there?');

  // Pressing "+" in the first tab is using it: it takes the conversation, then starts a new one.
  claude.state.notes.push({ text: '<notes>\n- Says hello a lot.\n</notes>' });
  back.send({ type: 'reset' });
  assert.equal((await back.next('history')).items.length, 4);
  await second.next('detached');
  await back.next('reset');
  await back.next((e) => e.type === 'memory' && e.notes === '- Says hello a lot.');
  await waitUntil(() => !existsSync(savedFile()));
  back.close();
  second.close();
});

test('"Forget everything" in one tab also stops another tab from writing it back', async () => {
  const owner = await connectFresh();
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(owner, 'My secret is 1234.');
  await waitUntil(() => existsSync(savedFile()));

  // A tab with memory off never took the conversation, and can still delete it.
  const other = await connectClient();
  other.send({ type: 'memory.forget' });
  await other.next('reset');
  await owner.next('detached');
  await other.next((e) => e.type === 'memory' && e.notes === '');
  assert.equal(existsSync(savedFile()), false);

  // The tab that had it starts from nothing, on screen and for Claude.
  claude.state.scripts.push({ text: ['I do not know.'] });
  owner.send({ type: 'text', text: 'What is my secret?' });
  assert.deepEqual((await owner.next('history')).items, []); // its screen is cleared first
  assert.equal((await owner.next('user.final')).text, 'What is my secret?');
  await playThrough(owner, (await owner.next('assistant.start')).turnId);
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [{ role: 'user', content: 'What is my secret?' }]);
  owner.close();
  other.close();
});

// ─────────────────────────── files the assistant makes ───────────────────────────

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const storedFile = (name) => path.join(dataDir, 'files', name);
const wordFile = (label = 'a Word file') => Buffer.from(`PK\u0003\u0004 pretend this is ${label} ${'x'.repeat(3000)}`);

test('a file Claude makes is fetched, kept, and offered under the reply for download', async () => {
  const bytes = wordFile();
  claude.state.files.set('file_story1', { name: 'rueng_khmoch.docx', type: DOCX, bytes });
  const client = await connectFresh();
  claude.state.scripts.push({
    code: { say: 'One moment. ', files: ['file_story1'], delay: 30 },
    text: ['The Word file is ready on your screen.'],
    container: 'container_1',
  });
  const ttsBefore = kiri.state.tts.length;
  const asked = claude.state.requests.length;
  client.send({ type: 'text', text: 'Create the Word file' });
  const turn = await client.next('assistant.start');

  // New conversations are told how files reach the user. (The page hears of the reply before Claude gets the request.)
  await waitUntil(() => claude.state.requests.length > asked);
  const first = claude.state.requests[asked].body;
  assert.match(first.system, /OUTPUT_DIR/);
  // Web search brings the code sandbox; the rest are the app's own tools.
  assert.deepEqual(first.tools.map((tool) => tool.type ?? tool.name), [
    'web_search_20260318',
    'get_settings',
    'set_voice',
    'set_model',
    'start_new_conversation',
    'stop_listening',
  ]);

  // While the code runs the screen says so, and stops saying so when it is done.
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'code_execution',
  });
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'code_execution',
    done: true,
  });

  const offered = await client.next('assistant.file');
  assert.equal(offered.turnId, turn.turnId);
  assert.deepEqual(offered.file, {
    id: 'file_story1',
    name: 'rueng_khmoch.docx',
    size: bytes.length,
    url: '/files/file_story1/rueng_khmoch.docx',
  });
  await playThrough(client, turn.turnId);
  // Only what Claude said is spoken: not the code, not the file.
  assert.equal(
    kiri.state.tts
      .slice(ttsBefore)
      .map((t) => t.input)
      .join(' '),
    'One moment. The Word file is ready on your screen.',
  );

  // The button downloads the file from this server, always as a download.
  const download = await request(offered.file.url);
  assert.equal(download.status, 200);
  assert.ok(download.raw.equals(bytes));
  assert.equal(download.headers['content-type'], 'application/octet-stream');
  assert.equal(download.headers['x-content-type-options'], 'nosniff');
  assert.match(download.headers['content-disposition'], /^attachment; filename="rueng_khmoch\.docx"; filename\*=UTF-8''rueng_khmoch\.docx$/);
  assert.equal(Number(download.headers['content-length']), bytes.length);
  assert.ok(readFileSync(storedFile('rueng_khmoch.docx')).equals(bytes), 'it is kept in the data folder');
  assert.deepEqual(claude.state.fileRequests, ['GET file_story1', 'GET file_story1/content']);

  // Only files this server fetched itself are served.
  assert.equal((await request('/files/file_unknown/x.docx')).status, 404);
  assert.equal((await request('/files/..%2f..%2fpackage.json')).status, 404);
  assert.equal((await request('/files/file_story1/x', { headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await request(offered.file.url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await request(offered.file.url, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await request(offered.file.url, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  assert.equal((await request(offered.file.url, { headers: { 'Sec-Fetch-Site': 'none' } })).status, 200);
  const head = await request(offered.file.url, { method: 'HEAD' });
  assert.deepEqual([head.status, head.raw.length, Number(head.headers['content-length'])], [200, 0, bytes.length]);
  assert.equal((await request('/files/file_story1/x', { method: 'POST' })).status, 405);

  // The sandbox is used again for the next request of this conversation.
  claude.state.scripts.push({ text: ['Okay.'] });
  await ask(client, 'Thanks');
  assert.equal(claude.state.requests.at(-1).body.container, 'container_1');
  // If it has expired by then, the request is sent once more without it.
  claude.state.expiredContainers.add('container_1');
  claude.state.scripts.push({ text: ['Still here.'] });
  await ask(client, 'Are you there?');
  assert.equal(claude.state.rejected, 1);
  assert.equal(claude.state.requests.at(-1).body.container, undefined);
  assert.equal(client.queue.filter((e) => e.type === 'error').length, 0);

  // The saved conversation lists the file with its reply.
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript.length === 6);
  const saved = JSON.parse(readFileSync(savedFile(), 'utf8'));
  assert.deepEqual(saved.transcript[1].files, [{ id: 'file_story1', name: 'rueng_khmoch.docx', size: bytes.length }]);
  assert.equal(saved.transcript[1].text, 'One moment. The Word file is ready on your screen.');
  client.close();

  // Reopened, the reply shows its file again, without fetching it a second time.
  const again = await connectClient({ memory: true });
  const history = await again.next('history');
  assert.deepEqual(history.items[1].files, [offered.file]);
  assert.equal(history.items[1].at, saved.transcript[1].at);
  assert.equal(history.items[0].files, undefined);
  await sleep(150);
  assert.equal(again.queue.filter((e) => e.type === 'assistant.file').length, 0);
  assert.equal(claude.state.fileRequests.length, 2);
  again.close();
});

test('reopening a conversation fetches the files that never reached this computer', async () => {
  const cleaner = await connectFresh();
  cleaner.close();
  await sleep(100);

  // A conversation as an earlier version of the app saved it: Claude made a
  // Word file in its sandbox, and nothing fetched it. (The blocks are the ones
  // the real API returned.)
  const bytes = wordFile('the ghost story');
  claude.state.files.set('file_015SFSz4', { name: 'rueng_khmoch.docx', type: DOCX, bytes });
  claude.state.files.set('file_notes', { name: 'notes.txt', type: 'text/plain', bytes: Buffer.from('notes') });
  claude.state.files.set('file_old', { name: 'old.txt', type: 'text/plain', bytes: Buffer.from('old') });
  const tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }];
  const ran = (id, fileId) => [
    { type: 'server_tool_use', id, name: 'code_execution', caller: { type: 'direct' }, input: { code: '…' } },
    {
      type: 'code_execution_tool_result',
      tool_use_id: id,
      content: {
        type: 'code_execution_result',
        stdout: '',
        stderr: '',
        return_code: 0,
        content: [{ type: 'code_execution_output', file_id: fileId }],
        abort_reason: null,
      },
    },
  ];
  const messages = [
    // A reply that is no longer on screen (the screen keeps fewer messages than Claude does).
    { role: 'user', content: 'an older question' },
    { role: 'assistant', content: [...ran('srvtoolu_old', 'file_old'), { type: 'text', text: 'An older answer, with a file.' }] },
    // A reply written in two parts: the code ran for long, so the API paused and was asked to go on.
    { role: 'user', content: 'give me the ghost story in khmer language' },
    { role: 'assistant', content: ran('srvtoolu_notes', 'file_notes') },
    { role: 'assistant', content: [{ type: 'text', text: 'នេះជារឿងខ្មោចខ្លីមួយ។' }] },
    { role: 'user', content: 'create the file word' },
    {
      role: 'assistant',
      content: [
        {
          type: 'server_tool_use',
          id: 'srvtoolu_01PPXW',
          name: 'code_execution',
          caller: { type: 'direct' },
          input: { code: "d.save(os.path.join(os.environ['OUTPUT_DIR'], 'rueng_khmoch.docx'))" },
        },
        {
          type: 'code_execution_tool_result',
          tool_use_id: 'srvtoolu_01PPXW',
          content: {
            type: 'code_execution_result',
            stdout: '',
            stderr: '',
            return_code: 0,
            content: [{ type: 'code_execution_output', file_id: 'file_015SFSz4' }],
            abort_reason: null,
          },
        },
        { type: 'text', text: 'រួចរាល់ហើយ។ ខ្ញុំបានដាក់រឿងទៅក្នុងឯកសារ Word រួចហើយ។' },
      ],
    },
  ];
  writeFileSync(
    savedFile(),
    JSON.stringify({
      version: 1,
      id: 'conversation-before-files',
      createdAt: '2026-12-17T04:31:00.290Z',
      updatedAt: '2026-12-17T04:31:59.250Z',
      model: 'claude-opus-5-5',
      keyId: keyFingerprint('sk-ant-test'),
      claude: {
        model: 'claude-opus-5-5',
        system: 'You are kiritalk, a personal voice assistant.',
        tools,
        messages,
        pendingNote: '',
        settingsChange: null,
        dateNote: 'Thursday, December 17, 2026',
        contextTokens: 10111,
      },
      transcript: [
        { role: 'user', text: 'give me the ghost story in khmer language', source: 'text', at: 1001 },
        { role: 'assistant', text: 'នេះជារឿងខ្មោចខ្លីមួយ។', at: 1002 },
        { role: 'user', text: 'create the file word', source: 'text', at: 1003 },
        { role: 'assistant', text: 'រួចរាល់ហើយ។ ខ្ញុំបានដាក់រឿងទៅក្នុងឯកសារ Word រួចហើយ។', at: 1004 },
      ],
    }),
  );

  const client = await connectClient({ memory: true });
  const history = await client.next('history');
  assert.equal(history.items.length, 4);
  assert.deepEqual([history.items[1].at, history.items[1].files], [1002, []]); // on their way
  assert.deepEqual([history.items[3].at, history.items[3].files], [1004, []]);

  // Each arrives for the reply that made it, oldest first.
  const early = await client.next('assistant.file');
  assert.deepEqual([early.at, early.turnId, early.file.name], [1002, undefined, 'notes.txt']);
  const offered = await client.next('assistant.file');
  assert.equal(offered.at, 1004);
  assert.equal(offered.turnId, undefined);
  assert.equal(offered.file.name, 'rueng_khmoch.docx');
  assert.ok((await request(offered.file.url)).raw.equals(bytes));
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript[3].files?.[0]?.name);
  // The file of a reply that is not on screen is left alone: there is no reply to show it under.
  await sleep(150);
  assert.equal(client.queue.filter((e) => e.type === 'assistant.file').length, 2);
  assert.equal(claude.state.fileRequests.some((r) => r.includes('file_old')), false);

  // The conversation carries on with everything that was said in it, but under
  // the instructions and tools the app has now: an update does not wait for the
  // user to start a new conversation.
  kiri.state.voices = VOICES;
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_carried', name: 'set_voice', input: { voice: 'Bora' } }] },
    { text: ['Done, this is Bora.'] },
  );
  const asked = claude.state.requests.length;
  client.send({ type: 'text', text: 'Change your voice to Bora' });
  const turn = await client.next('assistant.start');
  assert.deepEqual(await client.next('settings'), { type: 'settings', rev: 1, settings: { voice: 'Bora' } });
  await playThrough(client, turn.turnId);
  const [body, second] = askedSince(asked);
  assert.match(body.system, /^You are Jarvis, a personal voice assistant\./);
  assert.match(body.system, /Give your best thinking every time/);
  assert.match(body.system, /change two of your own settings/);
  assert.deepEqual(
    body.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening'],
  );
  assert.deepEqual(body.messages.slice(0, 6), [
    { role: 'user', content: 'an older question' },
    { role: 'assistant', content: 'An older answer, with a file.' },
    { role: 'user', content: 'give me the ghost story in khmer language' },
    { role: 'assistant', content: 'នេះជារឿងខ្មោចខ្លីមួយ។' },
    { role: 'user', content: 'create the file word' },
    { role: 'assistant', content: 'រួចរាល់ហើយ។ ខ្ញុំបានដាក់រឿងទៅក្នុងឯកសារ Word រួចហើយ។' },
  ]);
  // Claude is told once that things have changed, in front of the user's words.
  assert.equal(body.messages[6].content.length, 2);
  assert.match(body.messages[6].content[0].text, /^\[Voice system note: the app or its skills were updated since this conversation began, and the conversation was carried over\./);
  assert.equal(body.messages[6].content[1].text, 'Change your voice to Bora');
  assert.equal(second.messages.at(-1).content[0].content, 'Your voice is now Bora (male). Everything you say from here on is spoken in it.');
  assert.equal(kiri.state.tts.at(-1).voice, 'Bora');
  // Nothing tells the user to start a new conversation for it.
  assert.equal(client.queue.some((e) => e.type === 'notice' && /new conversation/.test(e.message)), false);

  // It is saved in its new form, with the id of its instructions and tools…
  await waitUntil(() => savedRecord()?.claude?.messages?.length === 10);
  const saved = savedRecord();
  assert.equal(saved.id, 'conversation-before-files');
  assert.match(saved.claude.setup, /^[0-9a-f]{16}$/);
  assert.match(saved.claude.system, /^You are Jarvis/);
  assert.equal(saved.transcript[3].files[0].name, 'rueng_khmoch.docx', 'the files found in the old history are kept');
  // …and the conversation as the older version left it was put aside first.
  const beforeFile = path.join(dataDir, 'conversation.before-update.json');
  const kept = JSON.parse(readFileSync(beforeFile, 'utf8'));
  assert.equal(kept.id, 'conversation-before-files');
  assert.equal(kept.claude.system, 'You are kiritalk, a personal voice assistant.');
  assert.deepEqual(kept.claude.messages, messages);
  client.close();
  await sleep(100);

  // Reopened, it is picked up as it is now: not carried over a second time, no second note.
  const again = await connectClient({ memory: true });
  await again.next('history');
  claude.state.scripts.push({ text: ['Still Bora.'] });
  await ask(again, 'Which voice is that?');
  const later = claude.state.requests.at(-1).body;
  assert.equal(later.system, body.system);
  assert.deepEqual(later.messages.slice(0, 10), saved.claude.messages);
  assert.equal(later.messages.at(-1).content, 'Which voice is that?');
  // The copy goes when the conversation does.
  again.send({ type: 'reset' });
  await again.next('reset');
  await waitUntil(() => !existsSync(beforeFile));
  again.close();
});

test('a download that fails for now is reported, and tried again when the conversation is reopened', async () => {
  const bytes = Buffer.from('a,b\n1,2\n');
  claude.state.files.set('file_late', { name: 'sheet.csv', type: 'text/csv', bytes });
  claude.state.fileTrouble.set('file_late', 500); // Anthropic is having a bad moment
  const client = await connectFresh();
  claude.state.scripts.push({ code: { files: ['file_late'] }, text: ['Your sheet is ready.'] });
  client.send({ type: 'text', text: 'Make me a sheet' });
  const turn = await client.next('assistant.start');
  const notice = await client.next((e) => e.type === 'notice' && /file/.test(e.message));
  assert.equal(
    notice.message,
    "Couldn't get a file Jarvis made. Claude had a server error. Try again in a moment. Reload the page to try again.",
  );
  assert.equal(notice.keep, true);
  await playThrough(client, turn.turnId); // the reply itself is unharmed
  assert.equal(client.queue.filter((e) => e.type === 'assistant.file').length, 0);
  await waitUntil(() => existsSync(savedFile()));
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript.length === 2);
  assert.deepEqual(JSON.parse(readFileSync(savedFile(), 'utf8')).transcript[1].files, [{ id: 'file_late' }]);
  client.close();

  claude.state.fileTrouble.clear();
  const again = await connectClient({ memory: true });
  const history = await again.next('history');
  assert.deepEqual(history.items[1].files, []);
  assert.equal(history.items[1].lost, undefined);
  const offered = await again.next('assistant.file');
  assert.deepEqual(offered.file, { id: 'file_late', name: 'sheet.csv', size: bytes.length, url: '/files/file_late/sheet.csv' });
  assert.equal(offered.at, history.items[1].at);
  again.close();
});

test('a file that is gone for good is reported once, and not asked for again', async () => {
  const client = await connectFresh();
  // Claude's reply names two files; Anthropic no longer has the first.
  claude.state.files.set('file_kept', { name: 'kept.txt', type: 'text/plain', bytes: Buffer.from('still here') });
  claude.state.scripts.push({ code: { files: ['file_deleted', 'file_kept'] }, text: ['Both are ready.'] });
  client.send({ type: 'text', text: 'Make two files' });
  const turn = await client.next('assistant.start');
  const notice = await client.next((e) => e.type === 'notice' && /file/.test(e.message));
  assert.equal(notice.message, "Couldn't get a file Jarvis made. Anthropic no longer has that file.");
  assert.equal((await client.next('assistant.file')).file.name, 'kept.txt'); // the other one still arrives
  await playThrough(client, turn.turnId);
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript[1]?.files?.[1]?.name);
  assert.deepEqual(
    JSON.parse(readFileSync(savedFile(), 'utf8')).transcript[1].files.map((file) => [file.id, file.gone, file.name]),
    [
      ['file_deleted', true, undefined],
      ['file_kept', undefined, 'kept.txt'],
    ],
  );
  client.close();

  // Reopened: the reply says a file is missing, and nobody asks Anthropic again.
  const asked = claude.state.fileRequests.length;
  const again = await connectClient({ memory: true });
  const history = await again.next('history');
  assert.equal(history.items[1].lost, 1);
  assert.deepEqual(
    history.items[1].files.map((file) => file.name),
    ['kept.txt'],
  );
  await sleep(200);
  assert.equal(claude.state.fileRequests.length, asked);
  assert.equal(again.queue.filter((e) => e.type === 'notice' && /file/.test(e.message)).length, 0);
  again.close();
});

test('a reply that fails after making a file keeps the file, and Claude is told', async () => {
  claude.state.files.set('file_half', { name: 'draft.docx', type: DOCX, bytes: wordFile('a draft') });
  const client = await connectFresh();
  claude.state.scripts.push({
    code: { files: ['file_half'] },
    text: ['Your draft is ready. ', 'It has three'],
    error: 'overloaded_error',
  });
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Write a draft' });
  const turn = await client.next('assistant.start');
  // The file and the error reach the page in either order: one waits for a download, the other does not.
  assert.equal((await arrived(client, mark, (e) => e.type === 'assistant.file')).file.name, 'draft.docx');
  assert.equal((await arrived(client, mark, (e) => e.type === 'error')).source, 'claude');
  await playThrough(client, turn.turnId);

  claude.state.scripts.push({ text: ['Yes, it is there.'] });
  await ask(client, 'Did it work?');
  const { messages } = claude.state.requests.at(-1).body;
  // The history holds only what was spoken: the code and its result went with the failed reply.
  assert.deepEqual(messages[1], { role: 'assistant', content: [{ type: 'text', text: 'Your draft is ready.' }] });
  assert.deepEqual(messages[2].content, [
    {
      type: 'text',
      text: "[Voice system note: your previous reply stopped because of an error. The file you had just made is on the user's screen, ready to download.]",
    },
    { type: 'text', text: 'Did it work?' },
  ]);
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript.length === 4);
  const saved = JSON.parse(readFileSync(savedFile(), 'utf8'));
  assert.deepEqual([saved.transcript[1].text, saved.transcript[1].files[0].name], ['Your draft is ready.', 'draft.docx']);
  client.close();
});

test('file names from Claude are made safe, and two files never share a name', async () => {
  claude.state.files.set('file_a', { name: '../../evil<script>.docx', type: DOCX, bytes: Buffer.from('first') });
  claude.state.files.set('file_b', { name: 'របាយការណ៍.docx', type: DOCX, bytes: Buffer.from('second') });
  claude.state.files.set('file_c', { name: 'របាយការណ៍.docx', type: DOCX, bytes: Buffer.from('third') });
  claude.state.files.set('file_big', { name: 'huge.bin', type: 'application/octet-stream', bytes: Buffer.from('x'), size: 300 * 1024 * 1024 });
  const client = await connectFresh();
  claude.state.scripts.push({ code: { files: ['file_a', 'file_b', 'file_c', 'file_big'] }, text: ['Done.'] });
  client.send({ type: 'text', text: 'Make three files' });
  const turn = await client.next('assistant.start');
  // They are fetched one at a time, in the order Claude made them.
  const offered = [];
  for (let i = 0; i < 3; i++) offered.push((await client.next('assistant.file')).file);
  const tooLarge = await client.next((e) => e.type === 'notice' && /file/.test(e.message));
  await playThrough(client, turn.turnId);
  assert.deepEqual(
    offered.map((file) => file.id),
    ['file_a', 'file_b', 'file_c'],
  );
  const byId = Object.fromEntries(offered.map((file) => [file.id, file]));
  assert.equal(byId.file_a.name, '_.._evil_script_.docx');
  assert.equal(byId.file_b.name, 'របាយការណ៍.docx');
  assert.equal(byId.file_c.name, 'របាយការណ៍ (2).docx');
  assert.match(tooLarge.message, /"huge\.bin" is larger than 200 MB/);
  assert.deepEqual(readFileSync(storedFile('របាយការណ៍ (2).docx')).toString(), 'third');
  assert.equal(existsSync(path.join(ROOT, 'evil_script_.docx')), false);

  // A Khmer name survives the download headers.
  const download = await request(byId.file_b.url);
  assert.equal(download.raw.toString(), 'second');
  assert.match(download.headers['content-disposition'], /filename\*=UTF-8''%E1%9E%9A/);
  client.close();
});

test('a reply interrupted after it made a file still shows the file, and Claude is told', async () => {
  claude.state.files.set('file_cut', { name: 'plan.docx', type: DOCX, bytes: wordFile('a plan') });
  const client = await connectFresh();
  // The file is made, then the user cuts in before Claude has said a word.
  claude.state.scripts.push({ code: { files: ['file_cut'] }, initialDelay: 3000, text: ['Your plan is ready.'] });
  client.send({ type: 'text', text: 'Write my plan as a Word file' });
  await client.next('assistant.start');
  const offered = await client.next('assistant.file');
  assert.equal(offered.file.name, 'plan.docx');
  client.send({ type: 'interrupt' });
  await client.next('interrupted');

  claude.state.scripts.push({ text: ['It is on your screen.'] });
  await ask(client, 'Where is it?');
  const { messages } = claude.state.requests.at(-1).body;
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'user'],
  );
  assert.deepEqual(messages[1].content, [
    {
      type: 'text',
      text: "[Voice system note: the user interrupted before hearing your previous reply. The file you had just made is on the user's screen, ready to download.]",
    },
    { type: 'text', text: 'Where is it?' },
  ]);

  // On screen and in the saved conversation, the file stays with that reply.
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript.length === 4);
  const saved = JSON.parse(readFileSync(savedFile(), 'utf8'));
  assert.deepEqual(
    saved.transcript.map((entry) => [entry.role, entry.text, entry.files?.[0]?.name]),
    [
      ['user', 'Write my plan as a Word file', undefined],
      ['assistant', '', 'plan.docx'],
      ['user', 'Where is it?', undefined],
      ['assistant', 'It is on your screen.', undefined],
    ],
  );
  client.close();
  const again = await connectClient({ memory: true });
  const history = await again.next('history');
  assert.deepEqual(history.items[1].files, [offered.file]);
  assert.equal(history.items[1].text, '');
  again.close();
});

test('"Forget everything" also deletes the files, here and at Anthropic', async () => {
  const bytes = wordFile();
  claude.state.files.set('file_secret', { name: 'secret.docx', type: DOCX, bytes });
  const client = await connectFresh();
  claude.state.scripts.push({ code: { files: ['file_secret'] }, text: ['Done.'] });
  client.send({ type: 'text', text: 'Write it down' });
  const turn = await client.next('assistant.start');
  const offered = await client.next('assistant.file');
  await playThrough(client, turn.turnId);
  assert.ok(existsSync(storedFile('secret.docx')));

  client.send({ type: 'memory.forget' });
  await client.next('reset');
  await client.next((e) => e.type === 'memory' && e.notes === '');
  assert.equal(existsSync(storedFile('secret.docx')), false);
  assert.equal(existsSync(path.join(dataDir, 'files.json')), false);
  assert.equal((await request(offered.file.url)).status, 404);
  await waitUntil(() => claude.state.fileRequests.includes('DELETE file_secret'));
  assert.equal(claude.state.files.has('file_secret'), false);
  client.close();
});

test('a file that arrives after the reply was stopped still shows under it', async () => {
  claude.state.files.set('file_slow', { name: 'slow.txt', type: 'text/plain', bytes: Buffer.from('slow') });
  claude.state.fileDelay = 300; // Anthropic takes a moment to hand the file over
  const client = await connectFresh();
  claude.state.scripts.push({ code: { files: ['file_slow'] }, initialDelay: 3000, text: ['Here it is.'] });
  client.send({ type: 'text', text: 'Make a file' });
  const turn = await client.next('assistant.start');
  await client.next((e) => e.type === 'assistant.tool' && e.done); // the code has run; the file is on its way
  client.send({ type: 'interrupt' });
  await client.next('interrupted');
  assert.equal(client.queue.filter((e) => e.type === 'assistant.file').length, 0);

  // It is offered for that reply all the same, and saved with it.
  const offered = await client.next('assistant.file');
  assert.deepEqual([offered.turnId, offered.file.name], [turn.turnId, 'slow.txt']);
  await waitUntil(() => JSON.parse(readFileSync(savedFile(), 'utf8')).transcript[1]?.files?.[0]?.name === 'slow.txt');
  const saved = JSON.parse(readFileSync(savedFile(), 'utf8'));
  assert.deepEqual(
    saved.transcript.map((entry) => [entry.role, entry.text, entry.interrupted]),
    [
      ['user', 'Make a file', undefined],
      ['assistant', '', true],
    ],
  );
  assert.equal(offered.at, saved.transcript[1].at);
  client.close();
});

test('a file that arrives after a new conversation began is kept, but shown nowhere', async () => {
  claude.state.files.set('file_late', { name: "it's late (1).txt", type: 'text/plain', bytes: Buffer.from('late') });
  claude.state.fileDelay = 400;
  const client = await connectFresh();
  claude.state.scripts.push({ code: { files: ['file_late'] }, initialDelay: 3000, text: ['Here it is.'] });
  client.send({ type: 'text', text: 'Make a file' });
  await client.next('assistant.start');
  await client.next((e) => e.type === 'assistant.tool' && e.done);
  // "+" while the file is still on its way.
  claude.state.notes.push({ text: '<notes>\n- Asked for a file.\n</notes>' });
  client.send({ type: 'reset' });
  await client.next('reset');
  await client.next((e) => e.type === 'memory' && e.notes === '- Asked for a file.');
  await waitUntil(() => existsSync(storedFile("it's late (1).txt")));
  await sleep(150);
  assert.equal(client.queue.filter((e) => e.type === 'assistant.file').length, 0, 'it belongs to no reply on screen');
  assert.equal(existsSync(savedFile()), false, 'and the new conversation has nothing to save yet');

  // It can still be downloaded by its address: the name in the header follows the standard to the letter.
  const got = await request(`/files/file_late/${encodeURIComponent("it's late (1).txt")}`);
  assert.equal(got.status, 200);
  assert.equal(
    got.headers['content-disposition'],
    `attachment; filename="it's late (1).txt"; filename*=UTF-8''it%27s%20late%20%281%29.txt`,
  );
  assert.equal(got.raw.toString(), 'late');

  // And it is one of the files "Forget everything" deletes, here and at Anthropic.
  client.send({ type: 'memory.forget' });
  await client.next('reset');
  await waitUntil(() => !existsSync(storedFile("it's late (1).txt")));
  await waitUntil(() => claude.state.fileRequests.includes('DELETE file_late'));
  client.close();
});

test('"Forget everything" says so if a file could not be deleted', async () => {
  claude.state.files.set('file_open', { name: 'open.docx', type: DOCX, bytes: wordFile() });
  const client = await connectFresh();
  claude.state.scripts.push({ code: { files: ['file_open'] }, text: ['Done.'] });
  client.send({ type: 'text', text: 'Write it down' });
  const turn = await client.next('assistant.start');
  await client.next('assistant.file');
  await playThrough(client, turn.turnId);
  // In place of a file that another program holds open: something that cannot be deleted as a file.
  await rm(storedFile('open.docx'));
  mkdirSync(storedFile('open.docx'));

  client.send({ type: 'memory.forget' });
  await client.next('reset');
  const notice = await client.next((e) => e.type === 'notice' && /delete/.test(e.message));
  assert.match(
    notice.message,
    /^Couldn't delete "open\.docx" from .+files\. It may be open in another program: close it, then delete it there yourself\.$/,
  );
  assert.equal(notice.keep, true);
  // Everything else is gone, and so is Anthropic's copy.
  assert.equal(existsSync(path.join(dataDir, 'files.json')), false);
  assert.equal(existsSync(savedFile()), false);
  await waitUntil(() => claude.state.fileRequests.includes('DELETE file_open'));
  client.close();
  await rm(storedFile('open.docx'), { recursive: true, force: true });
});

test('with web search off, the code sandbox is asked for by name', async () => {
  const client = await connectClient({ webSearch: false });
  claude.state.scripts.push({ text: ['Okay.'] });
  await ask(client, 'Hello');
  const { body } = claude.state.requests.at(-1);
  assert.deepEqual(body.tools[0], { type: 'code_execution_20260521', name: 'code_execution' });
  assert.deepEqual(body.tools.slice(1).map((tool) => tool.name), ['get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening']);
  assert.match(body.system, /OUTPUT_DIR/);
  assert.doesNotMatch(body.system, /search the web/);
  client.close();
});

// ─────────────────── settings changed by asking ───────────────────

const VOICES = [
  { name: 'Maly', gender: 'female', category: 'Standard' },
  { name: 'Neary', gender: 'female', category: 'Standard' },
  { name: 'Bora', gender: 'male', category: 'Standard' },
  { name: 'My Voice', gender: 'male', category: 'Cloned', owned_by: 'user' },
];
const VOICES_LINE =
  "Voices to choose from: female: Maly, Neary; male: Bora; the user's own cloned voices: My Voice.";
const MODELS_LINE =
  'Models to choose from: opus (Claude Opus 5.5: the usual choice); sonnet (Claude Sonnet 5.5: faster and cheaper); haiku (Claude Haiku 5.5: the fastest and cheapest, for simple talk); fable (Claude Fable 5.2: the most capable; slower, and costs the most).';

/** The requests Claude accepted since `mark`, as their bodies. */
const askedSince = (mark) => claude.state.requests.slice(mark).map((r) => r.body);

/** The answers to Claude's tool calls that a request carries back. */
const toolAnswers = (body) => body.messages.at(-1).content.filter((block) => block.type === 'tool_result');

/** What is saved, once it can be read whole. */
function savedRecord() {
  try {
    return JSON.parse(readFileSync(savedFile(), 'utf8'));
  } catch {
    return null;
  }
}

test('the page learns which models there are, and the key check uses the one chosen', async () => {
  const config = await request('/api/config');
  assert.deepEqual(config.json.models, [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', about: 'the usual choice' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', about: 'faster and cheaper' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', about: 'the fastest and cheapest, for simple talk' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', about: 'the most capable; slower, and costs the most' },
  ]);
  assert.equal(config.json.defaults.model, '');
  assert.equal(config.json.server.model, 'claude-opus-5-5');

  const usual = await request('/api/check', { method: 'POST', body: {} });
  assert.equal(usual.json.claude.message, 'Connected. Using Claude Opus 5.5.');
  const chosen = await request('/api/check', { method: 'POST', body: { model: 'claude-sonnet-5-5' } });
  assert.equal(chosen.json.claude.message, 'Connected. Using Claude Sonnet 5.5.');
  const unknown = await request('/api/check', { method: 'POST', body: { model: 'gpt-9' } });
  assert.equal(unknown.json.claude.message, 'Connected. Using Claude Opus 5.5.');

  claude.state.modelTrouble.set('claude-fable-5-2', {
    status: 404,
    type: 'not_found_error',
    message: 'model: claude-fable-5-2',
  });
  const missing = await request('/api/check', { method: 'POST', body: { model: 'claude-fable-5-2' } });
  assert.equal(missing.json.claude.ok, false);
  assert.equal(
    missing.json.claude.message,
    'Claude model "claude-fable-5-2" was not found for your API key. Choose another model in Settings.',
  );
});

test('asked to change its voice, it does: what it says next is spoken in the new voice', async () => {
  kiri.state.voices = VOICES;
  const client = await connectClient();
  claude.state.scripts.push(
    { text: ['Sure.'], calls: [{ id: 'toolu_v1', name: 'set_voice', input: { voice: 'bora' } }] },
    { text: ['This is Bora. ', 'How do I sound?'] },
  );
  const asked = claude.state.requests.length;
  const spokenBefore = kiri.state.tts.length;
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Change your voice from Maly to Bora' });
  const turn = await client.next('assistant.start');

  // The page is told, so that it keeps the new voice and shows it in Settings…
  assert.deepEqual(await client.next('settings'), { type: 'settings', rev: 1, settings: { voice: 'Bora' } });
  // …and the reply says what was done.
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'set_voice',
    note: 'Voice: Bora',
  });
  await playThrough(client, turn.turnId);

  // Claude was given the tools, asked for the change, and was told it was made.
  const [first, second] = askedSince(asked);
  assert.equal(claude.state.requests.length, asked + 2);
  assert.match(first.system, /change two of your own settings/);
  assert.deepEqual(
    first.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening'],
  );
  assert.ok(first.tools.slice(1).every((tool) => tool.eager_input_streaming === true));
  assert.equal(first.tool_choice, undefined);
  assert.deepEqual(second.messages.at(-1), {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'toolu_v1',
        content: 'Your voice is now Bora (male). Everything you say from here on is spoken in it.',
      },
    ],
  });

  // What it wrote before the call was spoken at once, in the voice it had;
  // everything after it is in the new one.
  const spoken = kiri.state.tts.slice(spokenBefore);
  assert.deepEqual([spoken[0].input, spoken[0].voice], ['Sure.', 'Maly']);
  assert.ok(spoken.length >= 2);
  assert.ok(spoken.slice(1).every((t) => t.voice === 'Bora'));
  assert.equal(spoken.map((t) => t.input).join(' '), 'Sure. This is Bora. How do I sound?');
  // On screen the two parts do not run together.
  const written = client.since(mark, 'assistant.delta').map((e) => e.text);
  assert.equal(written.join(''), 'Sure. This is Bora. How do I sound?');

  // It stays that way.
  claude.state.scripts.push({ text: ['Still Bora.'] });
  await ask(client, 'Say something');
  assert.equal(kiri.state.tts.at(-1).voice, 'Bora');
  assert.equal(askedSince(asked).at(-1).messages.length, 5, 'the exchange with the tool call stays in the history');

  // Settings the page sent before it heard of the change do not undo it…
  client.send({ type: 'configure', keys: {}, rev: 0, settings: { voice: 'Maly', speed: 1.1 } });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Faster now.'] });
  await ask(client, 'And again');
  assert.deepEqual([kiri.state.tts.at(-1).voice, kiri.state.tts.at(-1).speed], ['Bora', 1.1]);
  // …while a voice picked in Settings after it is the user's own choice.
  client.send({ type: 'configure', keys: {}, rev: 1, settings: { voice: 'Neary' } });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Now Neary.'] });
  await ask(client, 'And once more');
  assert.equal(kiri.state.tts.at(-1).voice, 'Neary');
  client.close();
});

test('a voice that does not exist is not set, and Claude can look up the ones that do', async () => {
  kiri.state.voices = VOICES;
  const client = await connectClient();
  const listed = kiri.state.voiceRequests;
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_n', name: 'set_voice', input: { voice: 'Nita' } }] },
    { calls: [{ id: 'toolu_g', name: 'get_settings', input: {} }] },
    { text: ['I have no voice called Nita. ', 'There are Maly, Neary and Bora.'] },
  );
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  await ask(client, 'Change voice from Bora to Nita');

  const [, second, third] = askedSince(asked);
  assert.deepEqual(toolAnswers(second), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_n',
      content: `There is no voice called "Nita". ${VOICES_LINE} If one of these is clearly the voice the user meant, switch to it; otherwise tell them which voices there are.`,
      is_error: true,
    },
  ]);
  assert.deepEqual(toolAnswers(third), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_g',
      content: ['Voice now: Maly (female).', VOICES_LINE, 'Model now: Claude Opus 5.5.', MODELS_LINE].join('\n'),
    },
  ]);
  assert.equal(client.since(mark, 'settings').length, 0);
  assert.equal(client.since(mark, 'assistant.tool').length, 0, 'nothing changed, so nothing is listed');
  assert.equal(kiri.state.tts.at(-1).voice, 'Maly');
  assert.equal(kiri.state.voiceRequests, listed + 1, 'the voices are asked for once, then remembered for a while');

  // The voice it already has, a voice the user cloned, and input that is no name at all.
  claude.state.scripts.push(
    {
      calls: [
        { id: 'toolu_same', name: 'set_voice', input: { voice: ' MALY ' } },
        { id: 'toolu_none', name: 'set_voice', input: {} },
        { id: 'toolu_mine', name: 'set_voice', input: { voice: 'my voice' } },
      ],
    },
    { text: ['This is your own voice.'] },
  );
  await ask(client, 'Use my own voice');
  assert.deepEqual(toolAnswers(askedSince(asked).at(-1)), [
    { type: 'tool_result', tool_use_id: 'toolu_same', content: 'Your voice is already Maly (female).' },
    {
      type: 'tool_result',
      tool_use_id: 'toolu_none',
      content: 'Give the name of the voice to switch to, for example {"voice": "Bora"}.',
      is_error: true,
    },
    {
      type: 'tool_result',
      tool_use_id: 'toolu_mine',
      content: "Your voice is now My Voice (the user's own cloned voice). Everything you say from here on is spoken in it.",
    },
  ]);
  assert.deepEqual(client.since(mark, 'settings'), [{ type: 'settings', rev: 1, settings: { voice: 'My Voice' } }]);
  assert.equal(kiri.state.tts.at(-1).voice, 'My Voice');
  client.close();
});

test('when KiriTTS cannot list the voices, it says so instead of "no such voice", and the built-in ones still work', async () => {
  kiri.state.voices = [...VOICES, { name: 'Nita', gender: 'female', category: 'Standard' }];
  kiri.state.voicesDown = true;
  const client = await connectClient();
  const BUILT_IN = 'Voices to choose from: female: Bosba, Maly, Neary, Phanin, Theary; male: Arun, Bora, Borey, Chanda, Oudom, Rithy, Setha.';
  const NOT_LISTED =
    "KiriTTS could not be asked for the voices just now, so only the built-in ones are known. The user's account may have more, such as voices they cloned.";
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_d1', name: 'set_voice', input: { voice: 'Nita' } }] },
    { calls: [{ id: 'toolu_d2', name: 'get_settings', input: {} }] },
    { calls: [{ id: 'toolu_d3', name: 'set_voice', input: { voice: 'bora' } }] },
    { text: ['I could not check your voices just now. ', 'This is Bora.'] },
  );
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  await ask(client, 'Change voice from Maly to Nita');
  const [, second, third, fourth] = askedSince(asked);
  assert.deepEqual(toolAnswers(second), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_d1',
      content: `"Nita" is not one of the built-in voices. ${NOT_LISTED} ${BUILT_IN} If one of these is clearly the voice the user meant, switch to it; otherwise tell them that you could not check their voices just now, and that they can ask again in a moment.`,
      is_error: true,
    },
  ]);
  assert.deepEqual(toolAnswers(third), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_d2',
      content: ['Voice now: Maly (female).', BUILT_IN, NOT_LISTED, 'Model now: Claude Opus 5.5.', MODELS_LINE].join('\n'),
    },
  ]);
  assert.deepEqual(toolAnswers(fourth), [
    { type: 'tool_result', tool_use_id: 'toolu_d3', content: 'Your voice is now Bora (male). Everything you say from here on is spoken in it.' },
  ]);
  assert.deepEqual(client.since(mark, 'settings'), [{ type: 'settings', rev: 1, settings: { voice: 'Bora' } }]);
  assert.equal(kiri.state.tts.at(-1).voice, 'Bora');

  // A list that could not be had is not remembered: once KiriTTS answers again, the voice is found.
  kiri.state.voicesDown = false;
  claude.state.scripts.push({ calls: [{ id: 'toolu_d4', name: 'set_voice', input: { voice: 'Nita' } }] }, { text: ['This is Nita.'] });
  await ask(client, 'Try Nita again');
  assert.deepEqual(toolAnswers(askedSince(asked).at(-1)), [
    { type: 'tool_result', tool_use_id: 'toolu_d4', content: 'Your voice is now Nita (female). Everything you say from here on is spoken in it.' },
  ]);
  assert.equal(kiri.state.tts.at(-1).voice, 'Nita');
  client.close();
});

test('asked to switch models, it does: the rest of the reply already comes from the new model', async () => {
  const client = await connectClient();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_m1', name: 'set_model', input: { model: 'Sonnet' } }] },
    { text: ['Done. ', 'I am on Sonnet now.'] },
  );
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Switch from Opus to Sonnet' });
  const turn = await client.next('assistant.start');
  // Once the new model has begun to answer, the page is told.
  assert.deepEqual(await client.next('settings'), {
    type: 'settings',
    rev: 1,
    settings: { model: 'claude-sonnet-5-5' },
  });
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'set_model',
    note: 'Model: Claude Sonnet 5.5',
  });
  await playThrough(client, turn.turnId);

  const [first, second] = askedSince(asked);
  assert.equal(first.model, 'claude-opus-5-5');
  assert.equal(second.model, 'claude-sonnet-5-5');
  // Only the model differs: the conversation goes over as it is.
  assert.equal(second.system, first.system);
  assert.deepEqual(second.tools, first.tools);
  assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages);
  assert.deepEqual(toolAnswers(second), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_m1',
      content: 'Switched to Claude Sonnet 5.5. What you say next is already written by it.',
    },
  ]);

  // The next turn stays there. Asked for the model it has, nothing happens.
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_m2', name: 'set_model', input: { model: 'sonnet' } }] },
    { text: ['I am on Sonnet already.'] },
  );
  await ask(client, 'Switch to Sonnet');
  const [again, after] = askedSince(asked).slice(2);
  assert.deepEqual([again.model, after.model], ['claude-sonnet-5-5', 'claude-sonnet-5-5']);
  assert.deepEqual(toolAnswers(after), [
    { type: 'tool_result', tool_use_id: 'toolu_m2', content: 'You are already running on Claude Sonnet 5.5.' },
  ]);
  // A model that is not one of the choices is not tried.
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_m3', name: 'set_model', input: { model: 'gpt' } }] },
    { text: ['I can only use Claude models.'] },
  );
  await ask(client, 'Switch to GPT');
  assert.deepEqual(toolAnswers(askedSince(asked).at(-1)), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_m3',
      content: `There is no model called "gpt". ${MODELS_LINE}`,
      is_error: true,
    },
  ]);
  assert.equal(client.since(mark, 'settings').length, 1);
  assert.equal(claude.state.turnedDown.length, 0);
  client.close();
});

test('a model can be named by the word for it, by its full name or by its id', async () => {
  const client = await connectClient();
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_a', name: 'set_model', input: { model: 'Claude Haiku 5.5' } }] },
    { text: ['On Haiku.'] },
  );
  await ask(client, 'Use Claude Haiku 5.5');
  assert.equal(askedSince(asked).at(-1).model, 'claude-haiku-5-5');
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_b', name: 'set_model', input: { model: 'claude-opus-5-5' } }] },
    { text: ['On Opus.'] },
  );
  await ask(client, 'Back to Opus');
  assert.equal(askedSince(asked).at(-1).model, 'claude-opus-5-5');
  assert.deepEqual(toolAnswers(askedSince(asked).at(-1)), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_b',
      content: 'Switched to Claude Opus 5.5. What you say next is already written by it.',
    },
  ]);
  assert.deepEqual(
    client.since(mark, 'settings').map((e) => e.settings.model),
    ['claude-haiku-5-5', 'claude-opus-5-5'],
  );
  client.close();
});

test('a model that cannot be used is not switched to: Claude says so, on the model it had', async () => {
  const client = await connectClient();
  claude.state.modelTrouble.set('claude-fable-5-2', {
    status: 404,
    type: 'not_found_error',
    message: 'model: claude-fable-5-2',
  });
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_f', name: 'set_model', input: { model: 'fable' } }] },
    { text: ['I could not switch to Fable. ', 'I am still on Opus.'] },
  );
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  await ask(client, 'Use Fable');

  // Fable was tried once, with the conversation as it was.
  assert.equal(claude.state.turnedDown.length, 1);
  const tried = claude.state.turnedDown[0].body;
  assert.equal(tried.model, 'claude-fable-5-2');
  assert.match(toolAnswers(tried)[0].content, /^Switched to Claude Fable 5\.2\./);
  // Then the model it had went on, and was told the truth.
  const [first, second] = askedSince(asked);
  assert.equal(askedSince(asked).length, 2);
  assert.deepEqual([first.model, second.model], ['claude-opus-5-5', 'claude-opus-5-5']);
  assert.deepEqual(toolAnswers(second), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_f',
      is_error: true,
      content:
        'The switch to Claude Fable 5.2 did not work: Claude model "claude-fable-5-2" was not found for your API key. Choose another model in Settings. You are still running on Claude Opus 5.5.',
    },
  ]);
  assert.deepEqual(second.messages.slice(0, -1), tried.messages.slice(0, -1));

  // Nothing changed for the page, and no error is shown: Claude tells the user.
  assert.equal(client.since(mark, 'settings').length, 0);
  assert.equal(client.since(mark, 'assistant.tool').length, 0);
  assert.equal(client.since(mark, 'error').length, 0);
  assert.equal(
    client
      .since(mark, 'assistant.delta')
      .map((e) => e.text)
      .join(''),
    'I could not switch to Fable. I am still on Opus.',
  );
  claude.state.scripts.push({ text: ['Yes.'] });
  await ask(client, 'Are you still on Opus?');
  assert.equal(askedSince(asked).at(-1).model, 'claude-opus-5-5');
  client.close();
});

test('a model chosen in Settings takes the conversation over from the next message, or the choice goes back', async () => {
  // A new conversation simply starts on the chosen model.
  const fresh = await connectClient({ model: 'claude-sonnet-5-5' });
  claude.state.scripts.push({ text: ['Hi.'] });
  await ask(fresh, 'Hello');
  assert.equal(claude.state.requests.at(-1).body.model, 'claude-sonnet-5-5');
  fresh.close();

  const client = await connectClient();
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(client, 'Hi');
  const before = claude.state.requests.at(-1);
  assert.equal(before.body.model, 'claude-opus-5-5');
  assert.equal(before.body.fallbacks, 'default');
  assert.match(before.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);

  // A running conversation moves over, as it is.
  client.send({ type: 'configure', keys: {}, settings: { model: 'claude-haiku-5-5' } });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Still me.'] });
  let mark = client.queue.length;
  await ask(client, 'Are you there?');
  const moved = claude.state.requests.at(-1);
  assert.equal(moved.body.model, 'claude-haiku-5-5');
  assert.equal(moved.body.system, before.body.system);
  assert.deepEqual(moved.body.tools, before.body.tools);
  assert.deepEqual(moved.body.messages.slice(0, 1), before.body.messages);
  assert.equal(moved.body.messages.length, 3);
  // Claude Haiku 5.5 has no server-side fallback, so none is asked for.
  assert.equal(moved.body.fallbacks, undefined);
  assert.equal(moved.headers['anthropic-beta'], 'compact-2026-01-12');
  assert.equal(client.since(mark, 'settings').length, 0, 'the page chose it, so there is nothing to tell it');

  // A model this key can't use: the conversation goes on where it was, the
  // choice in Settings goes back, and the user is told why.
  claude.state.modelTrouble.set('claude-fable-5-2', {
    status: 403,
    type: 'permission_error',
    message: 'Your organization cannot use this model.',
  });
  client.send({ type: 'configure', keys: {}, settings: { model: 'claude-fable-5-2' } });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Here.'] });
  mark = client.queue.length;
  client.send({ type: 'text', text: 'And now?' });
  const turn = await client.next('assistant.start');
  assert.deepEqual(await client.next('settings'), {
    type: 'settings',
    rev: 1,
    settings: { model: 'claude-haiku-5-5' },
  });
  assert.deepEqual(await client.next('notice'), {
    type: 'notice',
    keep: true,
    turnId: turn.turnId,
    message:
      "Couldn't switch to Claude Fable 5.2. Your Anthropic API key can't use this: Your organization cannot use this model. Still using Claude Haiku 5.5.",
  });
  await playThrough(client, turn.turnId);
  assert.equal(claude.state.turnedDown.at(-1).body.model, 'claude-fable-5-2');
  assert.equal(claude.state.requests.at(-1).body.model, 'claude-haiku-5-5');
  assert.equal(client.since(mark, 'error').length, 0);
  assert.equal(
    client
      .since(mark, 'assistant.delta')
      .map((e) => e.text)
      .join(''),
    'Here.',
  );

  // It is not tried again by itself.
  claude.state.scripts.push({ text: ['Yes.'] });
  await ask(client, 'Still there?');
  assert.equal(claude.state.turnedDown.length, 1);
  assert.equal(claude.state.requests.at(-1).body.model, 'claude-haiku-5-5');
  client.close();
});

test('a saved conversation carries on with the model chosen now', async () => {
  const first = await connectFresh();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_s', name: 'set_model', input: { model: 'sonnet' } }] },
    { text: ['On Sonnet.'] },
  );
  await ask(first, 'Switch to Sonnet');
  await waitUntil(() => savedRecord()?.model === 'claude-sonnet-5-5');
  const saved = savedRecord();
  assert.equal(saved.claude.model, 'claude-sonnet-5-5');
  assert.deepEqual(
    saved.claude.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant'],
    'the call and its answer are saved with the conversation',
  );
  assert.equal(saved.transcript.at(-1).text, 'On Sonnet.');
  first.close();

  // The page kept the model it was told, and comes back with it.
  const second = await connectClient({ memory: true, model: 'claude-sonnet-5-5' });
  const history = await second.next('history');
  assert.equal(history.items.length, 2);
  claude.state.scripts.push({ text: ['Yes.'] });
  await ask(second, 'Still Sonnet?');
  const onSonnet = claude.state.requests.at(-1).body;
  assert.equal(onSonnet.model, 'claude-sonnet-5-5');
  assert.deepEqual(onSonnet.messages.slice(0, 4), saved.claude.messages);
  await waitUntil(() => savedRecord()?.claude.messages.length === 6);
  assert.equal(
    second.queue.some((e) => e.type === 'notice' && /changed by asking/.test(e.message)),
    false,
  );
  second.close();

  // A page with another choice (here: none, so the server's own model) takes
  // the same conversation on with that.
  const third = await connectClient({ memory: true });
  await third.next('history');
  claude.state.scripts.push({ text: ['Back on Opus.'] });
  await ask(third, 'And now?');
  const onOpus = claude.state.requests.at(-1).body;
  assert.equal(onOpus.model, 'claude-opus-5-5');
  assert.deepEqual(onOpus.messages.slice(0, 6), savedRecord().claude.messages.slice(0, 6));
  await waitUntil(() => savedRecord()?.model === 'claude-opus-5-5');
  third.close();

  // One whose choice can't be used keeps the conversation on the model it ran on.
  claude.state.modelTrouble.set('claude-fable-5-2', {
    status: 529,
    type: 'overloaded_error',
    message: 'Overloaded',
  });
  const fourth = await connectClient({ memory: true, model: 'claude-fable-5-2' });
  await fourth.next('history');
  claude.state.scripts.push({ text: ['Still Opus.'] });
  const mark = fourth.queue.length;
  await ask(fourth, 'Which model?');
  assert.equal(claude.state.requests.at(-1).body.model, 'claude-opus-5-5');
  assert.deepEqual(fourth.since(mark, 'settings'), [
    { type: 'settings', rev: 1, settings: { model: 'claude-opus-5-5' } },
  ]);
  assert.match(
    fourth.since(mark, 'notice')[0].message,
    /^Couldn't switch to Claude Fable 5\.2\. .*overloaded.* Still using Claude Opus 5\.5\.$/i,
  );
  await waitUntil(() => savedRecord()?.claude.messages.length === 10);
  assert.equal(savedRecord().model, 'claude-opus-5-5');
  fourth.close();
});

test('a reply that is stopped or fails after it changed the voice: the voice stays, and Claude is told', async () => {
  kiri.state.voices = VOICES;
  const client = await connectClient();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_v', name: 'set_voice', input: { voice: 'Bora' } }] },
    { text: ['This is Bora speaking. ', 'Let me tell you a long story. ', 'Once upon a time. ', 'The end.'], delay: 200 },
  );
  client.send({ type: 'text', text: 'Change your voice to Bora' });
  const turn = await client.next('assistant.start');
  await client.next('settings');
  // The user cuts in while the first sentence is playing.
  const audio = await client.next((e) => e.type === '#audio' && e.turnId === turn.turnId);
  client.send({ type: 'playback', event: 'segment', turnId: turn.turnId, segment: audio.segment });
  client.send({ type: 'interrupt' });
  await client.next('interrupted');

  claude.state.scripts.length = 0;
  claude.state.scripts.push({ text: ['Yes, this is Bora.'] });
  await ask(client, 'Is that the new voice?');
  const { body } = claude.state.requests.at(-1);
  // The stopped reply is in the history only as what was heard: its tool call is
  // gone, so a note says what it did.
  assert.deepEqual(body.messages.slice(0, 2), [
    { role: 'user', content: 'Change your voice to Bora' },
    { role: 'assistant', content: [{ type: 'text', text: 'This is Bora speaking.' }] },
  ]);
  assert.deepEqual(body.messages[2].content, [
    {
      type: 'text',
      text: '[Voice system note: the user interrupted your previous reply. They heard it only up to: "This is Bora speaking." Before it stopped, you had already changed your voice to Bora, and that still holds.]',
    },
    { type: 'text', text: 'Is that the new voice?' },
  ]);
  assert.equal(kiri.state.tts.at(-1).voice, 'Bora');
  client.close();

  // The same when the reply breaks off with an error.
  const other = await connectClient();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_w', name: 'set_voice', input: { voice: 'Neary' } }] },
    { text: ['This is Neary. ', 'And'], error: 'overloaded_error' },
  );
  other.send({ type: 'text', text: 'Change your voice to Neary' });
  const failed = await other.next('assistant.start');
  assert.match((await other.next('error')).message, /overloaded/);
  await playThrough(other, failed.turnId);
  claude.state.scripts.push({ text: ['Yes.'] });
  await ask(other, 'Did it work?');
  const after = claude.state.requests.at(-1).body;
  assert.deepEqual(after.messages[1].content, [{ type: 'text', text: 'This is Neary.' }]);
  assert.equal(
    after.messages[2].content[0].text,
    '[Voice system note: your previous reply stopped because of an error. Before it stopped, you had already changed your voice to Neary, and that still holds.]',
  );
  assert.equal(kiri.state.tts.at(-1).voice, 'Neary');
  other.close();
});

test('a switch of model that the user interrupts before the new model answers is not made', async () => {
  const client = await connectClient();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_m', name: 'set_model', input: { model: 'haiku' } }] },
    { headDelay: 1500, text: ['On Haiku.'] },
  );
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Switch to Haiku' });
  await client.next('assistant.start');
  // The new model has been asked, and has not begun to answer.
  await waitUntil(() => claude.state.requests.length === asked + 2);
  assert.equal(claude.state.requests.at(-1).body.model, 'claude-haiku-5-5');
  client.send({ type: 'interrupt' });
  await client.next('interrupted');

  claude.state.scripts.length = 0;
  claude.state.scripts.push({ text: ['Still on Opus.'] });
  await ask(client, 'Never mind');
  const { body } = claude.state.requests.at(-1);
  assert.equal(body.model, 'claude-opus-5-5');
  // Nothing happened, so there is nothing to tell: neither the page nor Claude.
  assert.equal(client.since(mark, 'settings').length, 0);
  assert.equal(client.since(mark, 'assistant.tool').length, 0);
  assert.deepEqual(body.messages, [
    { role: 'user', content: 'Switch to Haiku' },
    { role: 'user', content: 'Never mind' },
  ]);
  client.close();
});

test('words before a search or a tool call are spoken at once, not when the result is in', async () => {
  const client = await connectClient();
  // Claude writes a short line, then runs code. The line ends in a period with
  // nothing after it, which alone would not tell that the sentence is over.
  claude.state.scripts.push({ code: { say: 'One moment.', files: [], delay: 700 }, text: ['Here it is.'] });
  const spokenBefore = kiri.state.tts.length;
  client.send({ type: 'text', text: 'Make me a file' });
  const turn = await client.next('assistant.start');
  const started = Date.now();
  await waitUntil(() => kiri.state.tts.length > spokenBefore, 2000);
  assert.equal(kiri.state.tts[spokenBefore].input, 'One moment.');
  assert.ok(Date.now() - started < 600, 'spoken while the code was still running');
  await playThrough(client, turn.turnId);
  assert.equal(
    kiri.state.tts
      .slice(spokenBefore)
      .map((t) => t.input)
      .join(' '),
    'One moment. Here it is.',
  );
  assert.equal(
    client.queue
      .filter((e) => e.type === 'assistant.delta' && e.turnId === turn.turnId)
      .map((e) => e.text)
      .join(''),
    'One moment. Here it is.',
  );
  client.close();
});

// ─────────────────── the conversation itself, by asking ───────────────────

const NEW_CHAT_DONE =
  'Done. This conversation ends when your reply does: it is then cleared from the screen, and what the user says next begins a new one.';
const QUIET_DONE =
  'Done. From now on you hear nothing the user says until they call you with a wake phrase: "Hey Kiri", "Kiri talk" or "Let\'s start". What they type is still answered. Confirm in one short sentence, and say nothing more. Do not say a wake phrase yourself: the microphone would hear it from you.';
const QUIET = { type: 'wake', on: false, quiet: true, chime: true };

test('asked for a new chat, it says so; when that reply has ended the conversation is cleared, and a new one begins', async () => {
  const client = await connectFresh();
  claude.state.scripts.push({ text: ['Hello Dara.'] });
  await ask(client, 'Call me Dara.');
  await waitUntil(() => existsSync(savedFile()));

  const asked = claude.state.requests.length;
  const noted = claude.state.noteRequests.length;
  claude.state.notes.push({ text: '<notes>\n- The user is called Dara.\n</notes>' });
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_n1', name: 'start_new_conversation', input: {} }] },
    { text: ['Okay, a new chat it is.'] },
  );
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Start a new chat' });
  const turn = await client.next('assistant.start');
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'start_new_conversation',
    note: 'New conversation',
  });
  await playThrough(client, turn.turnId);

  // Only now, with the reply heard to its end, is the screen cleared: once.
  assert.deepEqual(await client.next('reset'), { type: 'reset' });
  assert.deepEqual(await client.next('notice'), { type: 'notice', message: 'New conversation started.' });
  const order = client.queue.slice(mark).map((e) => e.type);
  assert.ok(order.indexOf('turn.end') >= 0 && order.indexOf('turn.end') < order.indexOf('reset'));
  assert.equal(client.since(mark, 'reset').length, 1);
  assert.equal(kiri.state.tts.at(-1).input, 'Okay, a new chat it is.');

  // Claude was given the tools, made the call, and was told what happens.
  const [first, second] = askedSince(asked);
  assert.match(first.system, /start a new one, and stop listening/);
  assert.ok(first.tools.some((tool) => tool.name === 'start_new_conversation'));
  assert.deepEqual(toolAnswers(second), [
    {
      type: 'tool_result',
      tool_use_id: 'toolu_n1',
      content: `${NEW_CHAT_DONE} Your notes about the user are kept, and what matters from this conversation is added to them. Confirm in one short sentence, and say nothing more.`,
    },
  ]);

  // Nothing of it is saved any more. What mattered in it goes into the notes,
  // and the next thing said begins a conversation with no history.
  await waitUntil(() => !existsSync(savedFile()));
  claude.state.scripts.push({ text: ['Hello again, Dara.'] });
  await ask(client, 'Hello?');
  assert.equal(claude.state.noteRequests.length, noted + 1);
  const given = claude.state.noteRequests.at(-1).body.messages[0].content.map((block) => block.text).join('\n');
  assert.match(given, /User: Call me Dara\.\nJarvis: Hello Dara\.\nUser: Start a new chat\nJarvis: Okay, a new chat it is\./);
  const body = claude.state.requests.at(-1).body;
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hello?' }]);
  assert.match(body.system, /- The user is called Dara\./);
  await waitUntil(() => savedRecord()?.transcript.length === 2);
  assert.deepEqual(savedRecord().transcript.map((entry) => entry.text), ['Hello?', 'Hello again, Dara.']);
  client.close();
});

test('the new conversation begins however the reply that confirms it ends: stopped, overtaken by what the user says next, or by the + button', async () => {
  const client = await connectClient();
  let asked;
  let turn;
  /** Asks for a new conversation, and returns once Claude has begun to confirm it, slowly. */
  const askForNew = async (words) => {
    claude.state.scripts.push(
      { calls: [{ id: 'toolu_n2', name: 'start_new_conversation', input: {} }] },
      { text: ['Sure. ', 'A new conversation ', 'starts ', 'right now.'], delay: 300 },
    );
    asked = claude.state.requests.length;
    client.send({ type: 'text', text: words });
    turn = await client.next('assistant.start');
    await client.next('assistant.tool');
    await waitUntil(() => claude.state.requests.length === asked + 2);
  };
  const interrupted = (e) => e.type === 'interrupted' && e.turnId === turn.turnId;

  claude.state.scripts.push({ text: ['Noted.'] });
  await ask(client, 'Remember the number 42');

  // Stopped (Esc) before it was through. Without memory, there are no notes to speak of.
  await askForNew('New session please');
  assert.deepEqual(toolAnswers(askedSince(asked)[1])[0].content, `${NEW_CHAT_DONE} Confirm in one short sentence, and say nothing more.`);
  let mark = client.queue.length;
  client.send({ type: 'interrupt' });
  await client.next(interrupted);
  assert.deepEqual(await client.next('reset'), { type: 'reset' });
  assert.deepEqual(await client.next('notice'), { type: 'notice', message: 'New conversation started.' });
  claude.state.scripts.push({ text: ['Which number?'] });
  await ask(client, 'What number did I say?');
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [{ role: 'user', content: 'What number did I say?' }]);

  // Overtaken by the next thing the user types: that already belongs to the new conversation.
  await askForNew('Start over');
  mark = client.queue.length;
  claude.state.scripts.push({ text: ['A fresh start.'] });
  client.send({ type: 'text', text: 'Hello there' });
  await client.next(interrupted);
  await playThrough(client, (await client.next('assistant.start')).turnId);
  const told = client.queue.slice(mark).map((e) => e.type);
  assert.deepEqual(
    told.filter((type) => ['interrupted', 'reset', 'user.final'].includes(type)),
    ['interrupted', 'reset', 'user.final'],
  );
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [{ role: 'user', content: 'Hello there' }]);

  // Overtaken by the + button, which does the same: the conversation is cleared once.
  await askForNew('New chat');
  mark = client.queue.length;
  client.send({ type: 'reset' });
  await client.next('reset');
  await sleep(250);
  assert.equal(client.since(mark, 'reset').length, 1);
  assert.equal(client.since(mark, 'notice').length, 0);
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(client, 'Anyone there?');
  assert.deepEqual(claude.state.requests.at(-1).body.messages, [{ role: 'user', content: 'Anyone there?' }]);
  client.close();
});

test('told to stop answering, it takes nothing it hears until it is called again, also when it is set to answer whenever the user speaks', async () => {
  const client = await connectClient(); // "Whenever I speak"
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  // The wake phrases are among the words the recognizer expects, in this mode too.
  const update = kiri.state.sttMessages.findLast((m) => m.type === 'transcription_session.update');
  assert.deepEqual(update.session.input_audio_transcription.custom_vocabulary, ['Jarvis', 'Hey Kiri', 'Kiri talk', "Let's start"]);

  // It answers whatever it hears.
  claude.state.scripts.push({ text: ['It is sunny.'] });
  kiri.say('What is the weather today?');
  await playThrough(client, (await client.next('assistant.start')).turnId);

  // "Stop answering me."
  claude.state.scripts.push({ calls: [{ id: 'toolu_q1', name: 'stop_listening', input: {} }] }, { text: ['Okay, I will keep quiet.'] });
  let asked = claude.state.requests.length;
  kiri.say('Stop answering me');
  const turn = await client.next('assistant.start');
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'stop_listening',
    note: 'Stopped listening',
  });
  await playThrough(client, turn.turnId);
  // When the reply has ended, the page is told, with a chime.
  assert.deepEqual(await client.next('wake'), QUIET);
  assert.deepEqual(toolAnswers(askedSince(asked)[1]), [{ type: 'tool_result', tool_use_id: 'toolu_q1', content: QUIET_DONE }]);

  // Nothing it hears is answered now…
  asked = claude.state.requests.length;
  kiri.say('So anyway, as I was telling you yesterday');
  assert.equal((await client.next('user.ignored')).text, 'So anyway, as I was telling you yesterday');
  // …also long after the time in which a follow-up needs no phrase (1.5 s in this test).
  await sleep(1800);
  kiri.say('Are you still there?');
  assert.equal((await client.next('user.ignored')).text, 'Are you still there?');
  assert.equal(claude.state.requests.length, asked);

  // What is typed is still answered, and it stays quiet afterwards.
  claude.state.scripts.push({ text: ['Typed reply.'] });
  await ask(client, 'A typed question');
  kiri.say('And a spoken one right after');
  assert.equal((await client.next('user.ignored')).text, 'And a spoken one right after');
  assert.equal(claude.state.requests.length, asked + 1);

  // While it speaks, talking does not interrupt it either…
  claude.state.scripts.push({ text: ['One. ', 'Two. ', 'Three. ', 'Four. ', 'Five. ', 'Six.'], delay: 250 });
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Count to six' });
  const counting = await client.next('assistant.start');
  await client.next((e) => e.type === '#audio' && e.turnId === counting.turnId);
  kiri.say('I am talking to somebody else now');
  assert.equal((await client.next('user.ignored')).text, 'I am talking to somebody else now');
  assert.equal(client.since(mark, 'interrupted').length, 0);
  // …unless it is called. That ends the quiet: it listens as it is set up to.
  claude.state.scripts.push({ text: ['Yes?'] });
  kiri.say('Hey Kiri, wait a moment');
  const cut = await client.next((e) => e.type === 'interrupted' && e.turnId === counting.turnId);
  assert.equal(cut.reason, 'barge-in');
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true });
  assert.equal((await client.next('user.final')).text, 'Hey Kiri, wait a moment');
  await playThrough(client, (await client.next('assistant.start')).turnId);

  await sleep(1800);
  const after = client.queue.length;
  claude.state.scripts.push({ text: ['Still here.'] });
  kiri.say('And now without the phrase?');
  assert.equal((await client.next('user.final')).text, 'And now without the phrase?');
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.equal(client.since(after, 'user.ignored').length, 0);
  assert.equal(client.since(after, 'wake').length, 0);
  client.close();
});

test('with wake phrases on, "stop answering" ends the time for follow-ups at once; the phrase brings it back as usual', async () => {
  const client = await connectClient({ activation: 'wake' });
  client.send({ type: 'listen', on: true });
  await client.next('listening');

  claude.state.scripts.push({ calls: [{ id: 'toolu_q2', name: 'stop_listening', input: {} }] }, { text: ['Okay.'] });
  kiri.say('Hey Kiri, stop answering me');
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true });
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.deepEqual(await client.next('wake'), QUIET);

  // No follow-up without the phrase, though the reply has only just ended.
  const asked = claude.state.requests.length;
  kiri.say('What is the weather today?');
  assert.equal((await client.next('user.ignored')).text, 'What is the weather today?');
  assert.equal(claude.state.requests.length, asked);

  // The phrase alone wakes it, with the chime, and then things are as they always were.
  kiri.say('Hey Kiri');
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true, chime: true });
  claude.state.scripts.push({ text: ['It is sunny.'] });
  kiri.say('What is the weather today?');
  assert.equal((await client.next('user.final')).text, 'What is the weather today?');
  await playThrough(client, (await client.next('assistant.start')).turnId);
  // After a quiet while it sleeps, because it is set up so, not because it was told to keep quiet.
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: false });
  client.close();
});

test('where there is nothing to stop, "stop listening" changes nothing, and Claude is told why', async () => {
  const client = await connectClient();
  const answer = async (words) => {
    claude.state.scripts.push({ calls: [{ id: 'toolu_q3', name: 'stop_listening', input: {} }] }, { text: ['There is nothing to stop.'] });
    const asked = claude.state.requests.length;
    await ask(client, words);
    return toolAnswers(askedSince(asked)[1])[0];
  };

  // The microphone is off.
  assert.deepEqual(await answer('Stop listening to me'), {
    type: 'tool_result',
    tool_use_id: 'toolu_q3',
    content:
      'Nothing was changed: the microphone is off, so you do not hear the user now. It stays off until they press Start. Tell them so in one short sentence.',
  });

  // Push-to-talk: it hears only while the key is held.
  client.send({ type: 'configure', settings: { inputMode: 'ptt' }, keys: {} });
  await client.next('configured');
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  assert.deepEqual(await answer('Stop answering me'), {
    type: 'tool_result',
    tool_use_id: 'toolu_q3',
    content:
      'Nothing was changed: the user talks to you by holding a key down, so you hear them only while they hold it. Tell them so in one short sentence.',
  });
  client.send({ type: 'ptt', down: true });
  client.send({ type: 'ptt', down: false });
  claude.state.scripts.push({ text: ['I hear you.'] });
  kiri.say('Held the key and said this');
  assert.equal((await client.next('user.final')).text, 'Held the key and said this');
  await playThrough(client, (await client.next('assistant.start')).turnId);
  assert.equal(client.queue.filter((e) => e.type === 'wake' || e.type === 'user.ignored').length, 0);
  client.close();
});

test('pressing Start again, or setting anew how it listens, also ends the quiet', async () => {
  const client = await connectClient();
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  const hush = async () => {
    claude.state.scripts.push({ calls: [{ id: 'toolu_q4', name: 'stop_listening', input: {} }] }, { text: ['Okay.'] });
    client.send({ type: 'text', text: 'Stop answering me' });
    await playThrough(client, (await client.next('assistant.start')).turnId);
    assert.deepEqual(await client.next('wake'), QUIET);
    kiri.say('This is not meant for you');
    assert.equal((await client.next('user.ignored')).text, 'This is not meant for you');
  };

  // Stop and Start: asking to be heard.
  await hush();
  client.send({ type: 'listen', on: false });
  await client.next((e) => e.type === 'listening' && e.on === false);
  client.send({ type: 'listen', on: true });
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true });
  await client.next((e) => e.type === 'listening' && e.on === true);
  claude.state.scripts.push({ text: ['Loud and clear.'] });
  kiri.say('Can you hear me now?');
  assert.equal((await client.next('user.final')).text, 'Can you hear me now?');
  await playThrough(client, (await client.next('assistant.start')).turnId);

  // Another way of listening chosen in Settings: from then on that decides.
  await hush();
  client.send({ type: 'configure', settings: { activation: 'wake' }, keys: {} });
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: false });
  await client.next('configured');
  client.close();
});

// ─────────────────────── skills and background jobs ───────────────────────
// A skill is a small file in the skills folder; using one starts a job, which
// here is a stand-in for Claude Code (test-support/fake-claude.mjs).

/** Writes a skill down, the way the user does: one small file in the skills folder. `uses`: a service it works with. */
function addSkill(name = 'short-video', title = 'Short science video', uses = '') {
  writeFileSync(
    path.join(skillsDir(), `${name}.md`),
    [
      '---',
      `name: ${name}`,
      `title: ${title}`,
      `folder: ${workDir()}`,
      'when: The user asks you to create a short video.',
      'ask: The question the video should answer.',
      ...(uses ? [`uses: ${uses}`] : []),
      '---',
      'Make the full video package, as CLAUDE.md in this folder describes.',
    ].join('\n'),
  );
}

/** What the stand-in for Claude Code does when a job starts it: one plan, or one per run. */
function planJobs(plans) {
  writeFileSync(planFile(), JSON.stringify(plans));
  rmSync(`${planFile()}.count`, { force: true });
  rmSync(`${planFile()}.calls.jsonl`, { force: true });
}

/** How Claude Code was started, run by run. */
const jobRuns = () =>
  existsSync(`${planFile()}.calls.jsonl`)
    ? readFileSync(`${planFile()}.calls.jsonl`, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];

/** Waits until an event that matches has reached this page since `mark`, whatever was read meanwhile. */
async function arrived(client, mark, match, timeout = 15_000) {
  let found;
  await waitUntil(() => (found = client.queue.slice(mark).find(match)), timeout);
  return found;
}

const jobIn = (status) => (e) => e.type === 'job' && e.job.status === status;
const newsTurn = (e) => e.type === 'assistant.start' && e.news === true;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('asked to make a short video, it starts a job with that skill; when the job is done the app says so, and Claude is told', async () => {
  addSkill();
  planJobs({
    steps: [{ text: 'Writing the script.' }, { sleep: 400 }, { write: 'ice/ice_explained.mp4' }, { write: 'ice/YOUTUBE.md' }],
    result: {
      status: 'done',
      say: 'Your video about why ice floats is ready.',
      details: 'Long video 1:32.',
      files: ['ice/ice_explained.mp4', 'ice/YOUTUBE.md', '../plan.json'],
    },
  });
  const client = await connectClient();
  // The page learns which skills there are.
  assert.deepEqual((await client.next('jobs')).skills, [{ name: 'short-video', title: 'Short science video', ready: true }]);

  claude.state.scripts.push(
    {
      calls: [
        { id: 'toolu_j1', name: 'start_job', input: { skill: 'short-video', request: 'Why does ice float?', language: 'English' } },
      ],
    },
    { text: ['It has started. ', 'I will tell you when it is ready.'] },
  );
  const asked = claude.state.requests.length;
  const mark = client.queue.length;
  client.send({ type: 'text', text: 'Make a short video about why ice floats' });
  const turn = await client.next('assistant.start');
  const working = await client.next(jobIn('working'));
  const id = working.job.id;
  assert.deepEqual(
    [working.job.skill, working.job.title, working.job.request, working.job.canAnswer],
    ['short-video', 'Short science video', 'Why does ice float?', false],
  );
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'start_job',
    note: 'Job started: Short science video',
  });
  await playThrough(client, turn.turnId);

  // Claude was told about the skill, was given the tools for jobs, and learned that the job started.
  const [first, second] = askedSince(asked);
  assert.match(first.system, /You can have things made on the user's computer with their skills/);
  assert.ok(
    first.system.includes(
      '\n  Skill: short-video (Short science video). Use it when: The user asks you to create a short video. It needs: The question the video should answer.\n',
    ),
  );
  assert.deepEqual(
    first.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening', 'start_job', 'get_jobs', 'answer_job', 'stop_job'],
  );
  assert.ok(first.tools.slice(1).every((tool) => tool.eager_input_streaming === true));
  assert.equal(
    toolAnswers(second)[0].content,
    `Started: the job ${id} (Short science video: "Why does ice float?"). It works in the background now, and that can take a long time. A voice system note tells you when it has finished or needs the user's answer. The user can follow it on the screen.`,
  );

  // When the job is done, the app says so itself: in the voice, and without asking Claude.
  const news = await client.next(newsTurn, 15_000);
  await playThrough(client, news.turnId);
  const said = client.queue.filter((e) => e.type === 'assistant.delta' && e.turnId === news.turnId).map((e) => e.text);
  assert.equal(said.join(''), 'Your video about why ice floats is ready.');
  assert.equal(kiri.state.tts.at(-1).input, 'Your video about why ice floats is ready.');
  assert.equal(claude.state.requests.length, asked + 2, 'reading the news out is not a request to Claude');
  const done = await arrived(client, mark, jobIn('done'));
  assert.deepEqual(
    [done.job.say, done.job.details, done.job.canAnswer],
    ['Your video about why ice floats is ready.', 'Long video 1:32.', true],
  );
  // Only files inside the job's folder are offered.
  assert.deepEqual(
    done.job.files.map((file) => [file.index, file.name, file.path]),
    [
      [0, 'ice_explained.mp4', 'ice/ice_explained.mp4'],
      [1, 'YOUTUBE.md', 'ice/YOUTUBE.md'],
    ],
  );
  // What it was doing showed on the way.
  assert.ok(client.queue.slice(mark).some((e) => e.type === 'job' && e.job.step === 'Writing the script.'));

  // Claude Code was started in the skill's folder with the request, and without the app's API keys.
  const [run] = jobRuns();
  assert.equal(path.basename(run.cwd), 'work');
  assert.match(run.prompt, /The skill: Short science video\nMake the full video package, as CLAUDE\.md in this folder describes\./);
  assert.match(run.prompt, /"""\nWhy does ice float\?\n"""/);
  assert.match(run.prompt, /reads aloud to the user, in English\./);
  assert.deepEqual(run.args.slice(0, 8), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--permission-prompts', 'none']);
  assert.deepEqual(run.passedOn, []);

  // Claude learns of it with the user's next words, once.
  claude.state.scripts.push({ text: ['You are welcome.'] });
  await ask(client, 'Thanks');
  assert.deepEqual(claude.state.requests.at(-1).body.messages.at(-1).content, [
    {
      type: 'text',
      text: `[Voice system note: the job ${id} (Short science video: "Why does ice float?") has finished. It said: Your video about why ice floats is ready. Its files are on the user's screen: ice_explained.mp4, YOUTUBE.md. The app has already read this out to the user, so do not repeat it unless they ask.]`,
    },
    { type: 'text', text: 'Thanks' },
  ]);
  claude.state.scripts.push({ text: ['Bye.'] });
  await ask(client, 'Bye');
  assert.equal(claude.state.requests.at(-1).body.messages.at(-1).content, 'Bye');

  // On the page: what cannot be opened is said, and a job can be taken off the screen.
  client.send({ type: 'job.open', id, file: 7 });
  assert.equal((await client.next('notice')).message, 'That file is no longer there.');
  client.send({ type: 'job.open', id: 'j999' });
  assert.match((await client.next('notice')).message, /^There is no job "j999"\./);
  client.send({ type: 'job.dismiss', id });
  assert.equal((await client.next((e) => e.type === 'job' && e.job.id === id)).job.hidden, true);
  const later = await connectClient();
  assert.ok(!(await later.next('jobs')).jobs.some((job) => job.id === id));
  later.close();
  client.close();
});

test('a job that stops for approval asks aloud; the answer is passed on, and the job carries on where it stopped', async () => {
  addSkill('ebook', 'Ebook (book video)');
  planJobs([
    {
      steps: [{ write: 'deep-work/00_outline.md' }],
      result: { status: 'needs_reply', say: 'The outline for Deep Work is ready. May I continue?', files: ['deep-work/00_outline.md'] },
      sessionId: 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb',
    },
    { steps: [{ sleep: 300 }], result: { status: 'done', say: 'The book video of Deep Work is finished.' } },
  ]);
  const client = await connectClient();
  const mark = client.queue.length;
  claude.state.scripts.push(
    {
      calls: [
        {
          id: 'toolu_e1',
          name: 'start_job',
          // By its title, as Claude may well write it.
          input: { skill: 'Ebook (book video)', request: 'Deep Work by Cal Newport, narrator Sophon', language: 'Khmer' },
        },
      ],
    },
    { text: ['Started.'] },
  );
  client.send({ type: 'text', text: 'Make an ebook of Deep Work by Cal Newport' });
  const turn = await client.next('assistant.start');
  await playThrough(client, turn.turnId);

  // It stops at the outline, and the app asks.
  const asking = await client.next(newsTurn, 15_000);
  await playThrough(client, asking.turnId);
  assert.equal(kiri.state.tts.at(-1).input, 'The outline for Deep Work is ready. May I continue?');
  const waiting = await arrived(client, mark, jobIn('waiting'));
  const id = waiting.job.id;
  assert.equal(waiting.job.canAnswer, true);
  assert.deepEqual(waiting.job.files.map((file) => file.path), ['deep-work/00_outline.md']);

  // The user answers out loud, and Claude passes it on.
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_e2', name: 'answer_job', input: { job: id, message: 'Approved, continue.' } }] },
    { text: ['I passed it on.'] },
  );
  const asked = claude.state.requests.length;
  client.send({ type: 'text', text: 'Yes, approved, continue' });
  const second = await client.next('assistant.start');
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: second.turnId,
    name: 'answer_job',
    note: 'Job continued: Ebook (book video)',
  });
  await playThrough(client, second.turnId);
  const [told, answered] = askedSince(asked);
  assert.equal(
    told.messages.at(-1).content[0].text,
    `[Voice system note: the job ${id} (Ebook (book video): "Deep Work by Cal Newport, narrator Sophon") has stopped, and waits for the user's approval or answer. It said: The outline for Deep Work is ready. May I continue? Its files are on the user's screen: 00_outline.md. The app has already read this out to the user, so do not repeat it unless they ask.]`,
  );
  assert.equal(
    toolAnswers(answered)[0].content,
    `Passed on. The job ${id} (Ebook (book video): "Deep Work by Cal Newport, narrator Sophon") is working again. A voice system note tells you when it has finished or needs another answer.`,
  );

  // The job carries on in the same Claude Code session, with the answer, and finishes.
  const finished = await client.next(newsTurn, 15_000);
  await playThrough(client, finished.turnId);
  assert.equal(kiri.state.tts.at(-1).input, 'The book video of Deep Work is finished.');
  let runs = jobRuns();
  assert.equal(runs.length, 2);
  assert.match(runs[0].prompt, /reads aloud to the user, in Khmer\./);
  assert.equal(runs[0].resume, '');
  assert.equal(runs[1].resume, 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb');
  assert.match(runs[1].prompt, /^The user's answer, as they said it to the voice assistant:\n"""\nApproved, continue\.\n"""/);

  // An answer typed on the job's card goes the same way; an empty one is turned down.
  client.send({ type: 'job.answer', id, message: '  ' });
  assert.equal((await client.next('notice')).message, 'Say what to tell the job.');
  const again = client.queue.length;
  client.send({ type: 'job.answer', id, message: 'Make the cover brighter.' });
  await arrived(client, again, jobIn('working'));
  const redone = await client.next(newsTurn, 15_000);
  await playThrough(client, redone.turnId);
  runs = jobRuns();
  assert.equal(runs.length, 3);
  assert.equal(runs[2].resume, 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb');
  assert.match(runs[2].prompt, /"""\nMake the cover brighter\.\n"""/);
  client.close();
});

test('Claude can say how a job is going and stop it; a second job has to wait its turn', async () => {
  addSkill();
  planJobs({ steps: [{ text: 'Rendering the video.' }, { child: true }], hang: true });
  const client = await connectClient();
  const mark = client.queue.length;
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_s1', name: 'start_job', input: { skill: 'short-video', request: 'Why is the sky blue?' } }] },
    { text: ['Started.'] },
  );
  await ask(client, 'Make a short video about why the sky is blue');
  const id = (await arrived(client, mark, jobIn('working'))).job.id;
  await arrived(client, mark, (e) => e.type === 'job' && e.job.step === 'Rendering the video.');
  await waitUntil(() => existsSync(`${planFile()}.child`), 10_000);
  const [run] = jobRuns();
  const helper = Number(readFileSync(`${planFile()}.child`, 'utf8')); // something Claude Code started, like a render
  assert.ok(isRunning(run.pid) && isRunning(helper));

  // Asked how it is going, Claude looks it up. Asked for another video meanwhile, it learns that one job works at a time.
  claude.state.scripts.push(
    {
      calls: [
        { id: 'toolu_s2', name: 'get_jobs', input: {} },
        { id: 'toolu_s3', name: 'start_job', input: { skill: 'short-video', request: 'Why do cats purr?' } },
        { id: 'toolu_s4', name: 'start_job', input: { skill: 'podcast', request: 'Anything' } },
      ],
    },
    { text: ['It is still rendering.'] },
  );
  let asked = claude.state.requests.length;
  await ask(client, 'How is it going? And make another one about cats');
  const [look, wait, unknown] = toolAnswers(askedSince(asked)[1]);
  assert.match(look.content, /^The skills:\n- short-video \(Short science video\)\. Use it when: [^\n]+\nThe jobs, newest first:\n/);
  assert.ok(
    look.content.includes(
      `- ${id} (Short science video: "Why is the sky blue?"): working, for less than a minute so far. Right now: Rendering the video.`,
    ),
  );
  assert.equal(wait.is_error, true);
  assert.equal(
    wait.content,
    `Another job is still working: ${id}, Short science video ("Why is the sky blue?"). Only one job works at a time, so this has to wait until that one has finished or is stopped.`,
  );
  assert.equal(unknown.is_error, true);
  assert.match(unknown.content, /^There is no skill called "podcast"\.\nThe skills:\n- short-video /);
  assert.equal(jobRuns().length, 1);

  // Asked to stop it, Claude does, and nothing of the job is left running.
  claude.state.scripts.push({ calls: [{ id: 'toolu_s5', name: 'stop_job', input: { job: id } }] }, { text: ['Stopped.'] });
  asked = claude.state.requests.length;
  const stopping = client.queue.length;
  client.send({ type: 'text', text: 'Stop that job' });
  const turn = await client.next('assistant.start');
  assert.deepEqual(await client.next('assistant.tool'), {
    type: 'assistant.tool',
    turnId: turn.turnId,
    name: 'stop_job',
    note: 'Job stopped: Short science video',
  });
  await playThrough(client, turn.turnId);
  assert.equal(
    toolAnswers(askedSince(asked)[1])[0].content,
    `Stopped: the job ${id} (Short science video: "Why is the sky blue?"). It can be continued later with answer_job, if the user asks.`,
  );
  const stopped = await arrived(client, stopping, jobIn('stopped'));
  assert.equal(stopped.job.canAnswer, true);
  await waitUntil(() => !isRunning(run.pid) && !isRunning(helper), 10_000);
  // The user asked for it, so it is not news.
  await sleep(200);
  assert.ok(!client.queue.slice(stopping).some(newsTurn));

  // A stopped job can be continued, and stopped again from its card.
  planJobs({ hang: true });
  const resumed = client.queue.length;
  client.send({ type: 'job.answer', id, message: 'Continue.' });
  await arrived(client, resumed, jobIn('working'));
  await waitUntil(() => jobRuns().length === 1, 10_000);
  const [next] = jobRuns();
  client.send({ type: 'job.stop', id });
  await arrived(client, resumed, jobIn('stopped'));
  await waitUntil(() => !isRunning(next.pid), 10_000);
  client.send({ type: 'job.stop', id });
  assert.equal((await client.next('notice')).message, 'That job is not working right now.');
  client.close();
});

test('a job goes on when the page is closed; news that nobody heard is told by Claude, or read out at the next Start', async () => {
  addSkill();
  planJobs({ steps: [{ sleep: 1500 }], result: { status: 'done', say: 'Your video about rainbows is ready.' } });
  const first = await connectClient();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_t1', name: 'start_job', input: { skill: 'short-video', request: 'How do rainbows form?' } }] },
    { text: ['Started.'] },
  );
  await ask(first, 'Make a short video about rainbows');
  first.close(); // the page is closed while the job works

  // A page opened later shows the job and learns when it is done. Nobody has used that page yet, so it stays quiet.
  const second = await connectClient();
  const listed = (await second.next('jobs')).jobs[0];
  assert.equal(listed.request, 'How do rainbows form?');
  if (listed.status !== 'done') await arrived(second, 0, (e) => jobIn('done')(e) && e.job.id === listed.id);
  await sleep(300);
  assert.ok(!second.queue.some((e) => e.type === 'assistant.start'), 'a page that was not used yet does not start talking');
  // So Claude gets the news with the user's next words, to pass on.
  claude.state.scripts.push({ text: ['Hello. By the way, your rainbow video is ready.'] });
  await ask(second, 'Hello');
  assert.equal(
    claude.state.requests.at(-1).body.messages.at(-1).content[0].text,
    `[Voice system note: the job ${listed.id} (Short science video: "How do rainbows form?") has finished. It said: Your video about rainbows is ready. The user has not heard this yet: tell them, briefly, along with your answer.]`,
  );
  // Told once: the app does not read it out afterwards as well.
  await sleep(200);
  assert.ok(!second.queue.some(newsTurn));

  // The same again, but now the user presses Start first: the app reads the news out.
  planJobs({ steps: [{ sleep: 1500 }], result: { status: 'done', say: 'Your video about thunder is ready.' } });
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_t2', name: 'start_job', input: { skill: 'short-video', request: 'What is thunder?' } }] },
    { text: ['Started.'] },
  );
  await ask(second, 'Now one about thunder');
  second.close();
  const third = await connectClient();
  const thunder = (await third.next('jobs')).jobs[0];
  assert.equal(thunder.request, 'What is thunder?');
  if (thunder.status !== 'done') await arrived(third, 0, (e) => jobIn('done')(e) && e.job.id === thunder.id);
  await sleep(200);
  assert.ok(!third.queue.some(newsTurn));
  third.send({ type: 'listen', on: true });
  const news = await third.next(newsTurn);
  await playThrough(third, news.turnId);
  assert.equal(kiri.state.tts.at(-1).input, 'Your video about thunder is ready.');
  third.send({ type: 'listen', on: false });
  third.close();
});

test('a saved conversation from before a skill was written down can use it once it is reopened', async () => {
  const first = await connectFresh();
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(first, 'Hi');
  await waitUntil(() => savedRecord()?.claude?.messages?.length === 2);
  const began = savedRecord().claude;
  assert.deepEqual(
    began.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening'],
  );
  first.close();
  await sleep(100);

  addSkill();
  const client = await connectClient({ memory: true });
  await client.next('history');
  claude.state.scripts.push({ text: ['Still here.'] });
  await ask(client, 'Are you there?');
  const { body } = claude.state.requests.at(-1);
  // It has the tools for jobs now, and its instructions list the skill.
  assert.deepEqual(
    body.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening', 'start_job', 'get_jobs', 'answer_job', 'stop_job'],
  );
  assert.match(body.system, /Skill: short-video \(Short science video\)\. Use it when: The user asks you to create a short video\./);
  // What was said is all there. (News of a job from an earlier test may stand in front of the first words.)
  assert.deepEqual(
    body.messages.slice(0, 2).map(({ role, content }) => [role, content.split('\n').at(-1)]),
    [
      ['user', 'Hi'],
      ['assistant', 'Hello.'],
    ],
  );
  assert.equal(client.queue.some((e) => e.type === 'notice' && /new conversation/.test(e.message)), false);
  await waitUntil(() => savedRecord()?.claude?.messages?.length === 4);
  assert.notEqual(savedRecord().claude.setup, began.setup);
  client.send({ type: 'memory.forget' });
  await client.next('reset');
  client.close();
});

test('how hard Claude thinks is a setting: it goes with each request and can change in the middle of a conversation', async () => {
  // The page's own choice wins over the server's (ASSISTANT_EFFORT is "low" in these tests).
  assert.equal((await request('/api/config')).json.defaults.effort, 'low');
  const client = await connectClient({ effort: 'high' });
  claude.state.scripts.push({ text: ['Here is the plan.'] });
  await ask(client, 'Plan my week');
  assert.deepEqual(claude.state.requests.at(-1).body.output_config, { effort: 'high' });

  // Changed in Settings: the next reply already thinks that hard, in the same conversation.
  client.send({ type: 'configure', settings: { effort: 'medium' }, keys: {} });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Sure.'] });
  await ask(client, 'Shorter, please');
  const { body } = claude.state.requests.at(-1);
  assert.deepEqual(body.output_config, { effort: 'medium' });
  assert.equal(body.messages.length, 3, 'the same conversation');
  assert.equal(client.queue.some((e) => e.type === 'notice'), false, 'nothing to tell the user about');

  // A word that is not a level changes nothing.
  client.send({ type: 'configure', settings: { effort: 'ultra' }, keys: {} });
  await client.next('configured');
  claude.state.scripts.push({ text: ['Okay.'] });
  await ask(client, 'Thanks');
  assert.deepEqual(claude.state.requests.at(-1).body.output_config, { effort: 'medium' });
  client.close();
});

test('the user\'s own instructions reach Claude whole, however long they are', async () => {
  const master = ['# Master Prompt: Personal AI Assistant', ...Array.from({ length: 220 }, (_, i) => `${i + 1}. Think it through and give me the complete answer.`), 'LAST LINE'].join('\n');
  assert.ok(master.length > 9000);
  const client = await connectClient({ persona: master });
  claude.state.scripts.push({ text: ['Understood.'] });
  await ask(client, 'Hello');
  const { system } = claude.state.requests.at(-1).body;
  assert.ok(system.includes(master));
  assert.ok(system.endsWith('LAST LINE'));
  client.close();
});

test('a page that was open while the app was updated is told to reload', async () => {
  const { build } = (await request('/api/config')).json.server;
  assert.match(build, /^[0-9a-f]{16}$/);
  assert.equal(build, appBuild);
  const send = async (client, extra) => {
    client.send({ type: 'configure', settings: { timeZone: 'Asia/Phnom_Penh', activation: 'always', memory: false }, keys: {}, ...extra });
    await client.next('configured');
    await sleep(100);
    return client.queue.filter((e) => e.type === 'notice');
  };
  // The page of this very app: nothing to say.
  const current = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await current.open();
  assert.deepEqual(await send(current, { build }), []);
  current.close();
  // A page that was loaded from an older version of the app.
  const old = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await old.open();
  const told = { type: 'notice', keep: true, message: 'The app was updated. Reload this page (F5) to finish the update.' };
  assert.deepEqual(await send(old, { build: '0123456789abcdef' }), [told]);
  // Said once, not with every change of a setting.
  assert.deepEqual(await send(old, { build: '0123456789abcdef' }), [told]);
  old.close();
  // A page from before pages said which version they are: it is an old page too.
  const older = new TestClient(`ws://127.0.0.1:${port}/ws`);
  await older.open();
  assert.deepEqual(await send(older, {}), [told]);
  assert.deepEqual(await send(older, {}), [told]);
  older.close();
});

test('a reply cut short after it started a job leaves the job running, and an interrupted announcement is told as such', async () => {
  addSkill();
  planJobs({ hang: true });
  const client = await connectClient();
  const mark = client.queue.length;
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_c1', name: 'start_job', input: { skill: 'short-video', request: 'Why is the sea salty?' } }] },
    { headDelay: 1500, text: ['Started.'] },
  );
  client.send({ type: 'text', text: 'Make a short video about why the sea is salty' });
  await client.next('assistant.start');
  const id = (await client.next(jobIn('working'))).job.id;
  await client.next('assistant.tool');
  // The user stops the reply before Claude has said anything. The job is not part of the reply: it goes on.
  client.send({ type: 'interrupt' });
  await client.next('interrupted');
  claude.state.scripts.length = 0;
  claude.state.scripts.push({ text: ['Yes, it is running.'] });
  await ask(client, 'Did it start?');
  assert.deepEqual(claude.state.requests.at(-1).body.messages.at(-1).content, [
    {
      type: 'text',
      text: `[Voice system note: the user interrupted before hearing your previous reply. Before it stopped, you had already started the job ${id} (Short science video: "Why is the sea salty?"), and that still holds.]`,
    },
    { type: 'text', text: 'Did it start?' },
  ]);
  await waitUntil(() => jobRuns().length === 1, 10_000);
  const [run] = jobRuns();
  assert.ok(isRunning(run.pid));
  client.send({ type: 'job.stop', id });
  await arrived(client, mark, jobIn('stopped'));
  await waitUntil(() => !isRunning(run.pid), 10_000);

  // It is continued and finishes. The user talks over the announcement after its first part.
  planJobs({
    result: { status: 'done', say: 'Your video about the sea is ready. It is ninety seconds long. The Short is ready as well.' },
  });
  client.send({ type: 'job.answer', id, message: 'Continue.' });
  const news = await client.next(newsTurn, 15_000);
  const audio = await client.next((e) => e.type === '#audio' && e.turnId === news.turnId);
  client.send({ type: 'playback', event: 'segment', turnId: news.turnId, segment: audio.segment });
  claude.state.scripts.push({ text: ['It is three o’clock.'] });
  const asked = claude.state.requests.length;
  client.send({ type: 'text', text: 'Wait, what time is it?' });
  assert.equal((await client.next('interrupted')).turnId, news.turnId);
  const turn = await client.next('assistant.start');
  await playThrough(client, turn.turnId);
  const [body] = askedSince(asked);
  // The announcement was the app's, not Claude's: no reply of Claude's is marked as interrupted.
  assert.deepEqual(body.messages.at(-1).content, [
    {
      type: 'text',
      text: `[Voice system note: the job ${id} (Short science video: "Why is the sea salty?") has finished. It said: Your video about the sea is ready. It is ninety seconds long. The Short is ready as well. The app was reading this out when the user interrupted it, so they may not have heard all of it.]`,
    },
    { type: 'text', text: 'Wait, what time is it?' },
  ]);
  assert.equal(body.messages.at(-2).content.at(-1).text, 'Yes, it is running.');
  client.close();
});

test('news of a job whose card the user has put away is not read out, and Claude is told that they saw it', async () => {
  addSkill();
  planJobs({ steps: [{ sleep: 800 }], result: { status: 'done', say: 'Your video about snow is ready.' } });
  const first = await connectClient();
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_s1', name: 'start_job', input: { skill: 'short-video', request: 'Why is snow white?' } }] },
    { text: ['Started.'] },
  );
  await ask(first, 'Make a short video about snow');
  first.close();

  // In a page that was not used yet, so that nothing was read out, the user sees the card and dismisses it.
  const second = await connectClient();
  const listed = (await second.next('jobs')).jobs[0];
  assert.equal(listed.request, 'Why is snow white?');
  if (listed.status !== 'done') await arrived(second, 0, (e) => jobIn('done')(e) && e.job.id === listed.id);
  const mark = second.queue.length;
  second.send({ type: 'job.dismiss', id: listed.id });
  await arrived(second, mark, (e) => e.type === 'job' && e.job.id === listed.id && e.job.hidden === true);

  // Pressing Start afterwards does not make the app read it out.
  second.send({ type: 'listen', on: true });
  await sleep(400);
  assert.ok(!second.queue.some(newsTurn), 'what the user has dealt with is not read out');
  second.send({ type: 'listen', on: false });

  // Claude still learns that it finished, and that there is no need to say so.
  claude.state.scripts.push({ text: ['Hello.'] });
  await ask(second, 'Hello');
  assert.equal(
    claude.state.requests.at(-1).body.messages.at(-1).content[0].text,
    `[Voice system note: the job ${listed.id} (Short science video: "Why is snow white?") has finished. It said: Your video about snow is ready. The user has seen this on the screen, so do not repeat it unless they ask.]`,
  );
  second.close();
});

test('news of a job is read out also while it keeps quiet, and it keeps quiet afterwards', async () => {
  addSkill();
  planJobs({ steps: [{ sleep: 2500 }], result: { status: 'done', say: 'Your video about rain is ready.' } });
  const client = await connectClient(); // "Whenever I speak"
  client.send({ type: 'listen', on: true });
  await client.next('listening');
  const reply = (e) => e.type === 'assistant.start' && !e.news;

  claude.state.scripts.push(
    { calls: [{ id: 'toolu_r1', name: 'start_job', input: { skill: 'short-video', request: 'Why does it rain?' } }] },
    { text: ['Started.'] },
  );
  kiri.say('Make a short video about rain');
  await playThrough(client, (await client.next(reply)).turnId);

  // "Stop answering me", while the job works.
  claude.state.scripts.push({ calls: [{ id: 'toolu_r2', name: 'stop_listening', input: {} }] }, { text: ['Okay.'] });
  kiri.say('Stop answering me');
  await playThrough(client, (await client.next(reply)).turnId);
  assert.deepEqual(await client.next('wake'), QUIET);
  const quietAt = client.queue.length;
  const asked = claude.state.requests.length;

  // The job finishes: the app says so aloud all the same, without asking Claude.
  const news = await client.next(newsTurn, 15_000);
  await playThrough(client, news.turnId);
  assert.equal(kiri.state.tts.at(-1).input, 'Your video about rain is ready.');
  assert.equal(claude.state.requests.length, asked);

  // It is as quiet as before: the news did not wake it.
  kiri.say('Did somebody call for me');
  assert.equal((await client.next('user.ignored')).text, 'Did somebody call for me');
  await sleep(300);
  assert.equal(client.since(quietAt, 'wake').length, 0);
  assert.equal(claude.state.requests.length, asked);

  // Called, it answers, and Claude then knows what the user was told.
  claude.state.scripts.push({ text: ['It is ready, yes.'] });
  kiri.say('Hey Kiri, what was that about?');
  assert.deepEqual(await client.next('wake'), { type: 'wake', on: true });
  await playThrough(client, (await client.next(reply)).turnId);
  assert.match(JSON.stringify(claude.state.requests.at(-1).body.messages), /Your video about rain is ready\./);
  client.close();
});

test('a job that a sign-in stopped says so aloud; Sign in on its card runs Claude Code’s own sign-in, and the job starts again', async () => {
  addSkill('short-video', 'Short science video', 'kiritts');
  planJobs([
    { servers: [{ name: 'kiritts', status: 'needs-auth' }], steps: [{ sleep: 8000 }], result: { status: 'done', say: 'Should not get here.' } },
    { login: { hang: true } }, // a sign-in page that the user leaves open
    { login: { sleep: 300 } }, // one that they approve
    { servers: [{ name: 'kiritts', status: 'connected' }], result: { status: 'done', say: 'Your video about water striders is ready.' } },
  ]);
  const client = await connectClient();
  claude.state.scripts.push(
    {
      calls: [
        { id: 'toolu_w1', name: 'start_job', input: { skill: 'short-video', request: 'Why can some insects stand on water?', language: 'Khmer' } },
      ],
    },
    { text: ['Started.'] },
  );
  const mark = client.queue.length;
  await ask(client, 'Make a short video about insects that stand on water');

  // KiriTTS is not signed in inside Claude Code: the job ends at once, and the app says what to do about it.
  const failed = await arrived(client, mark, jobIn('failed'));
  const id = failed.job.id;
  const notSignedIn =
    "The kiritts connection is not signed in inside Claude Code, so the job did not start. Press Sign in on the job's card on the screen, and approve in the browser page that opens. The job then starts again by itself.";
  assert.deepEqual([failed.job.error, failed.job.signIn, failed.job.signingIn, failed.job.canAnswer], [notSignedIn, 'kiritts', false, false]);
  const news = await arrived(client, mark, newsTurn);
  await playThrough(client, news.turnId);
  assert.equal(
    client.queue
      .filter((e) => e.type === 'assistant.delta' && e.turnId === news.turnId)
      .map((e) => e.text)
      .join(''),
    `Short science video: the job failed. ${notSignedIn}`,
  );

  // The user presses Sign in on the card. The card waits with them; a second press changes nothing.
  let pressed = client.queue.length;
  client.send({ type: 'job.signin', id });
  const open = await arrived(client, pressed, (e) => e.type === 'job' && e.job.id === id && e.job.signingIn === true);
  assert.deepEqual([open.job.status, open.job.signIn, open.job.canAnswer], ['failed', '', false]);
  assert.equal(open.job.step, 'The kiritts sign-in page opens in your browser. Approve there, and this job starts again by itself.');
  client.send({ type: 'job.signin', id });
  assert.equal(
    (await arrived(client, pressed, (e) => e.type === 'notice')).message,
    'The sign-in is already open: approve it in the browser page.',
  );
  await waitUntil(() => jobRuns().length === 2, 10_000);

  // Asked meanwhile, Claude sees where it stands, and that nothing else can start until that is done.
  claude.state.scripts.push(
    {
      calls: [
        { id: 'toolu_w2', name: 'get_jobs', input: {} },
        { id: 'toolu_w3', name: 'start_job', input: { skill: 'short-video', request: 'Why do cats purr?' } },
      ],
    },
    { text: ['It waits for your sign-in.'] },
  );
  const asked = claude.state.requests.length;
  await ask(client, 'How is the video going? And make one about cats');
  const [look, another] = toolAnswers(askedSince(asked)[1]);
  assert.ok(
    look.content.includes(
      `- ${id} (Short science video: "Why can some insects stand on water?"): waiting for the user to sign in. A service it works with was not signed in inside Claude Code. The user has opened the sign-in: once they approve in their browser, the job starts again by itself.`,
    ),
    look.content,
  );
  assert.equal(another.is_error, true);
  assert.match(another.content, new RegExp(`^A sign-in is open for the job ${id}, Short science video: it waits for the user to approve in their browser\\.`));

  // They close the page without approving, and cancel on the card: it is as it was.
  pressed = client.queue.length;
  client.send({ type: 'job.signin.cancel', id });
  const back = await arrived(client, pressed, (e) => e.type === 'job' && e.job.id === id && e.job.signingIn === false);
  assert.deepEqual([back.job.status, back.job.error, back.job.signIn], ['failed', notSignedIn, 'kiritts']);
  await waitUntil(() => !isRunning(jobRuns()[1].pid), 10_000);

  // They press Sign in again and approve: the job starts again by itself, and the app says when it is ready.
  pressed = client.queue.length;
  client.send({ type: 'job.signin', id });
  await arrived(client, pressed, (e) => e.type === 'job' && e.job.id === id && e.job.signingIn === true);
  const working = await arrived(client, pressed, jobIn('working'));
  assert.deepEqual([working.job.id, working.job.signIn, working.job.signingIn], [id, '', false]);
  const ready = await arrived(client, pressed, newsTurn, 20_000);
  await playThrough(client, ready.turnId);
  const done = await arrived(client, pressed, jobIn('done'));
  assert.deepEqual([done.job.id, done.job.say], [id, 'Your video about water striders is ready.']);

  // Claude Code was started four times: the job, the two sign-ins in the skill's folder, and the job again, told the same.
  const [first, left, approved, second] = jobRuns();
  for (const login of [left, approved]) {
    assert.deepEqual(login.args, ['mcp', 'login', 'kiritts']);
    assert.equal(path.basename(login.cwd), 'work');
    assert.deepEqual(login.passedOn, []);
    if (process.platform === 'win32') assert.equal(login.terminal, true);
  }
  assert.equal(second.prompt, first.prompt);
  assert.match(second.prompt, /"""\nWhy can some insects stand on water\?\n"""/);
  assert.equal(second.resume, '');
  client.close();
});

test('Settings shows how the skills’ services stand inside Claude Code, and signs in to one when asked, with no job waiting for it', async () => {
  addSkill('short-video', 'Short science video', 'kiritts');
  const statusFile = `${planFile()}.status.json`;
  rmSync(statusFile, { force: true }); // Claude Code says: not signed in
  planJobs([
    { login: { hang: true } }, // a sign-in page that the user leaves open
    { login: { sleep: 300, signsIn: true } }, // one that they approve
    { servers: [{ name: 'kiritts', status: 'connected' }], result: { status: 'done', say: 'Your video about tides is ready.' } },
  ]);
  const client = await connectClient();
  const shows = (status) => (e) => e.type === 'services' && e.services[0]?.status === status;
  const kiritts = (status, note = '', ok = false) => [{ name: 'kiritts', usedBy: ['Short science video'], status, note, ok }];

  // The user opens Settings: the page gets what is known at once (nothing yet), and then what Claude Code says.
  let mark = client.queue.length;
  client.send({ type: 'services.get' });
  assert.deepEqual((await arrived(client, mark, (e) => e.type === 'services')).services, kiritts('checking'));
  assert.deepEqual((await arrived(client, mark, shows('needs-auth'))).services, kiritts('needs-auth'));

  // Claude is told where that button is, so that it does not say the sign-in cannot be brought up.
  claude.state.scripts.push({ text: ['Open Settings. Under Skills, press Sign in.'] });
  let asked = claude.state.requests.length;
  await ask(client, 'How do I sign in to KiriTTS again?');
  assert.ok(
    askedSince(asked)[0].system.includes(
      "When a job says that such a service is not signed in, only the user can sign in, in their browser: with the Sign in button on that job's card, or at any time in Settings, under Skills. You cannot open the sign-in for them, so tell them where the button is.",
    ),
  );

  // They press Sign in. The row shows that it waits for them; a second press is answered in the row, not in a pop-up.
  mark = client.queue.length;
  client.send({ type: 'service.signin', name: 'kiritts' });
  const [waiting] = (await arrived(client, mark, shows('signing-in'))).services;
  assert.match(
    waiting.note,
    /^The kiritts sign-in page opens in your browser: approve there\. If no page opens, press Cancel sign-in, then open a terminal in the folder .+work and run: claude mcp login kiritts$/,
  );
  assert.deepEqual([{ ...waiting, note: '' }], kiritts('signing-in'));
  await waitUntil(() => jobRuns().length === 1, 10_000);
  client.send({ type: 'service.signin', name: 'kiritts' });
  assert.deepEqual(await arrived(client, mark, (e) => e.type === 'service.error'), {
    type: 'service.error',
    name: 'kiritts',
    message: 'The sign-in is already open: approve it in the browser page.',
  });
  assert.equal(client.since(mark, 'notice').length, 0);

  // A job asked for meanwhile is told why it cannot start.
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_t1', name: 'start_job', input: { skill: 'short-video', request: 'Why are there tides?' } }] },
    { text: ['A sign-in is open.'] },
  );
  asked = claude.state.requests.length;
  await ask(client, 'Make a short video about tides');
  const [refused] = toolAnswers(askedSince(asked)[1]);
  assert.equal(refused.is_error, true);
  assert.equal(
    refused.content,
    'A sign-in to kiritts is open: it waits for the user to approve in their browser. No job can start until that is done, or cancelled in Settings.',
  );

  // They cancel: it is as it was, with nothing more to say.
  mark = client.queue.length;
  client.send({ type: 'service.signin.cancel', name: 'kiritts' });
  assert.deepEqual((await arrived(client, mark, shows('needs-auth'))).services, kiritts('needs-auth'));
  await waitUntil(() => !isRunning(jobRuns()[0].pid), 10_000);

  // They press Sign in again and approve in the browser. Every page that has Settings open is told how it went.
  const other = await connectClient();
  other.send({ type: 'services.get' });
  await arrived(other, 0, shows('needs-auth'));
  const quietTab = await connectClient(); // a page that never opened Settings is told nothing of it
  const closedTab = await connectClient(); // nor is one that has closed Settings again
  closedTab.send({ type: 'services.get' });
  await arrived(closedTab, 0, shows('needs-auth'));
  closedTab.send({ type: 'services.stop' });
  closedTab.send({ type: 'memory.get' });
  await arrived(closedTab, 0, (e) => e.type === 'memory'); // messages are taken in the order sent: the server has seen the stop
  const closedMark = closedTab.queue.length;
  mark = client.queue.length;
  const otherMark = other.queue.length;
  client.send({ type: 'service.signin', name: 'kiritts' });
  const done = await arrived(client, mark, shows('ready'), 20_000);
  assert.deepEqual(done.services, kiritts('ready', 'Signed in to kiritts.', true));
  assert.ok(client.since(mark, 'services').some((e) => e.services[0].status === 'checking'), 'while Claude Code was asked, the row said so');
  assert.deepEqual((await arrived(other, otherMark, shows('ready'))).services, kiritts('ready', 'Signed in to kiritts.', true));
  assert.equal(quietTab.since(0, 'services').length, 0);
  assert.equal(closedTab.since(closedMark, 'services').length, 0);
  other.close();
  quietTab.close();
  closedTab.close();

  // Both sign-ins ran in the skill's folder, without the app's keys. No job was started by them.
  const logins = jobRuns();
  assert.equal(logins.length, 2);
  for (const login of logins) {
    assert.deepEqual(login.args, ['mcp', 'login', 'kiritts']);
    assert.equal(path.basename(login.cwd), 'work');
    assert.deepEqual(login.passedOn, []);
    if (process.platform === 'win32') assert.equal(login.terminal, true);
  }

  // A job that is asked for now works.
  claude.state.scripts.push(
    { calls: [{ id: 'toolu_t2', name: 'start_job', input: { skill: 'short-video', request: 'Why are there tides?' } }] },
    { text: ['Started.'] },
  );
  mark = client.queue.length;
  await ask(client, 'Now make the video about tides');
  assert.equal((await arrived(client, mark, jobIn('done'))).job.say, 'Your video about tides is ready.');
  rmSync(statusFile, { force: true });
  client.close();
});

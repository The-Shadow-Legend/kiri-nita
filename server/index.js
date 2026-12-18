// HTTP + WebSocket server: serves the web app, a few JSON endpoints, and one
// voice session per browser connection at /ws.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { WebSocketServer } from 'ws';
import { config, ROOT, isLoopbackHost } from './config.js';
import { VoiceSession, DEFAULT_SETTINGS, modelOptions, sanitizeSettings } from './session.js';
import { FALLBACK_VOICES, KiriError, listVoices, synthesizeSpeech } from './kiri.js';
import { ClaudeConversation, describeClaudeError, modelLabel } from './claude.js';
import { MemoryStore } from './memory.js';
import { FileStore } from './files.js';
import { JobManager } from './jobs.js';
import { STARTED_WITH } from './build.js';

const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_BODY_BYTES = 16 * 1024;
const DEBUG = /^(1|true|yes)$/i.test(process.env.ASSISTANT_DEBUG ?? '');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const stamp = () => new Date().toISOString().slice(11, 19);
const log = {
  info: (...args) => console.log(stamp(), ...args),
  warn: (...args) => console.warn(stamp(), 'warn:', ...args),
  error: (...args) => console.error(stamp(), 'error:', ...args),
  debug: (...args) => DEBUG && console.log(stamp(), 'debug:', ...args),
};

// ─────────────────────────────── security ───────────────────────────────

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostnameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return '';
  }
}

/**
 * Blocks other websites from using this server (and the API keys it holds)
 * through the user's browser: the request must come from this app's own page.
 * On a loopback bind the Host header must also be a loopback name, which stops
 * DNS-rebinding tricks.
 */
function isAllowedRequest(req) {
  const host = req.headers.host ?? '';
  if (isLoopbackHost(config.host) && !LOOPBACK_NAMES.has(hostnameOf(host))) return false;
  const origin = req.headers.origin;
  if (!origin) return true; // not a browser page (curl, scripts on this machine)
  if (config.allowedOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'microphone=(self)');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self' ws: wss:; media-src 'self' blob:; worker-src 'self' blob:; " +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
}

// ───────────────────────────────── http ─────────────────────────────────

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

function pickKey(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 400) : fallback;
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/config' && req.method === 'GET') {
    sendJson(res, 200, {
      defaults: { ...DEFAULT_SETTINGS },
      server: {
        hasKiriKey: Boolean(config.kiri.apiKey),
        hasClaudeKey: Boolean(config.claude.apiKey),
        model: config.claude.model,
        wakeSeconds: Math.round(config.assistant.wakeWindowMs / 1000),
        // The code this page belongs to. The page says it back, so that a page
        // left open across an update can be told to reload (see build.js).
        build: STARTED_WITH,
      },
      voices: FALLBACK_VOICES,
      models: modelOptions(),
    });
    return;
  }

  if (pathname === '/api/voices' && req.method === 'POST') {
    const body = await readJson(req);
    const apiKey = pickKey(body.kiriKey, config.kiri.apiKey);
    if (!apiKey) {
      sendJson(res, 200, { voices: FALLBACK_VOICES, live: false, error: 'No KiriTTS key yet.' });
      return;
    }
    try {
      const voices = await listVoices({ apiKey, baseUrl: config.kiri.baseUrl, signal: AbortSignal.timeout(15_000) });
      sendJson(res, 200, { voices: voices.length ? voices : FALLBACK_VOICES, live: voices.length > 0 });
    } catch (err) {
      const message = err instanceof KiriError ? err.message : `Could not load voices: ${err.message}`;
      sendJson(res, 200, { voices: FALLBACK_VOICES, live: false, error: message });
    }
    return;
  }

  if (pathname === '/api/preview' && req.method === 'POST') {
    const body = await readJson(req);
    const apiKey = pickKey(body.kiriKey, config.kiri.apiKey);
    if (!apiKey) {
      sendJson(res, 400, { error: 'Add your KiriTTS API key first.' });
      return;
    }
    const s = sanitizeSettings({ voice: body.voice, speed: body.speed, style: body.style });
    const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim().slice(0, 200) : 'Hello!';
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const upstream = await synthesizeSpeech({
        apiKey,
        baseUrl: config.kiri.baseUrl,
        text,
        voice: s.voice,
        speed: s.speed,
        instructions: s.style,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
      });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
      Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
    } catch (err) {
      if (abort.signal.aborted) return;
      const message = err instanceof KiriError ? err.message : `Could not preview the voice: ${err.message}`;
      sendJson(res, 502, { error: message });
    }
    return;
  }

  if (pathname === '/api/check' && req.method === 'POST') {
    const body = await readJson(req);
    const result = {};

    const kiriKey = pickKey(body.kiriKey, config.kiri.apiKey);
    if (!kiriKey) {
      result.kiri = { ok: false, message: 'No KiriTTS key yet.' };
    } else {
      try {
        const voices = await listVoices({ apiKey: kiriKey, baseUrl: config.kiri.baseUrl, signal: AbortSignal.timeout(15_000) });
        result.kiri = { ok: true, message: `Connected. ${voices.length} voices available.` };
      } catch (err) {
        result.kiri = { ok: false, message: err instanceof KiriError ? err.message : `Could not reach KiriTTS: ${err.message}` };
      }
    }

    const claudeKey = pickKey(body.claudeKey, config.claude.apiKey);
    // The model chosen in Settings, if it is one of the choices; else the server's own.
    const model = sanitizeSettings({ model: body.model }).model || config.claude.model;
    try {
      const chat = new ClaudeConversation({ apiKey: claudeKey, model, maxTokens: 1, system: '' });
      await chat.check();
      result.claude = { ok: true, message: `Connected. Using ${modelLabel(model)}.` };
    } catch (err) {
      result.claude = { ok: false, message: describeClaudeError(err, model) };
    }
    sendJson(res, 200, result);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

/**
 * A file the assistant made: GET /files/<id>/<name>. Only what the file store
 * lists is served, always as a download, so a file is never run as a page of
 * this app, whatever it contains.
 */
async function serveFile(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  // Browsers say where a request comes from: only this app's own page, or the
  // address bar, may ask for a file.
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
    return;
  }
  const entry = await files.get(pathname.split('/')[2] ?? '');
  if (!entry) {
    res
      .writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      .end('This file is no longer on this computer.');
    return;
  }
  const plain = entry.name.replace(/[^\x20-\x7e]|["\\]/g, '_'); // for browsers that ignore filename*
  // The real name, in the form the header allows (RFC 8187): encodeURIComponent leaves ' ( ) * as they are.
  const exact = encodeURIComponent(entry.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': entry.size,
    'Content-Disposition': `attachment; filename="${plain}"; filename*=UTF-8''${exact}`,
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(files.pathOf(entry))
    .on('error', () => res.destroy())
    .pipe(res);
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    res.writeHead(400).end();
    return;
  }
  const file = path.resolve(PUBLIC_DIR, relative);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);
  let pathname;
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!isAllowedRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
    return;
  }
  try {
    if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
    else if (pathname.startsWith('/files/')) await serveFile(req, res, pathname);
    else await serveStatic(req, res, pathname);
  } catch (err) {
    if (!res.headersSent) sendJson(res, err.status ?? 500, { error: err.status ? err.message : 'Server error' });
    if (!err.status) log.error(err);
  }
});

// ─────────────────────────────── websocket ───────────────────────────────

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });

// One store for every tab: the saved conversation and the notes (see memory.js),
// and the files the assistant made (see files.js).
const memory = new MemoryStore(config.memory.dir);
const files = new FileStore(config.memory.dir);
// The background jobs that the user's skills start (see jobs.js).
const jobs = new JobManager({
  dataDir: config.memory.dir,
  command: config.jobs.command,
  permissionMode: config.jobs.permissionMode,
  model: config.jobs.model,
  useApiKey: config.jobs.useApiKey,
  log,
});
await jobs.load();

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    // fall through
  }
  if (pathname !== '/ws' || !isAllowedRequest(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  new VoiceSession(ws, { log, memory, files, jobs });
  log.debug('browser connected');
});

// Drop browsers that vanished without closing, so their KiriTTS realtime
// connection (a limited resource on most plans) is released.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);

// ──────────────────────────────── start ────────────────────────────────

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // no browser available; the URL is printed anyway
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log.error(`Port ${config.port} is already in use. Close the other app or set ASSISTANT_PORT=... in .env.`);
  } else {
    log.error(err);
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const shownHost = isLoopbackHost(config.host) || config.host === '0.0.0.0' ? 'localhost' : config.host;
  const url = `http://${shownHost}:${server.address().port}`;
  const keyStatus = (has) => (has ? 'set in .env' : 'not set (paste it in the app: Settings → API keys)');
  console.log('');
  console.log('  Voice assistant is running');
  console.log(`  Open ${url} in Chrome or Edge`);
  console.log('');
  console.log(`  KiriTTS key : ${keyStatus(config.kiri.apiKey)}`);
  console.log(`  Claude key  : ${keyStatus(config.claude.apiKey)}`);
  console.log(`  Claude model: ${config.claude.model} (thinking: ${config.claude.effort})`);
  console.log('');
  console.log('  Press Ctrl+C to stop.');
  console.log('');
  if (process.argv.includes('--open')) openBrowser(url);
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'server stopping');
  // A job that is working stops with the app. Ending its programs takes a moment.
  if (jobs.busy) setTimeout(() => process.exit(0), 15_000).unref();
  jobs.dispose().finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // the terminal window was closed

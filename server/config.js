// Loads settings from the environment (and from .env, if present).
// The only required values are the two API keys, and even those can be
// entered in the browser instead (Settings → API keys).

import { existsSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

// Trust the operating system's certificate store as well as Node's built-in
// list, like browsers do. Antivirus HTTPS scanning (Kaspersky, ESET, ...) and
// company proxies re-sign traffic with their own root certificate, which the OS
// trusts but Node doesn't, and calls to KiriTTS or Claude would fail with
// SELF_SIGNED_CERT_IN_CHAIN. Certificates are still fully verified.
// Set ASSISTANT_USE_SYSTEM_CA=0 to use only Node's built-in list.
if (
  process.env.ASSISTANT_USE_SYSTEM_CA !== '0' &&
  typeof tls.getCACertificates === 'function' &&
  typeof tls.setDefaultCACertificates === 'function'
) {
  try {
    const certs = new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
    tls.setDefaultCACertificates([...certs]);
  } catch {
    // keep Node's defaults
  }
}

// An empty ANTHROPIC_API_KEY= line would shadow other credential sources the
// SDK knows about (such as `ant auth login`), so treat empty as unset.
if (process.env.ANTHROPIC_API_KEY !== undefined && !process.env.ANTHROPIC_API_KEY.trim()) {
  delete process.env.ANTHROPIC_API_KEY;
}

export const MIN_RECAP_AT = 50_000; // the API's minimum
export const MAX_RECAP_AT = 950_000;

function str(name, fallback = '') {
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function int(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) ? value : fallback;
}

function bounded(name, fallback, min, max) {
  return Math.min(max, Math.max(min, int(name, fallback)));
}

function list(name) {
  return str(name)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export const config = {
  host: str('ASSISTANT_HOST', '127.0.0.1'),
  port: int('ASSISTANT_PORT', 3000),
  allowedOrigins: list('ASSISTANT_ALLOWED_ORIGINS'),

  kiri: {
    apiKey: str('KIRITTS_API_KEY'),
    baseUrl: str('KIRITTS_BASE_URL', 'https://api.kiritts.com/v1').replace(/\/+$/, ''),
    realtimeUrl: str('KIRITTS_REALTIME_URL', 'wss://api.kiritts.com/v1/realtime'),
    // Empty = KiriTTS default realtime model (stt-realtime). Alternative: stt-realtime-fast.
    sttModel: str('KIRITTS_STT_MODEL'),
    voice: str('KIRITTS_VOICE', 'Maly'),
    // BCP-47 hint(s) for speech recognition; "auto" lets KiriTTS detect the language.
    language: str('KIRITTS_LANGUAGE', 'km-KH,en-US'),
    vadSilenceMs: int('KIRITTS_VAD_SILENCE_MS', 700),
  },

  claude: {
    apiKey: str('ANTHROPIC_API_KEY'),
    model: str('ASSISTANT_MODEL', 'claude-opus-5-5'),
    // How hard Claude thinks before it answers: low, medium, high, xhigh or max.
    // This is what the "Thinking" setting in the app starts from. "high" gives
    // the model's full quality; "low" answers soonest, and is noticeably shallower.
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(str('ASSISTANT_EFFORT').toLowerCase())
      ? str('ASSISTANT_EFFORT').toLowerCase()
      : 'high',
    // The most Claude may write in one step of a reply, thinking included.
    maxTokens: bounded('ASSISTANT_MAX_TOKENS', 32000, 1000, 128000),
    // How long Claude keeps the conversation cached between replies: 1h or 5m.
    // A voice chat has long pauses, and a reply after the cache has expired
    // pays full price to re-read the whole conversation.
    cacheTtl: str('ASSISTANT_CACHE_TTL', '1h') === '5m' ? '5m' : '1h',
  },

  assistant: {
    name: str('ASSISTANT_NAME', 'Kiri'),
    // In wake-phrase mode: how long it keeps listening for follow-ups after
    // the last thing said, before it needs the wake phrase again.
    wakeWindowMs: bounded('ASSISTANT_WAKE_WINDOW_MS', 30_000, 1000, 600_000),
  },

  memory: {
    // Where the saved conversation and notes live.
    dir: path.resolve(ROOT, str('ASSISTANT_DATA_DIR', 'data')),
    // Conversation size, in tokens, at which Claude recaps the older part.
    // Claude's limit is 1,000,000; the recap itself needs room below that.
    recapAt: bounded('ASSISTANT_RECAP_AT', 900_000, MIN_RECAP_AT, MAX_RECAP_AT),
  },

  // Skills: things Claude Code makes on this computer when the user asks for
  // them, as background jobs (see skills.js and jobs.js).
  jobs: {
    // One file per skill.
    skillsDir: path.resolve(ROOT, str('ASSISTANT_SKILLS_DIR', 'skills')),
    // The Claude Code program: its name, or the full path of claude.exe.
    command: str('ASSISTANT_CLAUDE_CODE', 'claude'),
    // What Claude Code may do without asking while it works on a job. Nobody is
    // there to answer a prompt. auto: a safety check reviews each step.
    // bypassPermissions: no checks at all.
    permissionMode: ['auto', 'acceptEdits', 'dontAsk', 'bypassPermissions'].includes(str('ASSISTANT_JOB_PERMISSIONS'))
      ? str('ASSISTANT_JOB_PERMISSIONS')
      : 'auto',
    // The model jobs run on; empty = whatever Claude Code uses by itself.
    model: /^[A-Za-z0-9._-]{1,60}$/.test(str('ASSISTANT_JOB_MODEL')) ? str('ASSISTANT_JOB_MODEL') : '',
    // Jobs run on Claude Code's own sign-in. 1 = let them use ANTHROPIC_API_KEY instead.
    useApiKey: /^(1|true|yes)$/i.test(str('ASSISTANT_JOBS_USE_API_KEY')),
  },
};

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

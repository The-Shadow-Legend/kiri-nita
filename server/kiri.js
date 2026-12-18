// KiriTTS REST helpers: streaming text-to-speech, the voice catalog, and
// error translation. Docs: https://kiritts.com/docs

import { WavStreamParser } from './wav.js';
import { CERTIFICATE_HINT, isCertificateError } from './net.js';

export const TTS_MODEL = 'kiritts';
export const MAX_TTS_INPUT = 4096; // characters per /audio/speech request
export const MAX_INSTRUCTIONS = 100;

/** Built-in voices, used when the live catalog can't be fetched. */
export const FALLBACK_VOICES = [
  ...['Bosba', 'Maly', 'Neary', 'Phanin', 'Theary'].map((name) => ({ name, gender: 'female' })),
  ...['Arun', 'Bora', 'Borey', 'Chanda', 'Oudom', 'Rithy', 'Setha'].map((name) => ({ name, gender: 'male' })),
].map((voice) => ({ ...voice, value: voice.name, category: 'Standard', cloned: false }));

export class KiriError extends Error {
  constructor(message, { status = 0, code = '', detail = '' } = {}) {
    super(message);
    this.name = 'KiriError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }

  /** 429 because the monthly credit pool is empty — retrying won't help. */
  get isCreditLimit() {
    return this.status === 429 && /credit/i.test(this.detail);
  }

  get retryable() {
    return (this.status === 429 && !this.isCreditLimit) || this.status >= 500 || this.status === 0;
  }

  /** The key, plan or credits are the problem: stop calling until the user fixes it. */
  get fatal() {
    return this.status === 401 || this.status === 403 || this.isCreditLimit;
  }
}

export function kiriMessage(status, detail) {
  if (status === 401) return 'KiriTTS rejected the API key. Check your KiriTTS key in Settings.';
  if (status === 403) {
    return detail
      ? `KiriTTS refused the request: ${detail}`
      : 'KiriTTS refused the request. Check that your plan includes API access and the key has no IP restriction blocking this computer.';
  }
  if (status === 429 && /credit/i.test(detail)) {
    return 'Your KiriTTS monthly credit limit is used up. Check kiritts.com/dashboard/billing.';
  }
  if (status === 429) return 'KiriTTS rate limit reached. Waiting a moment before trying again.';
  if (status === 404) return detail ? `KiriTTS: ${detail}` : 'KiriTTS could not find that voice or model.';
  if (status >= 500) return `KiriTTS had a server error (${status}). Try again in a moment.`;
  return detail ? `KiriTTS error (${status}): ${detail}` : `KiriTTS error (${status}).`;
}

export async function errorFromResponse(res) {
  let detail = '';
  let code = '';
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      if (typeof body.detail === 'string') {
        detail = body.detail;
      } else if (Array.isArray(body.detail)) {
        // FastAPI-style validation errors: [{ loc, msg }, ...]
        detail = body.detail.map((d) => d?.msg ?? '').filter(Boolean).join('; ');
      } else if (body.detail && typeof body.detail === 'object') {
        detail = String(body.detail.message ?? '');
        code = String(body.detail.code ?? '');
      } else if (body.error && typeof body.error === 'object') {
        detail = String(body.error.message ?? '');
        code = String(body.error.code ?? '');
      }
    } catch {
      detail = text.slice(0, 300);
    }
  } catch {
    // body unreadable; keep the status alone
  }
  return new KiriError(kiriMessage(res.status, detail), { status: res.status, code, detail });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryDelay(res, attempt) {
  const header = Number.parseFloat(res?.headers?.get?.('retry-after') ?? '');
  if (Number.isFinite(header) && header >= 0) return Math.min(header * 1000, 10_000);
  return Math.min(500 * 2 ** attempt, 4000) + Math.random() * 250; // backoff + jitter
}

function speechBody({ text, voice, speed = 1, instructions = '' }) {
  const body = { model: TTS_MODEL, input: text.slice(0, MAX_TTS_INPUT), voice };
  // KiriTTS rejects `instructions` together with a speed other than 1.0.
  if (Math.abs(speed - 1) > 0.001) body.speed = speed;
  else if (instructions) body.instructions = instructions.slice(0, MAX_INSTRUCTIONS);
  return body;
}

/** POST /audio/speech with retries on rate limits and server errors. Returns the ok Response. */
async function postSpeech({ apiKey, baseUrl, body, accept, signal, maxRetries = 2 }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(`${baseUrl}/audio/speech`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: accept },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (isCertificateError(err)) throw new KiriError(`Couldn't connect to KiriTTS securely. ${CERTIFICATE_HINT}`);
      if (attempt >= maxRetries) {
        throw new KiriError('Could not reach KiriTTS for speech. Check your internet connection.');
      }
      await sleep(retryDelay(null, attempt), signal);
      continue;
    }
    if (res.ok) return res;
    const error = await errorFromResponse(res);
    if (!error.retryable || attempt >= maxRetries) throw error;
    await sleep(retryDelay(res, attempt), signal);
  }
}

/** Speaks `text` in one piece as MP3 (used for voice previews). Returns the ok Response. */
export function synthesizeSpeech({ apiKey, baseUrl, text, voice, speed, instructions, signal }) {
  const body = { ...speechBody({ text, voice, speed, instructions }), response_format: 'mp3' };
  return postSpeech({ apiKey, baseUrl, body, accept: 'audio/mpeg', signal, maxRetries: 1 });
}

/**
 * Streams speech for `text`. Yields `{ sampleRate, pcm }` where `pcm` is a
 * Buffer of mono 16-bit little-endian samples, as soon as audio arrives.
 */
export async function* streamSpeech({
  apiKey,
  baseUrl,
  text,
  voice,
  speed = 1,
  instructions = '',
  signal,
  maxRetries = 2,
}) {
  const body = {
    ...speechBody({ text, voice, speed, instructions }),
    response_format: 'wav', // streamed WAV carries its own sample rate in the header
    stream_format: 'audio',
  };
  const res = await postSpeech({ apiKey, baseUrl, body, accept: 'audio/wav', signal, maxRetries });

  const parser = new WavStreamParser();
  for await (const chunk of res.body) {
    const pcm = parser.push(chunk);
    if (pcm) yield { sampleRate: parser.format.sampleRate, pcm };
  }
  const tail = parser.end();
  if (tail) yield { sampleRate: parser.format.sampleRate, pcm: tail };
}

/** Lists the voices the key can use: built-in voices plus the account's clones. */
export async function listVoices({ apiKey, baseUrl, signal }) {
  let res;
  try {
    res = await fetch(`${baseUrl}/voices`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal,
    });
  } catch (err) {
    if (signal?.aborted && err?.name !== 'TimeoutError') throw err;
    if (isCertificateError(err)) throw new KiriError(`Couldn't connect to KiriTTS securely. ${CERTIFICATE_HINT}`);
    throw new KiriError(
      err?.name === 'TimeoutError' ? 'KiriTTS took too long to answer.' : 'Could not reach KiriTTS. Check your internet connection.',
    );
  }
  if (!res.ok) throw await errorFromResponse(res);
  return normalizeVoices(await res.json());
}

export function normalizeVoices(body) {
  const items = Array.isArray(body)
    ? body
    : (body?.data ?? body?.voices ?? body?.items ?? []);
  const voices = [];
  const seen = new Set();
  for (const item of items) {
    const voice = typeof item === 'string' ? { name: item } : item;
    if (!voice || typeof voice !== 'object') continue;
    const name = String(voice.name ?? voice.display_name ?? voice.id ?? voice.voice_id ?? '').trim();
    if (!name) continue;
    const category = String(voice.category ?? voice.type ?? '').trim();
    const cloned =
      /clone/i.test(category) || voice.cloned === true || voice.is_clone === true || voice.owned_by === 'user';
    // KiriTTS references voices by name; a clone listed without a name goes by its id.
    const value = String(voice.name ?? voice.id ?? voice.voice_id).trim();
    if (seen.has(value)) continue;
    seen.add(value);
    const gender = typeof voice.gender === 'string' ? voice.gender.toLowerCase() : null;
    voices.push({ value, name, gender, category: category || (cloned ? 'Cloned' : 'Standard'), cloned });
  }
  return voices;
}

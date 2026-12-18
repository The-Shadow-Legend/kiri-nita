// KiriTTS realtime speech-to-text over WebSocket
// (wss://api.kiritts.com/v1/realtime?intent=transcription).
//
// Events emitted:
//   'partial'        (text)  live transcript of the current turn (display only)
//   'final'          (text)  punctuated transcript of a finished turn
//   'speech_started'         server VAD heard speech begin
//   'speech_stopped'         server VAD heard speech end
//   'error'          (err)   KiriError; err.fatal means the session cannot continue
//   'close'          ({ code, reason, expected })

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { KiriError, kiriMessage } from './kiri.js';
import { CERTIFICATE_HINT, isCertificateError } from './net.js';

export const STT_SAMPLE_RATE = 16000;
const READY_TIMEOUT_MS = 12_000;

export class KiriTranscriber extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} opts.url            wss://api.kiritts.com/v1/realtime
   * @param {string} [opts.language]     BCP-47 list such as "km-KH,en-US", or "auto"
   * @param {string} [opts.model]        stt-realtime (default) or stt-realtime-fast
   * @param {string[]} [opts.vocabulary] names and jargon to bias recognition toward
   * @param {number|null} [opts.silenceMs] server VAD silence before a turn ends; null = manual commits
   */
  constructor({ apiKey, url, language = '', model = '', vocabulary = [], silenceMs = 700 }) {
    super();
    this.apiKey = apiKey;
    this.url = url;
    this.language = language;
    this.model = model;
    this.vocabulary = vocabulary;
    this.silenceMs = silenceMs;
    this.ws = null;
    this.ready = false;
    this.closing = false;
    this.partial = '';
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN && this.ready;
  }

  sessionConfig() {
    const transcription = {};
    if (this.language && this.language !== 'auto') transcription.language = this.language;
    if (this.model) transcription.model = this.model;
    // custom_vocabulary is only accepted by the default stt-realtime model.
    if (this.vocabulary.length && (!this.model || this.model === 'stt-realtime')) {
      transcription.custom_vocabulary = this.vocabulary;
    }
    return {
      input_audio_format: { type: 'audio/pcm', rate: STT_SAMPLE_RATE },
      input_audio_transcription: transcription,
      turn_detection:
        this.silenceMs == null
          ? null
          : { type: 'server_vad', silence_duration_ms: this.silenceMs, threshold: 0.5 },
    };
  }

  /** Opens the socket and resolves once KiriTTS has accepted the session settings. */
  connect() {
    const url = new URL(this.url);
    url.searchParams.set('intent', 'transcription');
    url.searchParams.set('token', this.apiKey);

    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.closing = true;
          try {
            ws.terminate();
          } catch {
            // already gone
          }
          reject(err);
        } else {
          resolve();
        }
      };

      const ws = new WebSocket(url, { handshakeTimeout: 10_000, perMessageDeflate: false });
      this.ws = ws;
      const timer = setTimeout(
        () => settle(new KiriError('KiriTTS speech recognition did not respond in time.')),
        READY_TIMEOUT_MS,
      );

      ws.on('unexpected-response', (_req, res) => {
        let raw = '';
        res.on('data', (chunk) => {
          if (raw.length < 2000) raw += chunk;
        });
        res.on('end', () => {
          let detail = '';
          try {
            const body = JSON.parse(raw);
            detail = typeof body.detail === 'string' ? body.detail : (body.error?.message ?? body.detail?.message ?? '');
          } catch {
            detail = raw.slice(0, 200);
          }
          const status = res.statusCode;
          // KiriTTS answers a wrong or missing key here with a bare 403.
          const message =
            status === 401 || status === 403
              ? `KiriTTS refused the listening connection${detail ? ` (${detail})` : ''}. Check your KiriTTS API key in Settings, and that your plan includes API access.`
              : kiriMessage(status, detail);
          settle(Object.assign(new KiriError(message, { status, detail }), { realtimeFatal: status === 401 || status === 403 }));
        });
      });

      ws.on('open', () => {
        this.#send({ type: 'transcription_session.update', session: this.sessionConfig() });
      });

      ws.on('message', (data) => {
        let event;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (event.type === 'transcription_session.updated' && !this.ready) {
          this.ready = true;
          settle();
        }
        if (event.type === 'error' && !this.ready) {
          settle(this.#toError(event.error));
          return;
        }
        this.#handle(event);
      });

      ws.on('error', (err) => {
        if (settled) return;
        settle(
          new KiriError(
            isCertificateError(err)
              ? `Couldn't connect to KiriTTS securely. ${CERTIFICATE_HINT}`
              : `Could not connect to KiriTTS speech recognition: ${err.message}`,
          ),
        );
      });

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString() ?? '';
        this.ready = false;
        if (!settled) {
          settle(closeError(code, reason) ?? new KiriError(`KiriTTS closed the connection (${code}).`));
          return;
        }
        this.emit('close', { code, reason, expected: this.closing, error: closeError(code, reason) });
      });
    });
  }

  #handle(event) {
    switch (event.type) {
      case 'conversation.item.input_audio_transcription.delta':
        // KiriTTS may resend the whole revised partial in `text`; otherwise append `delta`.
        this.partial = typeof event.text === 'string' ? event.text : this.partial + (event.delta ?? '');
        this.emit('partial', this.partial);
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.partial = '';
        this.emit('final', String(event.transcript ?? '').trim());
        break;
      case 'input_audio_buffer.speech_started':
        this.emit('speech_started');
        break;
      case 'input_audio_buffer.speech_stopped':
        this.emit('speech_stopped');
        break;
      case 'error':
        this.emit('error', this.#toError(event.error));
        break;
      default:
        break; // session.created/updated, committed, saved, ...
    }
  }

  #toError(error = {}) {
    const fatal = error.type === 'session_rejected' || error.code === 'rate_limit_exceeded';
    const message = error.code === 'rate_limit_exceeded'
      ? 'KiriTTS speech recognition is rate limited. Wait a moment and start again.'
      : `KiriTTS speech recognition: ${error.message ?? 'unknown error'}`;
    const err = new KiriError(message, { code: error.code ?? '', detail: error.message ?? '' });
    err.realtimeFatal = fatal;
    return err;
  }

  #send(payload) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
  }

  /** Sends 16 kHz mono PCM16 audio. */
  append(pcm) {
    if (!this.isOpen || pcm.length === 0) return;
    this.#send({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') });
  }

  /** Ends the current turn (push-to-talk release). */
  commit() {
    if (this.isOpen) this.#send({ type: 'input_audio_buffer.commit' });
  }

  /** Discards the current turn's audio without transcribing it. */
  clear() {
    this.partial = '';
    if (this.isOpen) this.#send({ type: 'input_audio_buffer.clear' });
  }

  /** Switches between server VAD (number of ms) and manual commits (null). */
  setSilence(silenceMs) {
    this.silenceMs = silenceMs;
    if (this.isOpen) this.#send({ type: 'transcription_session.update', session: this.sessionConfig() });
  }

  close() {
    this.closing = true;
    this.ready = false;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'done');
      else ws.terminate();
    } catch {
      // ignore
    }
  }
}

function closeError(code, reason) {
  if (code === 4429) {
    return Object.assign(
      new KiriError(
        'KiriTTS allows only a few live listening connections at once on your plan, and they are all in use. Close other tabs or apps using KiriTTS realtime, then press Start again.',
        { status: 429, code: 'concurrency_limit', detail: reason },
      ),
      { realtimeFatal: true },
    );
  }
  if (code === 4401 || code === 4403 || code === 1008) {
    return Object.assign(
      new KiriError(kiriMessage(code === 4403 ? 403 : 401, reason), { status: code === 4403 ? 403 : 401, detail: reason }),
      { realtimeFatal: true },
    );
  }
  return null;
}

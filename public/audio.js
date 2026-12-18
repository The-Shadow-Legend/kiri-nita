// Browser audio: microphone capture and gapless streaming playback.

const STT_RATE = 16000;
const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz

/**
 * Microphone → 16 kHz PCM16 chunks. Uses the browser's echo cancellation and
 * noise suppression, which is what lets you talk over the assistant without
 * headphones.
 */
export class MicCapture {
  constructor({ onChunk, onLevel, onEnded }) {
    this.onChunk = onChunk;
    this.onLevel = onLevel;
    this.onEnded = onEnded;
    this.ctx = null;
    this.stream = null;
    this.level = 0;
  }

  get running() {
    return Boolean(this.ctx);
  }

  async start(deviceId = '') {
    if (this.ctx) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw Object.assign(new Error('insecure'), { name: 'InsecureContext' });
    }
    const audio = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { ...audio, deviceId: { exact: deviceId } } : audio,
      });
    } catch (err) {
      // The saved microphone may be unplugged; fall back to the default one.
      if (!deviceId || (err.name !== 'OverconstrainedError' && err.name !== 'NotFoundError')) throw err;
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    }

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    try {
      await ctx.audioWorklet.addModule('/mic-worklet.js');
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { targetRate: STT_RATE, chunkSamples: CHUNK_SAMPLES },
      });
      node.port.onmessage = ({ data }) => {
        this.level = data.level;
        this.onLevel?.(data.level);
        this.onChunk?.(data.pcm);
      };
      // Keep the node pulled by the audio graph without playing the mic back.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      source.connect(node);
      node.connect(silent);
      silent.connect(ctx.destination);
      if (ctx.state !== 'running') await ctx.resume();
      this.node = node;
      this.source = source;
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      ctx.close();
      throw err;
    }
    this.ctx = ctx;
    this.stream = stream;
    stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      this.stop();
      this.onEnded?.();
    });
  }

  stop() {
    if (!this.ctx) return;
    this.node.port.onmessage = null;
    this.node.disconnect();
    this.source.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    this.ctx.close();
    this.ctx = null;
    this.stream = null;
    this.level = 0;
  }
}

/**
 * Plays streamed PCM16 frames back to back without gaps, per assistant turn.
 * Reports when each text segment starts playing (so the server knows what the
 * user actually heard) and when the whole reply has finished.
 */
export class StreamPlayer {
  constructor({ onSegmentStart, onDone }) {
    this.onSegmentStart = onSegmentStart;
    this.onDone = onDone;
    this.ctx = null;
    this.turnId = 0;
    this.#resetTurnState();
  }

  #resetTurnState() {
    this.sources = new Set();
    this.timers = new Set();
    this.nextTime = 0;
    this.lastSegment = -1;
    this.ended = false;
    this.doneSent = false;
    this.stopped = false;
    this.duckTimer = null;
  }

  #context() {
    if (!this.ctx) {
      // KiriTTS streams 48 kHz audio; a matching context avoids resampling seams.
      try {
        this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      } catch {
        this.ctx = new AudioContext({ latencyHint: 'interactive' });
      }
      this.output = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.samples = new Float32Array(this.analyser.fftSize);
      this.output.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  /** Call from a click or key press: browsers only start audio after a user gesture. */
  async unlock() {
    const ctx = this.#context();
    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch {
        // resumes on the next gesture
      }
    }
  }

  /** Turn ids restart when the server connection does. */
  resetTurns() {
    this.stop();
    this.turnId = 0;
  }

  push(turnId, segment, sampleRate, pcm) {
    if (turnId < this.turnId) return; // a reply that was already interrupted
    if (turnId !== this.turnId) {
      this.stop();
      this.turnId = turnId;
      this.#resetTurnState();
    }
    if (this.stopped || pcm.length === 0) return;

    const ctx = this.#context();
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output);
    const now = ctx.currentTime;
    let start = this.nextTime;
    // A small cushion at the start (and after any stall) absorbs network jitter.
    if (start < now + 0.02) start = now + (this.sources.size === 0 ? 0.12 : 0.05);
    source.start(start);
    this.nextTime = start + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      this.#checkDone();
    };

    if (segment > this.lastSegment) {
      this.lastSegment = segment;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.onSegmentStart?.(turnId, segment);
      }, Math.max(0, (start - now) * 1000));
      this.timers.add(timer);
    }
  }

  /** The server has sent all audio for `turnId`. */
  end(turnId) {
    if (turnId === this.turnId && !this.stopped) {
      this.ended = true;
      this.#checkDone();
    } else if (turnId > this.turnId) {
      this.onDone?.(turnId);
    }
  }

  #checkDone() {
    if (this.ended && this.sources.size === 0 && !this.doneSent) {
      this.doneSent = true;
      this.onDone?.(this.turnId);
    }
  }

  /** Stops playback immediately (interruptions). */
  stop() {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // not started yet
      }
    }
    this.sources.clear();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.stopped = true;
    this.nextTime = 0;
    this.duck(false);
  }

  get playing() {
    return this.sources.size > 0;
  }

  /** Lowers the assistant's voice while the user may be starting to talk. */
  duck(on) {
    clearTimeout(this.duckTimer);
    if (!this.output) return;
    const target = on ? 0.3 : 1;
    this.output.gain.setTargetAtTime(target, this.ctx.currentTime, on ? 0.03 : 0.12);
    // Never stay ducked for long if no interruption follows.
    if (on) this.duckTimer = setTimeout(() => this.duck(false), 3000);
  }

  /** Current output loudness, 0..1, for the orb. */
  level() {
    if (!this.analyser || this.sources.size === 0) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const s of this.samples) sum += s * s;
    return Math.sqrt(sum / this.samples.length);
  }

  /**
   * A soft two-note chime: 'search' when the assistant starts a web search,
   * 'wake' when it has heard a wake phrase and is now listening, 'sleep' (the
   * same two notes, downwards) when it was told to stop listening.
   */
  chime(kind = 'search') {
    const ctx = this.#context();
    if (ctx.state !== 'running') return;
    const now = ctx.currentTime;
    const notes = kind === 'wake' ? [523.25, 783.99] : kind === 'sleep' ? [783.99, 523.25] : [660, 880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const t = now + i * 0.11;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.08, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.3);
    });
  }
}

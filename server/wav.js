// Incremental parser for a streamed WAV body (KiriTTS `stream_format: "audio"`).
// It reads the RIFF header as it arrives, then yields mono 16-bit PCM chunks.
// A streamed header usually carries a placeholder data size, so everything
// after the `data` chunk header is treated as audio until the stream ends.
// If the body turns out not to be RIFF at all, it is read as raw PCM16 mono at
// `fallbackRate` (KiriTTS streams 48 kHz PCM).

const MAX_HEADER_BYTES = 64 * 1024;

export class WavStreamParser {
  constructor({ fallbackRate = 48000 } = {}) {
    this.fallbackRate = fallbackRate;
    this.format = null; // { sampleRate, channels, bitsPerSample, audioFormat }
    this.header = Buffer.alloc(0);
    this.inData = false;
    this.carry = Buffer.alloc(0); // bytes of an incomplete sample frame
  }

  /**
   * Feed the next chunk of the body.
   * @param {Uint8Array} chunk
   * @returns {Buffer | null} mono PCM16 little-endian samples ready to play
   */
  push(chunk) {
    let bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!this.inData) {
      this.header = Buffer.concat([this.header, bytes]);
      const rest = this.#parseHeader();
      if (rest === null) return null; // need more header bytes
      bytes = rest;
    }
    return this.#convert(bytes);
  }

  /** Call when the body ends. Returns any final samples (normally none). */
  end() {
    if (!this.inData && this.header.length > 0) {
      // Body ended before a data chunk was found; play whatever looks like PCM.
      if (!this.#isRiff(this.header)) {
        this.#useRaw();
        const rest = this.header;
        this.header = Buffer.alloc(0);
        return this.#convert(rest);
      }
    }
    return null;
  }

  #isRiff(buf) {
    return buf.length >= 4 && buf.toString('ascii', 0, 4) === 'RIFF';
  }

  #useRaw() {
    this.format = { sampleRate: this.fallbackRate, channels: 1, bitsPerSample: 16, audioFormat: 1 };
    this.inData = true;
  }

  /** @returns {Buffer | null} bytes after the data chunk header, or null if incomplete */
  #parseHeader() {
    const buf = this.header;
    if (buf.length < 12) {
      if (buf.length >= 4 && !this.#isRiff(buf)) return this.#rawRest();
      return null;
    }
    if (!this.#isRiff(buf) || buf.toString('ascii', 8, 12) !== 'WAVE') return this.#rawRest();

    let offset = 12;
    while (offset + 8 <= buf.length) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;

      if (id === 'data') {
        if (!this.format) throw new Error('WAV stream has a data chunk before its fmt chunk');
        this.inData = true;
        this.header = Buffer.alloc(0);
        return buf.subarray(bodyStart);
      }

      if (bodyStart + size > buf.length) {
        if (buf.length > MAX_HEADER_BYTES) throw new Error('WAV header is too large');
        return null; // wait for the rest of this chunk
      }

      if (id === 'fmt ') {
        let audioFormat = buf.readUInt16LE(bodyStart);
        const channels = buf.readUInt16LE(bodyStart + 2);
        const sampleRate = buf.readUInt32LE(bodyStart + 4);
        const bitsPerSample = buf.readUInt16LE(bodyStart + 14);
        if (audioFormat === 0xfffe && size >= 40) {
          audioFormat = buf.readUInt16LE(bodyStart + 24); // WAVE_FORMAT_EXTENSIBLE sub-format
        }
        const pcm16 = audioFormat === 1 && bitsPerSample === 16;
        const float32 = audioFormat === 3 && bitsPerSample === 32;
        if (!pcm16 && !float32) {
          throw new Error(`Unsupported WAV encoding (format ${audioFormat}, ${bitsPerSample}-bit)`);
        }
        if (!channels || !sampleRate) throw new Error('WAV header has no channels or sample rate');
        this.format = { sampleRate, channels, bitsPerSample, audioFormat };
      }
      offset = bodyStart + size + (size % 2); // chunks are word-aligned
    }
    if (buf.length > MAX_HEADER_BYTES) throw new Error('WAV header is too large');
    return null;
  }

  #rawRest() {
    this.#useRaw();
    const rest = this.header;
    this.header = Buffer.alloc(0);
    return rest;
  }

  /** Turns interleaved PCM16 / float32 frames into mono PCM16. */
  #convert(bytes) {
    const { channels, bitsPerSample } = this.format;
    const frameBytes = (bitsPerSample / 8) * channels;
    const data = this.carry.length ? Buffer.concat([this.carry, bytes]) : bytes;
    const usable = data.length - (data.length % frameBytes);
    this.carry = Buffer.from(data.subarray(usable));
    if (usable === 0) return null;

    if (bitsPerSample === 16 && channels === 1) {
      return Buffer.from(data.subarray(0, usable)); // copy: callers may keep it
    }

    const frames = usable / frameBytes;
    const out = Buffer.alloc(frames * 2);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        const at = i * frameBytes + c * (bitsPerSample / 8);
        sum += bitsPerSample === 16 ? data.readInt16LE(at) / 32768 : data.readFloatLE(at);
      }
      const mono = Math.max(-1, Math.min(1, sum / channels));
      out.writeInt16LE(Math.round(mono < 0 ? mono * 32768 : mono * 32767), i * 2);
    }
    return out;
  }
}

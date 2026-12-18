// Runs on the audio thread. Turns microphone audio (usually 48 kHz float) into
// 16 kHz 16-bit PCM in 100 ms chunks for KiriTTS speech recognition, and
// reports the loudness of each chunk for the on-screen orb.

class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate = 16000, chunkSamples = 1600 } = options.processorOptions ?? {};
    this.step = sampleRate / targetRate; // input samples per output sample
    this.chunkSamples = chunkSamples;
    this.chunk = new Int16Array(chunkSamples);
    this.filled = 0;
    // Downsampling averages the input samples behind each output sample,
    // which also filters out most of the frequencies 16 kHz can't represent.
    this.phase = 0;
    this.acc = 0;
    this.accCount = 0;
    this.sumSquares = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.acc += channel[i];
      this.accCount++;
      this.phase += 1;
      if (this.phase >= this.step) {
        this.phase -= this.step;
        this.#emit(this.acc / this.accCount);
        this.acc = 0;
        this.accCount = 0;
      }
    }
    return true;
  }

  #emit(sample) {
    const s = Math.max(-1, Math.min(1, sample));
    this.sumSquares += s * s;
    this.chunk[this.filled++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.filled === this.chunkSamples) {
      const level = Math.sqrt(this.sumSquares / this.chunkSamples);
      this.port.postMessage({ pcm: this.chunk.buffer, level }, [this.chunk.buffer]);
      this.chunk = new Int16Array(this.chunkSamples);
      this.filled = 0;
      this.sumSquares = 0;
    }
  }
}

registerProcessor('pcm-capture', PcmCapture);

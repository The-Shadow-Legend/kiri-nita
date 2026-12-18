import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WavStreamParser } from '../server/wav.js';

function wavHeader({ sampleRate = 48000, channels = 1, bits = 16, format = 1, extraChunk = false, dataSize = 0xffffffff }) {
  const parts = [];
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(0xffffffff, 4);
  riff.write('WAVE', 8, 'ascii');
  parts.push(riff);

  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE((sampleRate * channels * bits) / 8, 16);
  fmt.writeUInt16LE((channels * bits) / 8, 20);
  fmt.writeUInt16LE(bits, 22);
  parts.push(fmt);

  if (extraChunk) {
    const list = Buffer.alloc(8 + 5 + 1); // odd size + pad byte
    list.write('LIST', 0, 'ascii');
    list.writeUInt32LE(5, 4);
    list.write('hello', 8, 'ascii');
    parts.push(list);
  }

  const data = Buffer.alloc(8);
  data.write('data', 0, 'ascii');
  data.writeUInt32LE(dataSize, 4);
  parts.push(data);
  return Buffer.concat(parts);
}

function pcm16(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => buf.writeInt16LE(s, i * 2));
  return buf;
}

function feed(parser, bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    const pcm = parser.push(bytes.subarray(i, i + size));
    if (pcm) out.push(pcm);
  }
  const tail = parser.end();
  if (tail) out.push(tail);
  return Buffer.concat(out);
}

test('parses a streamed mono PCM16 WAV in tiny chunks', () => {
  const samples = [0, 1000, -1000, 32767, -32768, 42, 7];
  const bytes = Buffer.concat([wavHeader({ sampleRate: 48000 }), pcm16(samples)]);
  for (const size of [1, 3, 7, 64]) {
    const parser = new WavStreamParser();
    const out = feed(parser, bytes, size);
    assert.equal(parser.format.sampleRate, 48000);
    assert.deepEqual(out, pcm16(samples), `chunk size ${size}`);
  }
});

test('skips extra chunks before data and reads the sample rate', () => {
  const samples = [5, 6, 7, 8];
  const bytes = Buffer.concat([wavHeader({ sampleRate: 24000, extraChunk: true }), pcm16(samples)]);
  const parser = new WavStreamParser();
  const out = feed(parser, bytes, 5);
  assert.equal(parser.format.sampleRate, 24000);
  assert.deepEqual(out, pcm16(samples));
});

test('downmixes stereo to mono', () => {
  const stereo = pcm16([1000, 3000, -2000, -4000]); // two frames: L/R
  const bytes = Buffer.concat([wavHeader({ channels: 2 }), stereo]);
  const out = feed(new WavStreamParser(), bytes, 3);
  assert.equal(out.length, 4);
  assert.ok(Math.abs(out.readInt16LE(0) - 2000) <= 1);
  assert.ok(Math.abs(out.readInt16LE(2) + 3000) <= 1);
});

test('converts 32-bit float to PCM16', () => {
  const floats = Buffer.alloc(8);
  floats.writeFloatLE(0.5, 0);
  floats.writeFloatLE(-1, 4);
  const bytes = Buffer.concat([wavHeader({ bits: 32, format: 3 }), floats]);
  const out = feed(new WavStreamParser(), bytes, 4);
  assert.ok(Math.abs(out.readInt16LE(0) - 16384) <= 1);
  assert.equal(out.readInt16LE(2), -32768);
});

test('falls back to raw 48 kHz PCM when the body is not RIFF', () => {
  const raw = pcm16([10, 20, 30, 40]);
  const parser = new WavStreamParser();
  const out = feed(parser, raw, 3);
  assert.equal(parser.format.sampleRate, 48000);
  assert.deepEqual(out, raw);
});

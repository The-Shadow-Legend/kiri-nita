// Splits Claude's streamed text into speakable pieces as early as possible,
// so text-to-speech can start on the first sentence while the rest is written.
// Handles English and Khmer sentence endings (។ ៕) plus CJK punctuation.

const HARD_END = new Set(['!', '?', '។', '៕', '！', '？', '。', '…']);
const CLOSERS = new Set(['"', "'", ')', ']', '}', '”', '’', '»', '」', '』', '›']);
const SOFT_BREAK = new Set([',', ';', ':', '，', '；', '：', '、', '៖', '–', '—']);
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'mt', 'ft', 'no', 'approx',
  'inc', 'ltd', 'co', 'dept', 'est', 'fig', 'e.g', 'i.e', 'a.m', 'p.m', 'u.s', 'u.k',
]);

export class SentenceChunker {
  /**
   * @param {object} [opts]
   * @param {number} [opts.firstSoftMin] the first piece may break at a comma once this long
   * @param {number} [opts.softMax]      later pieces break at a comma or space past this length
   * @param {number} [opts.hardMax]      no piece grows longer than this
   */
  constructor({ firstSoftMin = 48, softMax = 220, hardMax = 400 } = {}) {
    this.firstSoftMin = firstSoftMin;
    this.softMax = softMax;
    this.hardMax = hardMax;
    this.buf = '';
    this.emitted = 0;
  }

  /** Adds streamed text; returns the pieces that are complete. */
  push(text) {
    this.buf += text;
    return this.#drain(false);
  }

  /** Ends the stream; returns every remaining piece. */
  flush() {
    const out = this.#drain(true);
    const rest = this.buf.trim();
    this.buf = '';
    if (rest) {
      out.push(rest);
      this.emitted++;
    }
    return out;
  }

  #drain(final) {
    const out = [];
    for (;;) {
      const end = this.#boundary(final);
      if (end <= 0) break;
      const piece = this.buf.slice(0, end).trim();
      this.buf = this.buf.slice(end);
      if (piece) {
        out.push(piece);
        this.emitted++;
      }
    }
    return out;
  }

  /** Index just past the first piece in the buffer, or -1 if none is complete yet. */
  #boundary(final) {
    const s = this.buf;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];

      if (ch === '\n') {
        if (s.slice(0, i).trim()) return i + 1;
        continue;
      }
      if (!HARD_END.has(ch) && ch !== '.') continue;

      // Take the whole run of end marks and closing quotes: '?!', '..."', '.)'
      let j = i + 1;
      while (j < s.length && (HARD_END.has(s[j]) || s[j] === '.' || CLOSERS.has(s[j]))) j++;
      const runHasDot = s.slice(i, j).includes('.');
      const atEnd = j >= s.length;

      if (runHasDot && !HARD_END.has(ch)) {
        // A period needs care: 3.14, example.com, Dr. Smith, and list markers like "1."
        if (atEnd && !final) return -1; // can't tell yet: wait for the next character
        if (!atEnd && !/\s/.test(s[j])) {
          i = j - 1;
          continue;
        }
        const before = s.slice(0, i);
        const word = (before.match(/([\p{L}.]+)$/u)?.[1] ?? '').toLowerCase();
        const isInitial = word.length === 1 && /\p{L}/u.test(word); // "J. K. Rowling"
        if (ABBREVIATIONS.has(word) || isInitial) {
          i = j - 1;
          continue;
        }
        if (/^\s*\d{1,3}$/.test(before)) {
          i = j - 1; // "1. " at the start of a piece is a list marker, not a sentence
          continue;
        }
      }
      return j;
    }

    // No sentence end yet. Break long runs at a softer point so speech can start.
    const limit = this.emitted === 0 ? this.firstSoftMin : this.softMax;
    if (s.length >= limit) {
      const soft = this.#lastSoftBreak(s, Math.floor(limit * 0.5), Math.min(s.length, this.hardMax));
      if (soft > 0) return soft;
    }
    if (s.length >= this.hardMax) {
      const space = s.lastIndexOf(' ', this.hardMax);
      return space > this.hardMax * 0.5 ? space + 1 : this.hardMax;
    }
    return -1;
  }

  /** Last comma-like break (or, failing that, a space) between `from` and `to`. */
  #lastSoftBreak(s, from, to) {
    for (let i = to - 1; i >= from; i--) {
      // Require a space after the mark, so "1,000" streamed as "1," + "000" stays whole.
      if (SOFT_BREAK.has(s[i]) && i + 1 < s.length && /\s/.test(s[i + 1])) return i + 1;
    }
    // Khmer writes phrases separated by spaces, so a space is a natural pause there.
    if (/[\u1780-\u17FF]/.test(s)) {
      const space = s.lastIndexOf(' ', to - 1);
      if (space >= from) return space + 1;
    }
    return -1;
  }
}

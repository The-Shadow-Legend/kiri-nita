// Wake phrases ("Hey Kiri", "Let's start"): in wake mode the assistant stays
// quiet until something the user says begins with one of them.
//
// Speech recognition rarely writes a short phrase the same way twice, so the
// match is approximate. Case, spaces and punctuation never count; a phrase may
// begin a few letters in (after "um" or "okay"); and longer phrases may differ
// by a letter or two. A greeting can be swapped for another one, so "Hi Kiri"
// wakes an assistant set up for "Hey Kiri".

export const DEFAULT_WAKE_PHRASES = Object.freeze(['Hey Kiri', 'Kiri talk', "Let's start"]);

export const MAX_WAKE_PHRASES = 10;
const MAX_PHRASE_CHARS = 40;
const MIN_PHRASE_LETTERS = 3;
const START_WINDOW = 12; // a phrase may begin this many letters into the utterance
const MIN_REQUEST_LETTERS = 3; // fewer letters than this after the phrase = just the phrase

// Interchangeable openers, including how Khmer transcripts write "hey" and "hi".
const GREETINGS = ['hey', 'hi', 'hello', 'ok', 'okay', 'ហេ', 'ហាយ'];
// "Kiri" as speech recognition writes it when it answers in Khmer script.
const ALIASES = new Map([['kiri', ['គិរី', 'គីរី']]]);

/** Lowercase letters, digits and combining marks only, as an array of code points. */
function letters(text) {
  const out = [];
  for (const ch of String(text).normalize('NFKC').toLowerCase()) {
    if (/[\p{L}\p{N}\p{M}]/u.test(ch)) out.push(ch);
  }
  return out;
}

const key = (word) => letters(word).join('');

/** Trims, drops empty and duplicate entries, and caps the list. */
export function cleanWakePhrases(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const phrase = item.trim().replace(/\s+/g, ' ').slice(0, MAX_PHRASE_CHARS);
    const id = key(phrase);
    if (id.length < MIN_PHRASE_LETTERS || seen.has(id)) continue;
    seen.add(id);
    out.push(phrase);
    if (out.length >= MAX_WAKE_PHRASES) break;
  }
  return out;
}

/** The spellings a phrase is accepted in: other greetings, and Khmer-script names. */
function spellings(phrase) {
  const words = phrase.split(/\s+/).filter(Boolean);
  let forms = [words];
  if (words.length > 1 && GREETINGS.includes(key(words[0]))) {
    forms = GREETINGS.map((greeting) => [greeting, ...words.slice(1)]);
  }
  for (const form of [...forms]) {
    form.forEach((word, i) => {
      for (const alias of ALIASES.get(key(word)) ?? []) {
        forms.push(form.map((w, j) => (j === i ? alias : w)));
      }
    });
  }
  return [...new Set(forms.map((form) => form.join(' ')))];
}

function allowedErrors(length) {
  if (length >= 10) return 2;
  if (length >= 6) return 1;
  return 0;
}

/**
 * Prepares phrases for matching. Do this once per settings change.
 * @returns {{ phrase: string, pattern: string[], maxErrors: number }[]}
 */
export function compileWakePhrases(phrases) {
  const compiled = [];
  for (const phrase of cleanWakePhrases(phrases)) {
    for (const spelling of spellings(phrase)) {
      const pattern = letters(spelling);
      if (pattern.length < MIN_PHRASE_LETTERS) continue;
      compiled.push({ phrase, pattern, maxErrors: allowedErrors(pattern.length) });
    }
  }
  return compiled;
}

/**
 * Finds where `pattern` best ends in `text`, allowing `maxErrors` edits and
 * requiring the match to begin within START_WINDOW letters of the start.
 * (Approximate substring search: edit distance with a free starting point.)
 * @returns {{ end: number, errors: number } | null}
 */
function matchEnd(pattern, text, maxErrors) {
  const n = Math.min(text.length, START_WINDOW + pattern.length + maxErrors);
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j <= START_WINDOW ? 0 : Infinity;
  for (let i = 1; i <= pattern.length; i++) {
    const cur = new Array(n + 1);
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j - 1] + (pattern[i - 1] === text[j - 1] ? 0 : 1), // same or swapped letter
        prev[j] + 1, // a letter of the phrase is missing
        cur[j - 1] + 1, // an extra letter was heard
      );
    }
    prev = cur;
  }
  let best = null;
  for (let j = 0; j <= n; j++) {
    if (prev[j] <= maxErrors && (!best || prev[j] < best.errors)) best = { end: j, errors: prev[j] };
  }
  return best;
}

/**
 * Looks for a wake phrase at the start of what the user said.
 * @param {string} text
 * @param {ReturnType<typeof compileWakePhrases>} compiled
 * @returns {{ phrase: string, wakeOnly: boolean } | null}
 *   `wakeOnly` is true when nothing was said after the phrase.
 */
export function findWakePhrase(text, compiled) {
  const heard = letters(text);
  let best = null;
  for (const { phrase, pattern, maxErrors } of compiled) {
    const match = matchEnd(pattern, heard, maxErrors);
    if (!match) continue;
    // The phrase covering the most of the utterance wins ("Kiri talk" over "Kiri").
    if (!best || match.end > best.end || (match.end === best.end && match.errors < best.errors)) {
      best = { phrase, ...match };
    }
  }
  if (!best) return null;
  return { phrase: best.phrase, wakeOnly: heard.length - best.end < MIN_REQUEST_LETTERS };
}

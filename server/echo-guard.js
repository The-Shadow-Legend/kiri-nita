// Detects when the microphone picked up the assistant's own voice.
// Browsers cancel most echo, but some leaks through laptop speakers. Echo
// shows up as a transcript made of the words being spoken, so compare the
// transcript with what the assistant just said. Character pairs are compared
// instead of words, so Khmer (written without spaces between words) works too.

export function normalizeForMatch(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
}

function bigrams(s) {
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

/** Share of the heard text's character pairs that also occur in the reference (0..1). */
export function echoContainment(heard, reference) {
  const h = normalizeForMatch(heard);
  const r = normalizeForMatch(reference);
  if (h.length < 2 || r.length < 2) return 0;
  const counts = new Map();
  for (const pair of bigrams(r)) counts.set(pair, (counts.get(pair) ?? 0) + 1);
  const pairs = bigrams(h);
  let hits = 0;
  for (const pair of pairs) {
    const left = counts.get(pair);
    if (left) {
      hits++;
      counts.set(pair, left - 1);
    }
  }
  return hits / pairs.length;
}

/**
 * True when `heard` is most likely the assistant's own speech.
 * Very short transcripts can't be judged and are never called echo.
 */
export function isLikelyEcho(heard, reference, { threshold = 0.7, minChars = 5 } = {}) {
  if (!reference) return false;
  if (normalizeForMatch(heard).length < minChars) return false;
  return echoContainment(heard, reference) >= threshold;
}

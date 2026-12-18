// Turns a piece of Claude's reply into plain text for text-to-speech.
// The system prompt already asks for plain spoken sentences; this is the
// safety net for stray markdown, links and emoji, which would otherwise be
// read aloud literally.

export function toSpeakable(text) {
  let t = String(text ?? '');
  t = t.replace(/```[\s\S]*?```/g, ' '); // fenced code
  t = t.replace(/```/g, ' ');
  t = t.replace(/`([^`]*)`/g, '$1'); // inline code
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1'); // images
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); // [text](url)
  t = t.replace(/<https?:\/\/[^>]+>/g, ' ');
  t = t.replace(/\bhttps?:\/\/\S+/g, ' '); // bare URLs
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, ''); // headings
  t = t.replace(/^\s*>\s?/gm, ''); // block quotes
  t = t.replace(/^\s*[-*+•▪◦]\s+/gm, ''); // bullets
  t = t.replace(/^\s*\d{1,3}[.)]\s+(?=\S)/gm, ''); // numbered list markers
  t = t.replace(/^[\s|:\-=_*]{3,}$/gm, ' '); // table rules and horizontal rules
  t = t.replace(/\s*\|\s*/g, ', '); // table cells
  t = t.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2'); // bold
  t = t.replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*\n]*?\S)\*(?![\p{L}\p{N}])/gu, '$1$2'); // *italic*
  t = t.replace(/(^|[^\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}])/gu, '$1$2'); // _italic_
  t = t.replace(/~~(.+?)~~/g, '$1');
  t = t.replace(/\*{2,}|_{2,}|~{2,}/g, ' ');
  t = t.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu, ''); // emoji and flags
  t = t.replace(/[\u200D\uFE0E\uFE0F\u20E3]/g, ''); // emoji joiners and selectors
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[,;:.\-–—]+\s*/, ''); // stray leading punctuation
  return /[\p{L}\p{N}]/u.test(t) ? t : '';
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SentenceChunker } from '../server/chunker.js';

/** Feeds `text` in small pieces, like a token stream, and collects every piece. */
function run(text, size = 3, opts) {
  const chunker = new SentenceChunker(opts);
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(...chunker.push(text.slice(i, i + size)));
  out.push(...chunker.flush());
  return out;
}

test('splits English sentences', () => {
  assert.deepEqual(run('Hello there! How are you today? I am fine.'), [
    'Hello there!',
    'How are you today?',
    'I am fine.',
  ]);
});

test('emits a sentence as soon as its end mark arrives', () => {
  const chunker = new SentenceChunker();
  assert.deepEqual(chunker.push('Sure!'), ['Sure!']);
  assert.deepEqual(chunker.push(' Next'), []);
});

test('waits after a period until it can tell whether the sentence ended', () => {
  const chunker = new SentenceChunker();
  assert.deepEqual(chunker.push('It costs 3.'), []);
  assert.deepEqual(chunker.push('50 dollars. Okay'), ['It costs 3.50 dollars.']);
  assert.deepEqual(chunker.flush(), ['Okay']);
});

test('splits Khmer on ។ and ៕', () => {
  const text = 'សួស្តី! ខ្ញុំសុខសប្បាយ។ អ្នកវិញ? នេះជាចុងបញ្ចប់៕';
  assert.deepEqual(run(text), ['សួស្តី!', 'ខ្ញុំសុខសប្បាយ។', 'អ្នកវិញ?', 'នេះជាចុងបញ្ចប់៕']);
});

test('keeps decimals, domains, abbreviations and initials together', () => {
  assert.deepEqual(run('Pi is 3.14 roughly. Visit example.com today. Dr. Smith met J. K. Rowling. Done.'), [
    'Pi is 3.14 roughly.',
    'Visit example.com today.',
    'Dr. Smith met J. K. Rowling.',
    'Done.',
  ]);
});

test('keeps closing quotes and runs of marks with their sentence', () => {
  assert.deepEqual(run('He said "stop." Then left?! Wow... ok'), ['He said "stop."', 'Then left?!', 'Wow...', 'ok']);
});

test('treats newlines as boundaries', () => {
  assert.deepEqual(run('First line\nSecond line\n\nThird'), ['First line', 'Second line', 'Third']);
});

test('does not split a leading list number', () => {
  assert.deepEqual(run('1. Paris is lovely. 2. Rome too.'), ['1. Paris is lovely.', '2. Rome too.']);
});

test('breaks a long first sentence at a comma so speech starts early', () => {
  const pieces = run(
    'Well, the thing about the weather this week in Phnom Penh, is that it keeps changing every afternoon without warning.',
  );
  assert.ok(pieces.length >= 2, `expected an early break, got ${JSON.stringify(pieces)}`);
  assert.ok(pieces[0].endsWith(','));
});

test('never splits a number like 1,000 at the comma', () => {
  const pieces = run('We counted about 1,000 people at the event last night and more were arriving later on.', 1);
  assert.ok(pieces.every((p) => !p.endsWith('1,')), JSON.stringify(pieces));
});

test('hard-caps very long text without punctuation', () => {
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
  const pieces = run(words, 7);
  assert.ok(pieces.length > 1);
  assert.ok(pieces.every((p) => p.length <= 400));
  assert.equal(pieces.join(' '), words);
});

test('keeps all the text', () => {
  const text = 'One. Two! Three? ៕ Four… five, six; seven: eight. 3.5 km. e.g. this.';
  const pieces = run(text, 2);
  assert.equal(pieces.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '));
});

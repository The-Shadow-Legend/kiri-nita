import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WAKE_PHRASES, cleanWakePhrases, compileWakePhrases, findWakePhrase } from '../server/wake.js';

const phrases = compileWakePhrases(DEFAULT_WAKE_PHRASES);
const find = (text) => findWakePhrase(text, phrases);

test('the default wake phrases are the ones asked for', () => {
  assert.deepEqual([...DEFAULT_WAKE_PHRASES], ['Hey Kiri', 'Kiri talk', "Let's start"]);
});

test('a wake phrase on its own wakes without a request', () => {
  assert.deepEqual(find('Hey Kiri'), { phrase: 'Hey Kiri', wakeOnly: true });
  assert.deepEqual(find('hey, kiri!'), { phrase: 'Hey Kiri', wakeOnly: true });
  assert.deepEqual(find('Kiri talk.'), { phrase: 'Kiri talk', wakeOnly: true });
  assert.deepEqual(find("Let's start"), { phrase: "Let's start", wakeOnly: true });
  assert.deepEqual(find('lets start'), { phrase: "Let's start", wakeOnly: true });
});

test('a wake phrase followed by a request wakes and keeps the request', () => {
  assert.deepEqual(find("Hey Kiri, what's the weather today?"), { phrase: 'Hey Kiri', wakeOnly: false });
  assert.deepEqual(find('Kiri talk to me about Angkor Wat'), { phrase: 'Kiri talk', wakeOnly: false });
  assert.equal(find("Let's start the lesson").wakeOnly, false);
  assert.equal(find('Hey Kiri តើម៉ោងប៉ុន្មានហើយ').wakeOnly, false);
});

test('the longest matching phrase decides whether anything followed', () => {
  // "Hey Kiri talk" is two wake phrases back to back, not a request to "talk".
  assert.deepEqual(find('Hey Kiri talk'), { phrase: 'Kiri talk', wakeOnly: true });
});

test('small recognition slips still match', () => {
  assert.equal(find('Hey Keri')?.phrase, 'Hey Kiri');
  assert.equal(find('Hey Kiry, play music')?.phrase, 'Hey Kiri');
  assert.equal(find('Heykiri')?.phrase, 'Hey Kiri');
  assert.equal(find('Kiri tolk')?.phrase, 'Kiri talk');
  assert.equal(find('Kiri tok'), null); // two letters off is too far for a short phrase
  assert.equal(find('Lets star')?.phrase, "Let's start");
  assert.equal(find('Um, hey Kiri')?.phrase, 'Hey Kiri');
  assert.equal(find("Okay, let's start")?.phrase, "Let's start");
});

test('another greeting works in place of the one in the phrase', () => {
  assert.equal(find('Hi Kiri')?.phrase, 'Hey Kiri');
  assert.equal(find('Hello Kiri, are you there?')?.phrase, 'Hey Kiri');
  assert.equal(find('OK Kiri')?.phrase, 'Hey Kiri');
});

test('the name written in Khmer script is accepted', () => {
  assert.equal(find('Hey គិរី')?.phrase, 'Hey Kiri');
  assert.equal(find('ហេ គីរី')?.phrase, 'Hey Kiri');
  assert.deepEqual(find('គិរី talk'), { phrase: 'Kiri talk', wakeOnly: true });
});

test('ordinary speech does not wake it', () => {
  for (const text of [
    'What is the weather today?',
    'Kirirom is a nice place to visit', // the name alone is not a wake phrase
    'Hey kid, come here',
    'Hey Kerry',
    'I talked to him yesterday',
    'Let me start the car',
    'We should let the stars come out',
    'សួស្តី តើអ្នកសុខសប្បាយទេ',
    '',
  ]) {
    assert.equal(find(text), null, text);
  }
});

test('the phrase must come at the start of what was said', () => {
  assert.equal(find('I was telling my brother about this and then hey Kiri'), null);
  assert.equal(find('Sorry to bother you again, hey Kiri'), null);
});

test('custom phrases work, and a name on its own can be one', () => {
  const custom = compileWakePhrases(['Jarvis', 'ជំរាបសួរ គិរី']);
  assert.deepEqual(findWakePhrase('Jarvis, lights on', custom), { phrase: 'Jarvis', wakeOnly: false });
  assert.equal(findWakePhrase('Jarvi', custom)?.phrase, 'Jarvis');
  assert.equal(findWakePhrase('ជំរាបសួរ គិរី', custom)?.wakeOnly, true);
  assert.equal(findWakePhrase('Hey Kiri', custom), null);
});

test('phrase lists are cleaned: trimmed, de-duplicated and capped', () => {
  assert.deepEqual(cleanWakePhrases(['  Hey   Kiri ', 'hey kiri', 'HEY, KIRI!', '', 'ok', 42, "Let's start"]), [
    'Hey Kiri',
    "Let's start",
  ]);
  assert.equal(cleanWakePhrases(Array.from({ length: 30 }, (_, i) => `phrase number ${i}`)).length, 10);
  assert.deepEqual(cleanWakePhrases('Hey Kiri'), []);
  assert.deepEqual(compileWakePhrases([]), []);
  assert.equal(findWakePhrase('Hey Kiri', []), null);
});

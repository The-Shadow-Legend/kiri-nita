import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toSpeakable } from '../server/speakable.js';
import { echoContainment, isLikelyEcho, normalizeForMatch } from '../server/echo-guard.js';

test('toSpeakable strips markdown, links and emoji', () => {
  assert.equal(toSpeakable('**Bold** and *italic* and `code` 🎉'), 'Bold and italic and code');
  assert.equal(toSpeakable('See [the docs](https://example.com) or https://x.y/z now'), 'See the docs or now');
  assert.equal(toSpeakable('## Heading\n- item one\n- item two'), 'Heading item one item two');
  assert.equal(toSpeakable('1. First thing'), 'First thing');
  assert.equal(toSpeakable('snake_case_name stays'), 'snake_case_name stays');
  assert.equal(toSpeakable('2 * 3 * 4 = 24'), '2 * 3 * 4 = 24');
});

test('toSpeakable keeps Khmer text intact', () => {
  const khmer = 'សួស្តី! ខ្ញុំឈ្មោះ Jarvis។';
  assert.equal(toSpeakable(khmer), khmer);
});

test('toSpeakable returns empty for punctuation-only pieces', () => {
  assert.equal(toSpeakable('---'), '');
  assert.equal(toSpeakable(' ** '), '');
  assert.equal(toSpeakable('🙂'), '');
});

test('normalizeForMatch drops case, spaces and punctuation but keeps Khmer marks', () => {
  assert.equal(normalizeForMatch('Hello, World!'), 'helloworld');
  assert.equal(normalizeForMatch('ខ្ញុំ សុខ។'), 'ខ្ញុំសុខ');
});

test('echo detection recognises the assistant hearing itself', () => {
  const said = 'The weather in Phnom Penh today is hot and sunny, around thirty four degrees.';
  assert.ok(isLikelyEcho('weather in phnom penh today is hot', said));
  // The recognizer may write spoken numbers as digits; that is still echo.
  assert.ok(isLikelyEcho('around 34 degrees', said));
  assert.ok(!isLikelyEcho('what about tomorrow in Siem Reap', said));
  assert.ok(!isLikelyEcho('stop', said), 'too short to judge');
  assert.ok(!isLikelyEcho('anything', ''), 'no reference');
});

test('echo detection works for Khmer', () => {
  const said = 'ថ្ងៃនេះអាកាសធាតុនៅភ្នំពេញក្តៅ ហើយមានពន្លឺថ្ងៃខ្លាំង។';
  assert.ok(isLikelyEcho('អាកាសធាតុនៅភ្នំពេញក្តៅ', said));
  assert.ok(!isLikelyEcho('ចុះថ្ងៃស្អែកនៅសៀមរាបវិញ', said));
  assert.ok(echoContainment('ភ្នំពេញ', said) > 0.9);
});

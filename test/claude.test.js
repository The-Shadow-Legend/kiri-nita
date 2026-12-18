import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  JOB_TOOLS,
  SESSION_TOOLS,
  SETTINGS_TOOLS,
  buildSystemPrompt,
  effortFor,
  modelCaps,
  plainHistory,
  sanitizeFallbackContent,
  setupId,
} from '../server/claude.js';
import { sanitizeSettings, DEFAULT_SETTINGS, MAX_PERSONA_CHARS } from '../server/session.js';
import { codeId } from '../server/build.js';

test('modelCaps picks features per model', () => {
  assert.deepEqual(modelCaps('claude-opus-5-5'), {
    modern: true,
    effort: true,
    effortMax: true,
    effortXhigh: true,
    compaction: true,
    webSearchType: 'web_search_20260318',
    sandbox: true,
    fallbacks: true,
  });
  assert.equal(modelCaps('claude-haiku-4-5').modern, false);
  assert.equal(modelCaps('claude-haiku-4-5').sandbox, false);
  assert.equal(modelCaps('claude-haiku-5-5').compaction, true);
  assert.equal(modelCaps('claude-haiku-4-5').effort, false);
  assert.equal(modelCaps('claude-haiku-4-5').webSearchType, 'web_search_20250305');
  assert.equal(modelCaps('claude-opus-4-5').effort, true);
  assert.equal(modelCaps('claude-opus-4-5').compaction, false);
});

test('a model is asked for the thinking effort that was chosen, or the deepest it has below that', () => {
  const caps = (model) => modelCaps(model);
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(effortFor(effort, caps('claude-opus-5-5')), effort);
    assert.equal(effortFor(effort, caps('claude-fable-5-2')), effort);
    assert.equal(effortFor(effort, caps('claude-haiku-4-5')), '', 'a model without the setting is not sent it');
  }
  // Claude 4.6 has "max" but not "xhigh"; Opus 4.5 has neither.
  assert.equal(effortFor('xhigh', caps('claude-opus-4-6')), 'high');
  assert.equal(effortFor('max', caps('claude-sonnet-4-6')), 'max');
  assert.equal(effortFor('xhigh', caps('claude-opus-4-5')), 'high');
  assert.equal(effortFor('max', caps('claude-opus-4-5')), 'high');
  assert.equal(effortFor('medium', caps('claude-opus-4-5')), 'medium');
  // Nothing chosen, or a word that is not a level: the model's own default.
  for (const none of ['', 'none', 'HIGH', undefined, null, 3]) assert.equal(effortFor(none, caps('claude-opus-5-5')), '');
});

test('the instructions ask for complete, well-thought answers, worded for the ear', () => {
  const now = new Date('2026-12-17T03:00:00Z');
  const prompt = buildSystemPrompt({ name: 'Kiri', webSearch: true, files: true, now });
  // Not the short answers of before: the question decides how long an answer is.
  assert.doesNotMatch(prompt, /Most replies are one to three short sentences/);
  assert.match(prompt, /Give your best thinking every time/);
  assert.match(prompt, /A greeting, a quick fact or a yes-or-no question takes one to three short sentences/);
  assert.match(prompt, /takes a complete answer: your conclusion first/);
  assert.match(prompt, /write the whole piece with care/);
  assert.match(prompt, /Make every file a finished piece of work/);
  assert.match(prompt, /search more than once when one search does not settle it/);
  // Still speech: none of that is a licence for markdown.
  assert.match(prompt, /no markdown/);
  // What it offers for a long answer depends on whether it can make files.
  assert.match(prompt, /offer to put all of it in a file/);
  const noFiles = buildSystemPrompt({ name: 'Kiri', webSearch: true, files: false, now });
  assert.doesNotMatch(noFiles, /in a file/);
  assert.match(noFiles, /offer to go through the rest part by part/);
  // The user's own instructions follow whole, with a word on layouts that can't be spoken.
  const long = `Call me Dara.\n${'Think like a strategic advisor. '.repeat(400)}THE END`;
  const withPersona = buildSystemPrompt({ name: 'Kiri', webSearch: true, persona: long, now });
  assert.match(withPersona, /The user's instructions for you follow\. Where they ask for a written layout/);
  assert.ok(withPersona.endsWith('THE END'));
  assert.ok(withPersona.includes(long));
});

test('the id of the instructions and tools is steady, and changes with the skills', () => {
  const none = setupId();
  assert.match(none, /^[0-9a-f]{16}$/);
  assert.equal(setupId(), none);
  assert.equal(setupId([]), none);
  const one = setupId(['short-video (Short science video). Use it when: asked.']);
  assert.notEqual(one, none);
  assert.equal(setupId(['short-video (Short science video). Use it when: asked.']), one);
  assert.notEqual(setupId(['short-video (Short science video). Use it when: asked for one.']), one, 'a skill that was reworded');
  assert.notEqual(setupId(['a', 'b']), setupId(['b', 'a']));
  // What differs between conversations is no part of it.
  assert.equal(JSON.stringify(SETTINGS_TOOLS).includes('Today is'), false);
  assert.equal(JSON.stringify(SESSION_TOOLS).includes('Today is'), false);
  assert.equal(JSON.stringify(JOB_TOOLS).includes('Today is'), false);
});

test('the words of a conversation are kept without the machinery around them', () => {
  const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
  const searched = [
    { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'weather phnom penh' } },
    { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://example.com', title: 'x', encrypted_content: 'e' }] },
  ];
  const messages = [
    { role: 'user', content: 'What is the weather?' },
    {
      role: 'assistant',
      content: [
        thinking,
        { type: 'text', text: 'Let me check.' },
        ...searched,
        { type: 'text', text: 'It is ', citations: null },
        { type: 'text', text: 'thirty-one degrees.', citations: [{ type: 'web_search_result_location', url: 'https://example.com', encrypted_index: 'i' }] },
      ],
    },
    // A note from the app in front of the user's words.
    { role: 'user', content: [{ type: 'text', text: '[Voice system note: the date is now Friday, December 18, 2026.]' }, { type: 'text', text: 'Change your voice to Bora' }] },
    // A tool round: the call, its answer, and what was said after it.
    { role: 'assistant', content: [thinking, { type: 'tool_use', id: 'toolu_1', name: 'set_voice', input: { voice: 'Bora' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Your voice is now Bora (male).' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Done, this is Bora.' }] },
    // A question that was interrupted before anything was said, and the next one.
    { role: 'user', content: 'Tell me a story' },
    { role: 'user', content: 'No, a poem' },
    // A reply in two messages: a long tool call was paused and resumed.
    { role: 'assistant', content: [{ type: 'text', text: 'One moment.' }, { type: 'server_tool_use', id: 'srvtoolu_2', name: 'code_execution', input: { code: '…' } }] },
    { role: 'assistant', content: [{ type: 'code_execution_tool_result', tool_use_id: 'srvtoolu_2', content: {} }, { type: 'text', text: 'ផ្កាឈូករីកក្នុងបឹង។' }] },
  ];
  const before = JSON.stringify(messages);
  assert.deepEqual(plainHistory(messages), [
    { role: 'user', content: 'What is the weather?' },
    { role: 'assistant', content: 'Let me check. It is thirty-one degrees.' },
    { role: 'user', content: '[Voice system note: the date is now Friday, December 18, 2026.]\nChange your voice to Bora' },
    { role: 'assistant', content: 'Done, this is Bora.' },
    { role: 'user', content: 'Tell me a story\n\nNo, a poem' },
    { role: 'assistant', content: 'One moment. ផ្កាឈូករីកក្នុងបឹង។' },
  ]);
  assert.equal(JSON.stringify(messages), before, 'the stored history is not changed');

  // After a recap, the history is the recap and what came after it.
  const recapped = [
    { role: 'assistant', content: [{ type: 'compaction', content: '<summary>The user is Dara. We talked about a poem.</summary>' }, thinking, { type: 'text', text: 'Here it is.' }] },
    { role: 'user', content: 'Thanks' },
    { role: 'assistant', content: [{ type: 'text', text: 'Any time.' }] },
  ];
  assert.deepEqual(plainHistory(recapped), [
    {
      role: 'user',
      content:
        '[Voice system note: the earlier part of this conversation was replaced by this recap, which you wrote yourself.]\n<summary>The user is Dara. We talked about a poem.</summary>',
    },
    { role: 'assistant', content: 'Here it is.' },
    { role: 'user', content: 'Thanks' },
    { role: 'assistant', content: 'Any time.' },
  ]);
  // A recap in the middle (not yet tidied away) still hides what came before it.
  assert.equal(plainHistory([{ role: 'user', content: 'old' }, { role: 'assistant', content: [{ type: 'text', text: 'older answer' }] }, ...recapped]).length, 4);

  // It always starts with the user, and nothing empty is left in it.
  assert.deepEqual(plainHistory([{ role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] }]), [
    { role: 'user', content: '[Voice system note: the conversation goes on from here.]' },
    { role: 'assistant', content: 'Hello.' },
  ]);
  assert.deepEqual(plainHistory([{ role: 'user', content: '  ' }, { role: 'assistant', content: [thinking] }]), []);
  for (const nothing of [undefined, null, 'x', [], [null], [{ role: 'user' }]]) assert.deepEqual(plainHistory(nothing), []);
});

test('the id of the app\'s code changes when a code file changes, and only then', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 's2s-build-'));
  try {
    mkdirSync(path.join(root, 'server'));
    mkdirSync(path.join(root, 'public', 'deep'), { recursive: true });
    writeFileSync(path.join(root, 'server', 'index.js'), 'one');
    writeFileSync(path.join(root, 'public', 'app.js'), 'two');
    writeFileSync(path.join(root, 'public', 'deep', 'page.html'), 'three');
    const first = codeId(root);
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.equal(codeId(root), first);
    // What is not code does not count: a picture, a file the system leaves behind, the data folder.
    writeFileSync(path.join(root, 'public', 'Thumbs.db'), 'x');
    writeFileSync(path.join(root, 'public', 'icon.svg'), '<svg/>');
    mkdirSync(path.join(root, 'data'));
    writeFileSync(path.join(root, 'data', 'conversation.json'), '{}');
    assert.equal(codeId(root), first);
    // A changed file, a new one and a renamed one each count.
    writeFileSync(path.join(root, 'public', 'deep', 'page.html'), 'three!');
    const second = codeId(root);
    assert.notEqual(second, first);
    writeFileSync(path.join(root, 'server', 'new.js'), '');
    const third = codeId(root);
    assert.notEqual(third, second);
    writeFileSync(path.join(root, 'public', 'deep', 'page.html'), 'three');
    rmSync(path.join(root, 'server', 'new.js'));
    assert.equal(codeId(root), first, 'put back as it was');
    // A folder that is not there is no error.
    assert.match(codeId(path.join(root, 'nowhere')), /^[0-9a-f]{16}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('system prompt is speech-first and stable for the same inputs', () => {
  const now = new Date('2026-12-17T03:00:00Z');
  const a = buildSystemPrompt({ name: 'Jarvis', webSearch: true, timeZone: 'Asia/Phnom_Penh', now });
  const b = buildSystemPrompt({ name: 'Jarvis', webSearch: true, timeZone: 'Asia/Phnom_Penh', now });
  assert.equal(a, b);
  assert.match(a, /You are Jarvis/);
  assert.match(a, /no markdown/);
  assert.match(a, /Khmer/);
  assert.match(a, /search the web/);
  assert.match(a, /Thursday, December 17, 2026/);
  assert.doesNotMatch(buildSystemPrompt({ name: 'Kiri', webSearch: false, now }), /search the web/);
  assert.match(buildSystemPrompt({ name: 'Kiri', webSearch: false, persona: 'Call me boss.', now }), /Call me boss\./);
});

test('sanitizeFallbackContent leaves normal replies alone', () => {
  const content = [
    { type: 'thinking', thinking: '', signature: 'x' },
    { type: 'text', text: 'Hi' },
  ];
  assert.equal(sanitizeFallbackContent(content), content);
});

test('sanitizeFallbackContent drops model-internal blocks before the fallback boundary', () => {
  const content = [
    { type: 'thinking', thinking: '', signature: 'a' },
    { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
    { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
    { type: 'server_tool_use', id: 'srv_2', name: 'web_search', input: {} }, // unpaired
    { type: 'text', text: 'Partial' },
    { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
    { type: 'thinking', thinking: '', signature: 'b' },
    { type: 'text', text: 'Rest' },
  ];
  assert.deepEqual(
    sanitizeFallbackContent(content).map((b) => b.type),
    ['server_tool_use', 'web_search_tool_result', 'text', 'fallback', 'thinking', 'text'],
  );
});

test('sanitizeSettings clamps and validates browser input', () => {
  const s = sanitizeSettings({
    voice: '  Maly ',
    language: 'km-KH,en-US',
    speed: 3,
    style: 'x'.repeat(300),
    assistantName: '',
    inputMode: 'nonsense',
    bargeIn: false,
    timeZone: 'Asia/Phnom_Penh',
    vocabulary: ['Kiri', 42, '  ', 'Blizzer'],
  });
  assert.equal(s.voice, 'Maly');
  assert.equal(s.language, 'km-KH,en-US');
  assert.equal(s.speed, 1.2);
  assert.equal(s.style.length, 100);
  assert.equal(s.assistantName, DEFAULT_SETTINGS.assistantName);
  assert.equal(s.inputMode, 'handsfree');
  assert.equal(s.bargeIn, false);
  assert.equal(s.timeZone, 'Asia/Phnom_Penh');
  assert.deepEqual(s.vocabulary, ['Kiri', 'Blizzer']);
  assert.equal(sanitizeSettings({ language: 'km-KH; DROP' }).language, DEFAULT_SETTINGS.language);
  assert.equal(sanitizeSettings({ language: 'auto' }).language, 'auto');
});

test('the thinking effort is one of the levels, and the user\'s instructions may be long', () => {
  // Full quality, unless this computer's own .env says otherwise.
  const own = (process.env.ASSISTANT_EFFORT ?? '').trim().toLowerCase();
  assert.equal(DEFAULT_SETTINGS.effort, ['low', 'medium', 'high', 'xhigh', 'max'].includes(own) ? own : 'high');
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) assert.equal(sanitizeSettings({ effort }).effort, effort);
  for (const bad of ['', 'none', 'HIGH', 'ultra', 3, null, ['high']]) {
    assert.equal(sanitizeSettings({ effort: bad }, { ...DEFAULT_SETTINGS, effort: 'medium' }).effort, 'medium');
  }
  // A whole page of instructions gets through; there is still an end to it.
  assert.equal(MAX_PERSONA_CHARS, 20_000);
  const master = `# Master Prompt\n${'Always think it through. '.repeat(300)}`.trim();
  assert.ok(master.length > 7000);
  assert.equal(sanitizeSettings({ persona: master }).persona, master);
  assert.equal(sanitizeSettings({ persona: 'ក'.repeat(30_000) }).persona.length, 20_000);
});

test('network certificate problems are recognised through nested causes', async () => {
  const { isCertificateError } = await import('../server/net.js');
  const nested = new Error('Connection error', {
    cause: new TypeError('fetch failed', { cause: Object.assign(new Error('self-signed'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }) }),
  });
  assert.equal(isCertificateError(nested), true);
  assert.equal(isCertificateError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), false);
  assert.equal(isCertificateError(null), false);
});

test('describeClaudeError explains errors that arrive inside a stream', async () => {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { describeClaudeError } = await import('../server/claude.js');
  const body = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  const err = new Anthropic.APIError(undefined, body, undefined, new Headers());
  assert.match(describeClaudeError(err, 'claude-opus-5-5'), /overloaded/);
});

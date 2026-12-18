// The conversation with Claude over time: notes about a new date or new
// settings, saving and continuing, and recaps. Runs against a local stand-in
// for the Claude API; no real API calls are made.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  ClaudeConversation,
  RECAP_INSTRUCTIONS,
  buildSystemPrompt,
  contextSize,
  formatDate,
  latestRecap,
  setupId,
} from '../server/claude.js';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../server/session.js';

const requests = []; // request bodies, in order
const replies = []; // what the stand-in answers next: { text, recap, stopReason, usage }
let server;
let savedBaseUrl;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const reply = replies.shift() ?? { text: 'Okay.' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sse = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    sse('message_start', {
      message: {
        id: `msg_${requests.length}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    });
    let index = 0;
    if (reply.recap !== undefined) {
      sse('content_block_start', { index, content_block: { type: 'compaction', content: null, encrypted_content: null } });
      sse('content_block_delta', { index, delta: { type: 'compaction_delta', content: reply.recap, encrypted_content: null } });
      sse('content_block_stop', { index });
      index++;
    }
    sse('content_block_start', { index, content_block: { type: 'text', text: '' } });
    sse('content_block_delta', { index, delta: { type: 'text_delta', text: reply.text ?? '' } });
    sse('content_block_stop', { index });
    sse('message_delta', {
      delta: { stop_reason: reply.stopReason ?? 'end_turn', stop_sequence: null },
      usage: { output_tokens: 20, ...reply.usage },
    });
    sse('message_stop');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  savedBaseUrl = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  if (savedBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
  else process.env.ANTHROPIC_BASE_URL = savedBaseUrl;
  server.close();
});

const ZONE = 'Asia/Phnom_Penh';
const day = (n) => new Date(Date.UTC(2026, 11, n, 3, 0)); // 10:00 in Phnom Penh on December n

/** A conversation whose clock the test controls. */
function conversation(extra = {}) {
  const clock = { now: day(17) };
  const chat = new ClaudeConversation({
    apiKey: 'sk-ant-test',
    model: 'claude-opus-5-5',
    effort: 'low',
    maxTokens: 1000,
    system: buildSystemPrompt({ name: 'Kiri', webSearch: true, timeZone: ZONE, now: clock.now, memory: true }),
    webSearch: true,
    timeZone: ZONE,
    recapAt: 900_000,
    cacheTtl: '1h',
    now: () => clock.now,
    ...extra,
  });
  return { chat, clock };
}

const lastRequest = () => requests.at(-1);

test('Claude is told once when the date changes', async () => {
  const { chat, clock } = conversation();
  assert.equal(chat.started, false);
  await chat.reply({ userText: 'Hello' });
  assert.equal(chat.started, true);
  assert.deepEqual(lastRequest().messages, [{ role: 'user', content: 'Hello' }]);
  assert.match(lastRequest().system, /Today is Thursday, December 17, 2026\./);

  clock.now = day(18);
  await chat.reply({ userText: 'Good morning' });
  assert.deepEqual(lastRequest().messages.at(-1).content, [
    { type: 'text', text: '[Voice system note: the date is now Friday, December 18, 2026.]' },
    { type: 'text', text: 'Good morning' },
  ]);

  await chat.reply({ userText: 'And one more thing' });
  assert.equal(lastRequest().messages.at(-1).content, 'And one more thing');
  // Earlier messages go back exactly as they were sent, note included.
  assert.equal(lastRequest().messages[2].content[0].text, '[Voice system note: the date is now Friday, December 18, 2026.]');
  assert.match(lastRequest().system, /Today is Thursday, December 17, 2026\./, 'the system prompt never changes');
});

test('a stored conversation continues exactly where it stopped, days later', async () => {
  const { chat } = conversation();
  await chat.reply({ userText: 'My sister is called Sokha.' });
  chat.noteInterruption('Nice');
  const sentBefore = lastRequest();

  // An unfinished turn is not part of what gets stored.
  chat.messages.push({ role: 'user', content: 'half a turn' });
  chat.turnStart = chat.messages.length - 1;
  assert.equal(chat.toJSON().messages.length, 2);
  chat.messages.pop();
  chat.turnStart = -1;

  const stored = JSON.parse(JSON.stringify(chat.toJSON())); // as it comes back from disk
  assert.ok(!JSON.stringify(stored).includes('sk-ant-test'), 'no key in what is stored');

  const later = { now: day(20) };
  const resumed = ClaudeConversation.restore(stored, {
    apiKey: 'sk-ant-test',
    effort: 'low',
    maxTokens: 1000,
    timeZone: ZONE,
    recapAt: 500_000,
    cacheTtl: '5m',
    now: () => later.now,
  });
  assert.equal(resumed.started, true);
  replies.push({ text: 'Sokha.' });
  await resumed.reply({ userText: "What is my sister's name?" });
  const sent = lastRequest();
  assert.equal(sent.model, 'claude-opus-5-5');
  assert.equal(sent.system, sentBefore.system);
  assert.deepEqual(sent.tools, sentBefore.tools);
  assert.deepEqual(sent.messages.slice(0, 2), stored.messages);
  assert.deepEqual(
    sent.messages[2].content.map((block) => block.text),
    [
      '[Voice system note: the date is now Sunday, December 20, 2026.]',
      '[Voice system note: the user interrupted your previous reply. They heard it only up to: "Nice"]',
      "What is my sister's name?",
    ],
  );
  // What is not part of the history comes from the current settings.
  assert.deepEqual(sent.cache_control, { type: 'ephemeral' });
  assert.deepEqual(sent.context_management.edits[0].trigger, { type: 'input_tokens', value: 500_000 });
});

test('how hard Claude thinks goes with every request, and can change between two replies', async () => {
  const { chat } = conversation({ effort: 'high' });
  await chat.reply({ userText: 'Plan my week' });
  assert.deepEqual(lastRequest().output_config, { effort: 'high' });
  chat.effort = 'low'; // the user chose "Quick" in Settings
  await chat.reply({ userText: 'Thanks' });
  assert.deepEqual(lastRequest().output_config, { effort: 'low' });
  // Nothing else about the conversation moved: the history went back as it was.
  assert.deepEqual(lastRequest().messages.slice(0, 2), chat.messages.slice(0, 2));
  // A level this model does not have becomes the deepest one below it.
  chat.effort = 'xhigh';
  chat.switchModel('claude-opus-4-6');
  await chat.reply({ userText: 'And now?' });
  assert.deepEqual(lastRequest().output_config, { effort: 'high' });
  // Nothing chosen: the model's own default.
  chat.effort = '';
  await chat.reply({ userText: 'Okay' });
  assert.equal(lastRequest().output_config, undefined);
  // It is no part of what is stored: the next session brings its own.
  assert.equal(JSON.stringify(chat.toJSON()).includes('effort'), false);
});

test('a conversation stored by an older version of the app is carried over to the instructions and tools of now', async () => {
  // As the app stored it before it could change its voice by asking: its own
  // old instructions, web search as its only tool, and the API's blocks.
  const thinking = { type: 'thinking', thinking: '', signature: 'EqQBCkYIBxgC' };
  const stored = JSON.parse(
    JSON.stringify({
      model: 'claude-opus-5-5',
      system: 'You are kiritalk, a personal voice assistant. Most replies are one to three short sentences.',
      tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }],
      messages: [
        { role: 'user', content: 'Hey Kiri, can you change voice from Bora to Neary?' },
        { role: 'assistant', content: [thinking, { type: 'text', text: 'I cannot change my voice directly. You can pick one in Settings.' }] },
        { role: 'user', content: 'What is the weather?' },
        {
          role: 'assistant',
          content: [
            thinking,
            { type: 'text', text: 'Let me check.' },
            { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'weather' } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
            { type: 'text', text: 'Thirty-one degrees.', citations: [{ type: 'web_search_result_location', encrypted_index: 'x' }] },
          ],
        },
      ],
      pendingNote: '[Voice system note: the user interrupted your previous reply. They heard it only up to: "Thirty-one"]',
      settingsChange: { name: 'kiri nita' },
      dateNote: 'Thursday, December 17, 2026',
      contextTokens: 4321,
    }),
  );
  const now = day(18);
  const system = buildSystemPrompt({ name: 'kiri nita', webSearch: true, timeZone: ZONE, now, memory: true, files: true, settings: true });
  const carried = ClaudeConversation.carryOver(stored, {
    apiKey: 'sk-ant-test',
    model: 'claude-fable-5-2', // the one chosen now; the conversation starts on the one it ran on
    effort: 'high',
    maxTokens: 1000,
    system,
    webSearch: true,
    files: true,
    settingsTools: true,
    setup: setupId(),
    timeZone: ZONE,
    recapAt: 900_000,
    cacheTtl: '1h',
    now: () => now,
  });
  assert.equal(carried.started, true);
  assert.equal(carried.model, 'claude-opus-5-5');
  assert.equal(carried.contextTokens, 4321);
  assert.equal(carried.lenient, false);

  replies.push({ text: 'Done.' });
  await carried.reply({ userText: 'Change your voice to Neary' });
  const sent = lastRequest();
  // The instructions and tools are the ones of now.
  assert.equal(sent.system, system);
  assert.deepEqual(
    sent.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model'],
  );
  assert.equal(sent.tools[0].max_uses, 5);
  assert.deepEqual(sent.output_config, { effort: 'high' });
  // What was said is all there, as plain text: nothing is left that was tied to the old instructions.
  assert.deepEqual(sent.messages.slice(0, 4), [
    { role: 'user', content: 'Hey Kiri, can you change voice from Bora to Neary?' },
    { role: 'assistant', content: 'I cannot change my voice directly. You can pick one in Settings.' },
    { role: 'user', content: 'What is the weather?' },
    { role: 'assistant', content: 'Let me check. Thirty-one degrees.' },
  ]);
  assert.equal(JSON.stringify(sent.messages).includes('thinking'), false);
  assert.equal(JSON.stringify(sent.messages).includes('srvtoolu_1'), false);
  assert.equal(sent.thinking, undefined, 'and so nothing has to be left out by the API');
  // Claude is told once, in front of the user's words, after the notes that were waiting.
  const told = sent.messages[4].content.map((block) => block.text);
  assert.equal(told.length, 3);
  assert.equal(told[0], '[Voice system note: the user interrupted your previous reply. They heard it only up to: "Thirty-one"]');
  assert.match(told[1], /^\[Voice system note: the app or its skills were updated since this conversation began, and the conversation was carried over\./);
  assert.match(told[1], /If you said earlier that you could not do something, such as changing your voice, that may no longer be true/);
  assert.equal(told[2], 'Change your voice to Neary');
  // The name it was given meanwhile is in the new instructions, so it is not told again as a change.
  assert.equal(told.some((text) => /changed your settings/.test(text)), false);
  // The date of now is in the new instructions too.
  assert.equal(told.some((text) => /the date is now/.test(text)), false);

  // From here on it is a conversation like any other: stored with the id of its instructions and tools…
  const again = JSON.parse(JSON.stringify(carried.toJSON()));
  assert.equal(again.setup, setupId());
  assert.equal(again.system, system);
  assert.equal(again.messages.length, 6);
  // …and picked up exactly as it is, with no second note.
  const resumed = ClaudeConversation.restore(again, { apiKey: 'sk-ant-test', maxTokens: 1000, timeZone: ZONE, now: () => now });
  assert.equal(resumed.setup, setupId());
  await resumed.reply({ userText: 'Thank you' });
  assert.equal(lastRequest().messages.at(-1).content, 'Thank you');
  assert.deepEqual(lastRequest().messages.slice(0, 6), again.messages);
});

test('a conversation that was recapped is carried over from its recap', async () => {
  const stored = {
    model: 'claude-sonnet-5-5',
    system: 'old instructions',
    tools: [],
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'compaction', content: '<summary>The user is Dara. He asked for a poem about rain.</summary>' },
          { type: 'text', text: 'Here is the poem.' },
        ],
      },
    ],
    appNotes: ['[Voice system note: the job j1 has finished.]'],
    contextTokens: 60_000,
  };
  const carried = ClaudeConversation.carryOver(stored, {
    apiKey: 'sk-ant-test',
    model: 'claude-opus-5-5',
    maxTokens: 1000,
    system: 'new instructions',
    settingsTools: true,
    setup: 'abc',
  });
  assert.equal(carried.model, 'claude-sonnet-5-5');
  await carried.reply({ userText: 'One more, please' });
  const sent = lastRequest();
  assert.equal(sent.system, 'new instructions');
  assert.deepEqual(sent.messages.slice(0, 2), [
    {
      role: 'user',
      content:
        '[Voice system note: the earlier part of this conversation was replaced by this recap, which you wrote yourself.]\n<summary>The user is Dara. He asked for a poem about rain.</summary>',
    },
    { role: 'assistant', content: 'Here is the poem.' },
  ]);
  // News that was waiting for Claude is still told, before the note about the update.
  assert.deepEqual(
    sent.messages[2].content.map((block) => block.text.slice(0, 50)),
    ['[Voice system note: the job j1 has finished.]', '[Voice system note: the app or its skills were upd', 'One more, please'],
  );
  // The recap that the app can show the user is the stored one; a later one comes from the API as before.
  assert.equal(latestRecap(carried.messages), '');

  // A stored conversation in which nothing was said yet has nothing to tell Claude about.
  const empty = ClaudeConversation.carryOver({ model: 'claude-opus-5-5', messages: [] }, { apiKey: 'sk-ant-test', maxTokens: 1000, system: 'new' });
  assert.equal(empty.started, false);
  assert.deepEqual(empty.appNotes, []);
});

test('changed settings are told in one note, and a declined turn does not lose it', async () => {
  const { chat, clock } = conversation();
  await chat.reply({ userText: 'Hi' });

  chat.noteSettings({ name: 'Jarvis' });
  chat.noteSettings({ persona: '  Keep it short.  ' });
  chat.noteSettings({ name: 'Kiri' }); // the last value wins
  clock.now = day(18);
  replies.push({ text: 'I', stopReason: 'refusal' });
  const declined = await chat.reply({ userText: 'Something that gets declined' });
  assert.deepEqual(declined, { stopReason: 'refusal', refused: true, recapped: false });
  assert.equal(chat.messages.length, 2, 'the declined exchange is not kept');
  assert.equal(JSON.parse(JSON.stringify(chat.toJSON())).settingsChange.name, 'Kiri', 'and it survives a restart');

  await chat.reply({ userText: 'What is your name?' });
  assert.deepEqual(
    lastRequest().messages.at(-1).content.map((block) => block.text),
    [
      '[Voice system note: the date is now Friday, December 18, 2026.]',
      '[Voice system note: the user changed your settings. Your name is now Kiri. Their instructions for you are now: Keep it short.]',
      'What is your name?',
    ],
  );

  chat.noteSettings({ persona: '' });
  await chat.reply({ userText: 'Okay' });
  assert.equal(
    lastRequest().messages.at(-1).content[0].text,
    '[Voice system note: the user changed your settings. They removed their instructions for you.]',
  );
  await chat.reply({ userText: 'Thanks' });
  assert.equal(lastRequest().messages.at(-1).content, 'Thanks');
});

test('after a recap, the recap stands in for everything before it', async () => {
  const { chat } = conversation();
  await chat.reply({ userText: 'One' });
  await chat.reply({ userText: 'Two' });
  assert.equal(latestRecap(chat.messages), '');

  let announced = 0;
  const spoken = [];
  replies.push({ recap: '<summary>They counted to three.</summary>', text: 'Three it is.' });
  const result = await chat.reply({
    userText: 'Three',
    onRecap: () => announced++,
    onText: (text) => spoken.push(text),
  });
  assert.equal(result.recapped, true);
  assert.equal(announced, 1);
  assert.deepEqual(spoken, ['Three it is.'], 'the recap is not text to speak');
  assert.equal(lastRequest().messages.length, 5, 'that request still carried the whole conversation');

  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].role, 'assistant');
  assert.deepEqual(chat.messages[0].content[0], {
    type: 'compaction',
    content: '<summary>They counted to three.</summary>',
    encrypted_content: null,
  });
  assert.equal(chat.started, true, 'a conversation that is only a recap has still started');
  assert.equal(latestRecap(chat.messages), '<summary>They counted to three.</summary>');

  const next = await chat.reply({ userText: 'Four' });
  assert.equal(next.recapped, false, 'an old recap is not reported again');
  assert.deepEqual(
    lastRequest().messages.map((m) => m.role),
    ['assistant', 'user'],
  );
  assert.equal(chat.messages.length, 3);

  // A second recap replaces the first.
  replies.push({ recap: '<summary>They counted to five.</summary>', text: 'Five.' });
  assert.equal((await chat.reply({ userText: 'Five' })).recapped, true);
  assert.equal(chat.messages.length, 1);
  assert.equal(latestRecap(chat.messages), '<summary>They counted to five.</summary>');
});

test('a recap that failed changes nothing', async () => {
  const { chat } = conversation();
  await chat.reply({ userText: 'One' });
  replies.push({ recap: null, text: 'Two.' }); // the API returns the block with no summary
  const result = await chat.reply({ userText: 'Two' });
  assert.equal(result.recapped, false);
  assert.equal(chat.messages.length, 4, 'the whole conversation is kept');
  assert.equal(latestRecap(chat.messages), '');
});

test('every request asks for the recap in the same way', async () => {
  const { chat } = conversation();
  await chat.reply({ userText: 'Hello' });
  const sent = lastRequest();
  assert.deepEqual(sent.cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(sent.context_management, {
    edits: [
      { type: 'compact_20260112', instructions: RECAP_INSTRUCTIONS, trigger: { type: 'input_tokens', value: 900_000 } },
    ],
  });
  assert.match(RECAP_INSTRUCTIONS, /inside <summary><\/summary> tags/);
  assert.match(RECAP_INSTRUCTIONS, /asked you to remember/);
  assert.match(RECAP_INSTRUCTIONS, /Do not call any tools while writing this recap; respond with text only\./);
});

test('conversation size comes from the last time Claude read it', () => {
  assert.equal(contextSize(undefined), 0);
  assert.equal(contextSize({ input_tokens: 12, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500, output_tokens: 88 }), 4600);
  // A turn with a web search reads the conversation twice; only the last read counts.
  assert.equal(
    contextSize({
      input_tokens: 9000,
      output_tokens: 300,
      iterations: [
        { type: 'message', input_tokens: 20, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 100 },
        { type: 'message', input_tokens: 800, cache_read_input_tokens: 4100, cache_creation_input_tokens: 0, output_tokens: 200 },
      ],
    }),
    5100,
  );
  // After a recap, the size is the recapped conversation, not what was read to write the recap.
  assert.equal(
    contextSize({
      input_tokens: 23_000,
      output_tokens: 1000,
      iterations: [
        { type: 'compaction', input_tokens: 180_000, output_tokens: 3500 },
        { type: 'message', input_tokens: 23_000, output_tokens: 1000 },
      ],
    }),
    24_000,
  );
});

test('the system prompt carries memory and notes only when there are any', () => {
  const now = day(17);
  const plain = buildSystemPrompt({ name: 'Kiri', webSearch: false, timeZone: ZONE, now });
  assert.doesNotMatch(plain, /saved|notes/i);
  const withMemory = buildSystemPrompt({
    name: 'Kiri',
    webSearch: false,
    timeZone: ZONE,
    now,
    memory: true,
    notes: '\n- The user is called Dara.\n',
    persona: 'Be brief.',
  });
  assert.match(withMemory, /This conversation is saved/);
  assert.match(withMemory, /trust what the user says now over an old note\.\n- The user is called Dara\.$/);
  assert.ok(withMemory.indexOf('Be brief.') < withMemory.indexOf('The user is called Dara.'));
  assert.equal(formatDate(now, ZONE), 'Thursday, December 17, 2026');
  assert.equal(formatDate(new Date(Date.UTC(2026, 11, 17, 18, 0)), ZONE), 'Friday, December 18, 2026', 'in the user’s time zone');
  assert.match(formatDate(now, 'Not/AZone'), /2026/);
});

test('wake and memory settings from the browser are validated', () => {
  assert.equal(DEFAULT_SETTINGS.activation, 'wake');
  assert.deepEqual([...DEFAULT_SETTINGS.wakePhrases], ['Hey Kiri', 'Kiri talk', "Let's start"]);
  assert.equal(DEFAULT_SETTINGS.memory, true);

  assert.equal(sanitizeSettings({ activation: 'always' }).activation, 'always');
  assert.equal(sanitizeSettings({ activation: 'name' }).activation, 'wake');
  assert.equal(sanitizeSettings({ activation: 'sometimes' }).activation, 'wake');

  assert.deepEqual(sanitizeSettings({ wakePhrases: [' Hello  Kiri ', 'hello kiri', 7, 'a'] }).wakePhrases, ['Hello Kiri']);
  // An empty list would leave no way to wake it, so the phrases stay as they were.
  assert.deepEqual(sanitizeSettings({ wakePhrases: [] }, { ...DEFAULT_SETTINGS, wakePhrases: ['Jarvis'] }).wakePhrases, ['Jarvis']);
  assert.deepEqual(sanitizeSettings({ wakePhrases: 'Hey Kiri' }).wakePhrases, DEFAULT_SETTINGS.wakePhrases);

  assert.equal(sanitizeSettings({ memory: false }).memory, false);
  assert.equal(sanitizeSettings({ memory: 'no' }).memory, true);
  assert.equal(sanitizeSettings({ recapAt: 200_000 }).recapAt, 200_000);
  assert.equal(sanitizeSettings({ recapAt: 10 }).recapAt, 50_000);
  assert.equal(sanitizeSettings({ recapAt: 5_000_000 }).recapAt, 950_000);
  assert.equal(sanitizeSettings({ recapAt: '200000' }).recapAt, DEFAULT_SETTINGS.recapAt);
});

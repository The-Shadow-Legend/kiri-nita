// Settings changed by asking: Claude's calls to the app's own tools, and a
// conversation that moves to another Claude model part-way. Runs against a
// local stand-in for the Claude API; no real API calls are made.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import {
  ClaudeConversation,
  MODEL_CHOICES,
  SESSION_TOOLS,
  SETTINGS_TOOLS,
  buildSystemPrompt,
  canSwitchModels,
  modelCaps,
  modelLabel,
} from '../server/claude.js';
import { DEFAULT_SETTINGS, modelOptions, sanitizeSettings } from '../server/session.js';

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const FABLE = 'claude-fable-5-2';

const requests = []; // { body, betas } of every request, in order, also those turned down
const replies = []; // what the stand-in answers next: { text, calls, stopReason, container }
const trouble = new Map(); // model -> { status, type, message }: its requests are turned down
const expired = new Set(); // sandboxes that can't be used any more
const dropped = new Set(); // models whose requests get no answer: the line drops
let strictHistory = false; // turn down a request unless it lets thinking be left out
let server;
let savedBaseUrl;

const HISTORY_ERROR =
  'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block". That setting requires the `thinking-binding-controls-2026-08-01` value in the `anthropic-beta` header.';

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const betas = String(req.headers['anthropic-beta'] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    requests.push({ body, betas });
    const refuse = (status, type, message) => {
      // "x-should-retry: false" keeps the SDK from waiting and asking again.
      res.writeHead(status, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
      res.end(JSON.stringify({ type: 'error', error: { type, message } }));
    };
    if (dropped.has(body.model)) {
      req.socket.destroy();
      return;
    }
    if (strictHistory && body.thinking?.block_binding?.prefix_mismatch_behavior !== 'drop_block') {
      refuse(400, 'invalid_request_error', HISTORY_ERROR);
      return;
    }
    if (trouble.has(body.model)) {
      const { status, type, message } = trouble.get(body.model);
      refuse(status, type, message);
      return;
    }
    if (body.container && expired.has(body.container)) {
      refuse(400, 'invalid_request_error', `container ${body.container} has expired`);
      return;
    }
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
    if (reply.text !== undefined) {
      sse('content_block_start', { index, content_block: { type: 'text', text: '' } });
      sse('content_block_delta', { index, delta: { type: 'text_delta', text: reply.text } });
      sse('content_block_stop', { index });
      index++;
    }
    for (const call of reply.calls ?? []) {
      sse('content_block_start', {
        index,
        content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      });
      // `json` is sent as it is, to stand for input that arrives damaged.
      const json = call.json ?? JSON.stringify(call.input ?? {});
      const half = Math.ceil(json.length / 2);
      sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(0, half) } });
      sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(half) } });
      sse('content_block_stop', { index });
      index++;
    }
    sse('message_delta', {
      delta: {
        stop_reason: reply.stopReason ?? (reply.calls?.length ? 'tool_use' : 'end_turn'),
        stop_sequence: null,
        ...(reply.container ? { container: { id: reply.container, expires_at: '2026-12-17T05:31:55Z' } } : {}),
      },
      usage: { output_tokens: 20 },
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

beforeEach(() => {
  requests.length = 0;
  replies.length = 0;
  trouble.clear();
  expired.clear();
  dropped.clear();
  strictHistory = false;
});

function conversation(extra = {}) {
  return new ClaudeConversation({
    apiKey: 'sk-ant-test',
    model: OPUS,
    effort: 'low',
    maxTokens: 1000,
    system: 'You are Kiri.',
    webSearch: true,
    settingsTools: true,
    cacheTtl: '1h',
    ...extra,
  });
}

/** Runs a reply and keeps what its callbacks were told. */
async function ask(chat, userText, { tool = () => ({ content: 'Done.' }), ...extra } = {}) {
  const seen = { text: '', started: [], calls: [], models: [], rejected: [] };
  const result = await chat.reply({
    userText,
    onText: (delta) => (seen.text += delta),
    onToolStart: (name, { app }) => seen.started.push(`${app ? 'app' : 'server'}:${name}`),
    onToolCall: (call) => {
      seen.calls.push(call);
      return tool(call);
    },
    onModel: (change) => seen.models.push(change),
    onModelRejected: (change) => seen.rejected.push(change),
    ...extra,
  });
  return { ...seen, result };
}

const call = (name, input, id = `toolu_${name}`) => ({ id, name, input });
const bodies = () => requests.map((request) => request.body);

test('the tools are fixed text, and only a new conversation gets them', () => {
  assert.deepEqual(
    SETTINGS_TOOLS.map((tool) => tool.name),
    ['get_settings', 'set_voice', 'set_model'],
  );
  for (const tool of SETTINGS_TOOLS) {
    assert.equal(tool.eager_input_streaming, true, `${tool.name}: its input streams as it is written`);
    assert.equal(tool.strict, undefined, `${tool.name}: the app checks the input itself`);
    assert.equal(tool.input_schema.type, 'object');
    assert.ok(tool.description.length > 120, `${tool.name}: says what it does and when to use it`);
  }
  assert.deepEqual(
    SETTINGS_TOOLS[2].input_schema.properties.model.enum,
    MODEL_CHOICES.map((choice) => choice.key),
  );
  // Nothing in them names a voice that an account may not have, or a model version.
  assert.doesNotMatch(JSON.stringify(SETTINGS_TOOLS), /claude-|5\.\d/);

  const chat = conversation();
  assert.deepEqual(
    chat.tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model'],
  );
  assert.equal(chat.hasTool('set_voice'), true);
  chat.tools[1].description = 'changed'; // a conversation's copy is its own
  assert.notEqual(SETTINGS_TOOLS[0].description, 'changed');
  assert.deepEqual(conversation({ settingsTools: false }).tools.map((tool) => tool.name), ['web_search']);

  // A stored conversation keeps the tools it began with, whatever they were.
  const old = ClaudeConversation.restore(
    { model: OPUS, system: 'You are Kiri.', tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }], messages: [] },
    { apiKey: 'sk-ant-test', maxTokens: 1000, settingsTools: true },
  );
  assert.deepEqual(old.tools.map((tool) => tool.name), ['web_search']);
  assert.equal(old.hasTool('set_voice'), false);

  const prompt = buildSystemPrompt({ name: 'Kiri', webSearch: true, settings: true });
  assert.match(prompt, /change two of your own settings/);
  assert.match(prompt, /without announcing it first/);
  assert.doesNotMatch(buildSystemPrompt({ name: 'Kiri', webSearch: true }), /your own settings/);
});

test('the tools for the conversation itself: a new one, and no longer listening', () => {
  assert.deepEqual(
    SESSION_TOOLS.map((tool) => tool.name),
    ['start_new_conversation', 'stop_listening'],
  );
  for (const tool of SESSION_TOOLS) {
    assert.equal(tool.eager_input_streaming, true, `${tool.name}: its input streams as it is written`);
    assert.equal(tool.strict, undefined, `${tool.name}: the app checks the input itself`);
    assert.deepEqual(tool.input_schema, { type: 'object', properties: {}, additionalProperties: false }, `${tool.name}: takes nothing`);
    assert.ok(tool.description.length > 120, `${tool.name}: says what it does and when to use it`);
    assert.match(tool.description, /in whatever words or language/, `${tool.name}: goes by what the user means`);
  }
  // Nothing in them names a wake phrase: those are the user's to choose.
  assert.doesNotMatch(JSON.stringify(SESSION_TOOLS), /hey kiri|kiri talk|let's start/i);

  // A conversation that is given them has them after the settings tools.
  assert.deepEqual(
    conversation({ sessionTools: true }).tools.map((tool) => tool.name),
    ['web_search', 'get_settings', 'set_voice', 'set_model', 'start_new_conversation', 'stop_listening'],
  );
  assert.equal(conversation({ sessionTools: true }).hasTool('stop_listening'), true);
  assert.equal(conversation().hasTool('stop_listening'), false);

  const prompt = buildSystemPrompt({ name: 'Kiri', webSearch: true, session: true });
  assert.match(prompt, /start a new one, and stop listening/);
  assert.match(prompt, /never send the user to a button/);
  assert.match(prompt, /in whatever words or language/);
  assert.doesNotMatch(buildSystemPrompt({ name: 'Kiri', webSearch: true }), /start_new_conversation|stop_listening/);
});

test('the models to choose from, and which ones a conversation can move between', () => {
  assert.deepEqual(
    MODEL_CHOICES.map((choice) => [choice.key, choice.id]),
    [
      ['opus', OPUS],
      ['sonnet', SONNET],
      ['haiku', HAIKU],
      ['fable', FABLE],
    ],
  );
  assert.equal(modelLabel(SONNET), 'Claude Sonnet 5.5');
  assert.equal(modelLabel('claude-opus-5'), 'claude-opus-5', 'a model that is not a choice goes by its id');
  for (const from of [OPUS, SONNET, HAIKU, FABLE]) {
    for (const to of [OPUS, SONNET, HAIKU, FABLE]) assert.equal(canSwitchModels(from, to), true, `${from} -> ${to}`);
  }
  assert.equal(canSwitchModels('claude-haiku-4-5', OPUS), false, 'an older model was sent other tools');
  assert.equal(canSwitchModels('claude-haiku-4-5', 'claude-haiku-4-5'), true);
  // Claude Haiku 5.5 has no server-side fallback; its requests must not ask for one.
  assert.equal(modelCaps(HAIKU).fallbacks, false);
  for (const model of [OPUS, SONNET, FABLE]) assert.equal(modelCaps(model).fallbacks, true, model);

  // The setting: '' is the server's own model; anything that is not a choice is ignored.
  assert.equal(DEFAULT_SETTINGS.model, '');
  assert.equal(sanitizeSettings({ model: SONNET }).model, SONNET);
  assert.equal(sanitizeSettings({ model: ` ${HAIKU} ` }).model, HAIKU);
  assert.equal(sanitizeSettings({ model: 'gpt-9' }).model, '');
  assert.equal(sanitizeSettings({ model: 'gpt-9' }, { ...DEFAULT_SETTINGS, model: FABLE }).model, FABLE);
  assert.equal(sanitizeSettings({ model: '' }, { ...DEFAULT_SETTINGS, model: FABLE }).model, '');
  assert.equal(sanitizeSettings({ model: 5 }).model, '');
  assert.deepEqual(
    modelOptions().map((option) => option.id),
    [OPUS, SONNET, HAIKU, FABLE],
  );
});

test('Claude calls a tool: the app carries it out, and Claude carries on from the answer', async () => {
  const chat = conversation();
  replies.push({ text: 'Sure.', calls: [call('set_voice', { voice: 'Bora' })] }, { text: 'This is Bora.' });
  const seen = await ask(chat, 'Change your voice to Bora', {
    tool: () => ({ content: 'Your voice is now Bora (male).' }),
  });

  assert.deepEqual(seen.result, { stopReason: 'end_turn', refused: false, recapped: false });
  assert.equal(seen.text, 'Sure.This is Bora.', 'the text arrives as written; the session spaces it (see e2e)');
  assert.deepEqual(seen.started, ['app:set_voice']);
  assert.deepEqual(seen.calls, [{ id: 'toolu_set_voice', name: 'set_voice', input: { voice: 'Bora' } }]);

  assert.equal(requests.length, 2);
  const [first, second] = bodies();
  assert.equal(first.tool_choice, undefined, 'Claude decides for itself when to use a tool');
  assert.deepEqual(first.tools.at(-1).input_schema.properties.model.enum, ['opus', 'sonnet', 'haiku', 'fable']);
  assert.deepEqual(second.tools, first.tools);
  assert.equal(second.system, first.system);
  assert.deepEqual(second.messages, [
    { role: 'user', content: 'Change your voice to Bora' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Sure.' },
        { type: 'tool_use', id: 'toolu_set_voice', name: 'set_voice', input: { voice: 'Bora' } },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_set_voice', content: 'Your voice is now Bora (male).' }],
    },
  ]);
  assert.equal(chat.messages.length, 4);
  assert.equal(chat.turnStart, -1);

  // The whole exchange is stored, and goes back as it is on the next turn.
  const stored = JSON.parse(JSON.stringify(chat));
  assert.equal(stored.messages.length, 4);
  await ask(chat, 'Thanks');
  assert.deepEqual(bodies().at(-1).messages.slice(0, 4), stored.messages);
});

test('several calls get their answers in one message; a call the app cannot carry out is answered, not run', async () => {
  const chat = conversation();
  replies.push(
    {
      calls: [
        call('get_settings', {}, 'toolu_a'),
        call('set_speed', { speed: 2 }, 'toolu_b'), // no such tool
        { id: 'toolu_c', name: 'set_voice', json: '"Bora"' }, // input that is not an object
        call('web_search', { query: 'x' }, 'toolu_d'), // a server-side tool, asked for like one of the app's
        call('set_voice', { voice: 'Maly' }, 'toolu_e'),
      ],
    },
    { text: 'Done.' },
  );
  const seen = await ask(chat, 'Do several things', {
    tool: ({ name }) => {
      if (name === 'get_settings') return { content: 'Voice now: Maly.' };
      throw new Error('the list of voices could not be read');
    },
  });

  assert.deepEqual(
    seen.calls.map((c) => c.name),
    ['get_settings', 'set_voice'],
    'only the calls to tools that exist, with usable input, reach the app',
  );
  const answers = bodies()[1].messages.at(-1);
  assert.equal(answers.role, 'user');
  assert.deepEqual(answers.content, [
    { type: 'tool_result', tool_use_id: 'toolu_a', content: 'Voice now: Maly.' },
    { type: 'tool_result', tool_use_id: 'toolu_b', content: 'There is no tool called "set_speed".', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_c', content: '{"INVALID_JSON":"\\"Bora\\""}', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_d', content: 'There is no tool called "web_search".', is_error: true },
    {
      type: 'tool_result',
      tool_use_id: 'toolu_e',
      content: 'The app could not do that: the list of voices could not be read',
      is_error: true,
    },
  ]);
  assert.equal(seen.text, 'Done.');

  // Nothing to carry it out with: said so, instead of leaving the call unanswered.
  replies.push({ calls: [call('get_settings', {}, 'toolu_f')] }, { text: 'Sorry.' });
  await chat.reply({ userText: 'And again' });
  assert.deepEqual(bodies().at(-1).messages.at(-1).content, [
    { type: 'tool_result', tool_use_id: 'toolu_f', content: 'The app cannot do that.', is_error: true },
  ]);
});

test('a call in a reply that was cut off at its length limit is not carried out', async () => {
  const chat = conversation();
  replies.push(
    { text: 'A very long answer', calls: [call('set_voice', { voice: 'Bo' })], stopReason: 'max_tokens' },
    { calls: [call('set_voice', { voice: 'Bora' }, 'toolu_again')] },
    { text: 'Now it is done.' },
  );
  const seen = await ask(chat, 'Change your voice to Bora');
  assert.deepEqual(seen.calls.map((c) => c.input), [{ voice: 'Bora' }], 'the cut-off call never reached the app');
  const cut = bodies()[1].messages.at(-1).content[0];
  assert.equal(cut.is_error, true);
  assert.match(cut.content, /cut off before this call was complete, so it was not carried out/);
  assert.equal(seen.result.stopReason, 'end_turn');
});

test('Claude cannot go on using tools for ever in one reply', async () => {
  const chat = conversation();
  for (let i = 0; i < 9; i++) replies.push({ calls: [call('get_settings', {}, `toolu_${i}`)] });
  let ran = 0;
  await assert.rejects(
    ask(chat, 'Which voice is this?', {
      tool: () => {
        ran++;
        return { content: 'Voice now: Maly.' };
      },
    }),
    /kept using its tools instead of answering/,
  );
  assert.equal(ran, 6, 'six rounds are carried out');
  assert.equal(requests.length, 8);
  const warned = bodies()[7].messages.at(-1).content[0];
  assert.equal(warned.is_error, true);
  assert.match(warned.content, /too often in one reply.*Answer the user now/);

  // The reply is dropped whole; the conversation can go on.
  chat.abandonTurn('');
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'Which voice is this?' }]);
  replies.length = 0;
  replies.push({ text: 'Maly.' });
  const next = await ask(chat, 'Just tell me');
  assert.equal(next.text, 'Maly.');
});

test('input that arrives unreadable is asked for again, unless part of the reply was already passed on', async () => {
  const chat = conversation();
  replies.push(
    { calls: [{ id: 'toolu_1', name: 'set_voice', json: '{"voice" Bora}' }] },
    { calls: [{ id: 'toolu_2', name: 'set_voice', json: '{"voice": ]' }] },
    { calls: [call('set_voice', { voice: 'Bora' }, 'toolu_3')] },
    { text: 'This is Bora.' },
  );
  const seen = await ask(chat, 'Change your voice to Bora');
  assert.equal(requests.length, 4);
  assert.deepEqual(bodies()[1], bodies()[0], 'the same request, sent again');
  assert.deepEqual(bodies()[2], bodies()[0]);
  assert.deepEqual(seen.calls, [{ id: 'toolu_3', name: 'set_voice', input: { voice: 'Bora' } }]);
  assert.equal(seen.text, 'This is Bora.');

  // Three times in a row is given up on.
  const stubborn = conversation();
  requests.length = 0;
  for (let i = 0; i < 4; i++) replies.push({ calls: [{ id: `toolu_${i}`, name: 'set_voice', json: '{"voice" Bora}' }] });
  await assert.rejects(ask(stubborn, 'Change your voice'), /JSON/);
  assert.equal(requests.length, 3);

  // Words that were already passed on (and spoken) are not asked for twice.
  const spoken = conversation();
  requests.length = 0;
  replies.length = 0;
  replies.push({ text: 'Sure.', calls: [{ id: 'toolu_x', name: 'set_voice', json: '{"voice" Bora}' }] });
  await assert.rejects(ask(spoken, 'Change your voice'), /JSON/);
  assert.equal(requests.length, 1);
});

test('asked to switch models, the conversation moves over as it is, and the switch stands once the new model answers', async () => {
  const chat = conversation();
  replies.push({ text: 'Hello!' });
  await ask(chat, 'Hi');

  replies.push({ calls: [call('set_model', { model: 'sonnet' })] }, { text: 'Now on Sonnet.' });
  const seen = await ask(chat, 'Switch to Sonnet', {
    tool: ({ id }) => {
      chat.switchModel(SONNET, { call: id });
      // Not proved yet: what is stored still names the model that works.
      assert.equal(chat.model, SONNET);
      assert.equal(chat.provenModel, OPUS);
      assert.equal(JSON.parse(JSON.stringify(chat)).model, OPUS);
      return { content: 'Switched to Claude Sonnet 5.5.' };
    },
  });
  assert.deepEqual(seen.models, [{ model: SONNET, from: OPUS, byTool: true }]);
  assert.deepEqual(seen.rejected, []);
  assert.equal(chat.model, SONNET);
  assert.equal(chat.provenModel, SONNET);
  assert.equal(chat.trial, null);
  assert.equal(JSON.parse(JSON.stringify(chat)).model, SONNET);

  const [, asked, continued] = bodies();
  assert.equal(asked.model, OPUS);
  assert.equal(continued.model, SONNET);
  // Only the model changes. Everything the thinking is tied to goes over untouched.
  assert.equal(continued.system, asked.system);
  assert.deepEqual(continued.tools, asked.tools);
  assert.deepEqual(continued.messages.slice(0, asked.messages.length), asked.messages);
  assert.deepEqual(continued.output_config, asked.output_config);
  assert.deepEqual(continued.cache_control, asked.cache_control);
  assert.equal(continued.thinking, undefined);
  assert.equal(continued.fallbacks, 'default');

  // The next turn stays there, with nothing more to report.
  const next = await ask(chat, 'Still there?');
  assert.equal(bodies().at(-1).model, SONNET);
  assert.deepEqual(next.models, []);

  // Claude Haiku 5.5 is not asked for a fallback.
  chat.switchModel(HAIKU);
  const onHaiku = await ask(chat, 'And now?');
  assert.deepEqual(onHaiku.models, [{ model: HAIKU, from: SONNET, byTool: false }]);
  const haiku = requests.at(-1);
  assert.equal(haiku.body.model, HAIKU);
  assert.equal(haiku.body.fallbacks, undefined);
  assert.deepEqual(haiku.betas, ['compact-2026-01-12']);
  assert.deepEqual(requests[0].betas, ['server-side-fallback-2026-07-01', 'compact-2026-01-12']);
  assert.deepEqual(haiku.body.messages.slice(0, continued.messages.length), continued.messages);
});

test('a model that turns the conversation down is not switched to, and Claude is told so on the model it had', async () => {
  const chat = conversation();
  trouble.set(FABLE, { status: 404, type: 'not_found_error', message: `model: ${FABLE}` });
  replies.push({ calls: [call('set_model', { model: 'fable' })] }, { text: 'I could not switch.' });
  const seen = await ask(chat, 'Switch to Fable', {
    tool: ({ id }) => {
      chat.switchModel(FABLE, { call: id });
      return { content: 'Switched to Claude Fable 5.2.' };
    },
  });

  assert.deepEqual(
    bodies().map((body) => body.model),
    [OPUS, FABLE, OPUS],
  );
  assert.deepEqual(seen.models, []);
  assert.equal(seen.rejected.length, 1);
  const { reason, ...rejected } = seen.rejected[0];
  assert.deepEqual(rejected, { model: FABLE, back: OPUS, byTool: true });
  assert.match(reason, /"claude-fable-5-2" was not found for your API key/);
  assert.equal(chat.model, OPUS);
  assert.equal(chat.trial, null);

  // The answer that claimed the switch was put right before Claude read it.
  assert.deepEqual(bodies()[1].messages.at(-1).content, [
    { type: 'tool_result', tool_use_id: 'toolu_set_model', content: 'Switched to Claude Fable 5.2.' },
  ]);
  const corrected = bodies()[2].messages.at(-1).content;
  assert.equal(corrected.length, 1);
  assert.equal(corrected[0].tool_use_id, 'toolu_set_model');
  assert.equal(corrected[0].is_error, true);
  assert.match(
    corrected[0].content,
    /^The switch to Claude Fable 5\.2 did not work: .*not found.* You are still running on Claude Opus 5\.5\.$/,
  );
  // Nothing before that answer changed.
  assert.deepEqual(bodies()[2].messages.slice(0, -1), bodies()[1].messages.slice(0, -1));
  assert.equal(seen.text, 'I could not switch.');
  assert.equal(JSON.parse(JSON.stringify(chat)).model, OPUS);
});

test('a model chosen outside the conversation is on trial for one request, and given up if it fails', async () => {
  const chat = conversation();
  replies.push({ text: 'Hello!' });
  await ask(chat, 'Hi');

  // Overloaded, rate limited, not allowed: whatever the reason, the conversation goes on where it worked.
  trouble.set(FABLE, { status: 529, type: 'overloaded_error', message: 'Overloaded' });
  chat.switchModel(FABLE);
  assert.equal(chat.provenModel, OPUS);
  replies.push({ text: 'Still here.' });
  const seen = await ask(chat, 'Are you there?');
  assert.deepEqual(
    bodies().map((body) => body.model),
    [OPUS, FABLE, OPUS],
  );
  assert.equal(seen.text, 'Still here.');
  assert.equal(seen.rejected.length, 1);
  assert.equal(seen.rejected[0].byTool, false);
  assert.match(seen.rejected[0].reason, /overloaded/i);
  assert.equal(chat.model, OPUS);
  // The user's words were not touched by the failed try.
  assert.deepEqual(bodies()[2].messages, bodies()[1].messages);

  // Chosen and then un-chosen before any request: nothing is on trial.
  chat.switchModel(SONNET);
  chat.switchModel(OPUS);
  assert.equal(chat.trial, null);
  // Chosen twice: the model that works is still the one to go back to.
  chat.switchModel(SONNET);
  chat.switchModel(HAIKU);
  assert.deepEqual(chat.trial, { from: OPUS, calls: [] });
  assert.equal(JSON.parse(JSON.stringify(chat)).model, OPUS);
});

test('a line that drops or a key that is turned down says nothing about the new model: it stays on trial', async () => {
  const chat = conversation();
  replies.push({ text: 'Hello!' });
  await ask(chat, 'Hi');
  const rejected = [];
  const onModelRejected = (change) => rejected.push(change);

  // Chosen in Settings; then the line drops before the new model can answer.
  dropped.add(SONNET);
  chat.switchModel(SONNET);
  await assert.rejects(
    chat.reply({ userText: 'Are you there?', onModelRejected }),
    (err) => err instanceof Anthropic.APIConnectionError,
  );
  chat.abandonTurn('');
  assert.deepEqual(rejected, [], 'the model was not blamed');
  assert.equal(chat.model, SONNET, 'so the next message tries it again');
  assert.equal(chat.provenModel, OPUS);
  assert.ok(
    requests.slice(1).every((request) => request.body.model === SONNET),
    'and the model before was not asked in its place',
  );

  // The line is back: the new model answers, and the switch stands.
  dropped.clear();
  replies.push({ text: 'Here I am.' });
  const next = await ask(chat, 'And now?');
  assert.equal(next.text, 'Here I am.');
  assert.deepEqual(next.models, [{ model: SONNET, from: OPUS, byTool: false }]);
  assert.equal(chat.provenModel, SONNET);

  // A key that is turned down fails every model alike.
  trouble.set(HAIKU, { status: 401, type: 'authentication_error', message: 'invalid x-api-key' });
  chat.switchModel(HAIKU);
  const before = requests.length;
  await assert.rejects(
    chat.reply({ userText: 'Still there?', onModelRejected }),
    (err) => err instanceof Anthropic.AuthenticationError,
  );
  chat.abandonTurn('');
  assert.deepEqual(rejected, []);
  assert.equal(requests.length, before + 1, 'the model before was not asked in its place');
  assert.equal(chat.model, HAIKU);

  // A switch that Claude asked for goes with the reply that failed.
  trouble.clear();
  chat.switchModel(SONNET); // back to the model that is proved: nothing is on trial
  assert.equal(chat.trial, null);
  dropped.add(FABLE);
  replies.push({ calls: [call('set_model', { model: 'fable' })] });
  await assert.rejects(
    ask(chat, 'Switch to Fable', {
      tool: ({ id }) => {
        chat.switchModel(FABLE, { call: id });
        return { content: 'Switched to Claude Fable 5.2.' };
      },
      onModelRejected,
    }),
    (err) => err instanceof Anthropic.APIConnectionError,
  );
  assert.deepEqual(rejected, []);
  assert.equal(chat.model, FABLE, 'on trial until the reply is dropped');
  chat.abandonTurn('');
  assert.equal(chat.model, SONNET);
  assert.equal(chat.trial, null);
});

test('a switch Claude asked for goes with its reply if the reply is dropped before the new model answered', async () => {
  const chat = conversation();
  replies.push({ calls: [call('set_model', { model: 'sonnet' })] });
  const abort = new AbortController();
  await assert.rejects(
    chat.reply({
      userText: 'Switch to Sonnet',
      signal: abort.signal,
      onToolCall: ({ id }) => {
        chat.switchModel(SONNET, { call: id });
        abort.abort(); // the user speaks again at this very moment
        return { content: 'Switched to Claude Sonnet 5.5.' };
      },
    }),
  );
  assert.equal(chat.model, SONNET, 'still on trial until the reply is dropped');
  chat.abandonTurn('');
  assert.equal(chat.model, OPUS);
  assert.equal(chat.trial, null);
  assert.deepEqual(chat.messages, [{ role: 'user', content: 'Switch to Sonnet' }]);
  assert.equal(requests.length, 1, 'the new model was never asked');

  // A model the user chose in Settings is not undone by an interruption.
  chat.switchModel(HAIKU);
  replies.push({ calls: [call('get_settings', {})] });
  const again = new AbortController();
  await assert.rejects(
    chat.reply({
      userText: 'Which voice?',
      signal: again.signal,
      onToolCall: () => {
        again.abort();
        return { content: 'Maly' };
      },
    }),
  );
  chat.abandonTurn('');
  assert.equal(chat.model, HAIKU);
  assert.equal(chat.provenModel, HAIKU, 'it answered, so it is proved');
});

test('with a model on trial, an expired sandbox is not mistaken for the reason, nor thrown away for nothing', async () => {
  // The model is the problem: the sandbox comes back for the model that works.
  const chat = conversation();
  replies.push({ text: 'Made it.', container: 'container_1' });
  await ask(chat, 'Make a file');
  assert.equal(chat.container, 'container_1');
  trouble.set(FABLE, { status: 404, type: 'not_found_error', message: `model: ${FABLE}` });
  chat.switchModel(FABLE);
  replies.push({ text: 'Here.' });
  await ask(chat, 'Change the file');
  assert.deepEqual(
    bodies().map((body) => [body.model, body.container]),
    [
      [OPUS, undefined],
      [FABLE, 'container_1'],
      [FABLE, undefined],
      [OPUS, 'container_1'],
    ],
  );
  assert.equal(chat.model, OPUS);
  assert.equal(chat.container, 'container_1');

  // The sandbox is the problem: the switch goes through without it.
  const other = conversation();
  requests.length = 0;
  replies.push({ text: 'Made it.', container: 'container_2' });
  await ask(other, 'Make a file');
  expired.add('container_2');
  other.switchModel(SONNET);
  replies.push({ text: 'Here.', container: 'container_3' });
  const seen = await ask(other, 'Change the file');
  assert.deepEqual(
    bodies().map((body) => [body.model, body.container]),
    [
      [OPUS, undefined],
      [SONNET, 'container_2'],
      [SONNET, undefined],
    ],
  );
  assert.deepEqual(seen.models, [{ model: SONNET, from: OPUS, byTool: false }]);
  assert.deepEqual(seen.rejected, []);
  assert.equal(other.container, 'container_3');
});

test('if the API finds the history changed, it is asked to leave that thinking out, from then on', async () => {
  const chat = conversation();
  replies.push({ text: 'Hello!' });
  await ask(chat, 'Hi');
  assert.equal(requests[0].body.thinking, undefined);
  assert.ok(!requests[0].betas.includes('thinking-binding-controls-2026-08-01'));
  assert.equal(JSON.parse(JSON.stringify(chat)).lenient, undefined);

  strictHistory = true;
  replies.push({ text: 'Still here.' });
  const seen = await ask(chat, 'Are you there?');
  assert.equal(seen.text, 'Still here.');
  assert.equal(requests.length, 3, 'turned down once, then asked again');
  const retried = requests[2];
  assert.deepEqual(retried.body.thinking, {
    type: 'adaptive',
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  });
  assert.ok(retried.betas.includes('thinking-binding-controls-2026-08-01'));
  assert.deepEqual(retried.body.messages, requests[1].body.messages, 'the history itself is sent as it was');

  // Kept for the rest of the conversation, also after a restart.
  const stored = JSON.parse(JSON.stringify(chat));
  assert.equal(stored.lenient, true);
  const restored = ClaudeConversation.restore(stored, { apiKey: 'sk-ant-test', maxTokens: 1000 });
  await ask(restored, 'And now?');
  assert.equal(requests.length, 4, 'no second refusal');
  assert.equal(requests[3].body.thinking.block_binding.prefix_mismatch_behavior, 'drop_block');

  // A switch of model that meets this error is not given up: the model was not the reason.
  const moving = conversation();
  strictHistory = false;
  requests.length = 0;
  await ask(moving, 'Hi');
  strictHistory = true;
  moving.switchModel(FABLE);
  const moved = await ask(moving, 'Switch');
  assert.deepEqual(
    bodies().map((body) => body.model),
    [OPUS, FABLE, FABLE],
  );
  assert.deepEqual(moved.models, [{ model: FABLE, from: OPUS, byTool: false }]);
  assert.deepEqual(moved.rejected, []);
});

test('Claude is told what a dropped reply had already changed', () => {
  const chat = conversation();
  chat.noteInterruption('This is Bora', { changes: { voice: 'Bora' } });
  assert.equal(
    chat.pendingNote,
    '[Voice system note: the user interrupted your previous reply. They heard it only up to: "This is Bora" Before it stopped, you had already changed your voice to Bora, and that still holds.]',
  );
  chat.noteInterruption('', { files: 1, changes: { voice: 'Bora', model: 'Claude Sonnet 5.5' } });
  assert.equal(
    chat.pendingNote,
    "[Voice system note: the user interrupted before hearing your previous reply. The file you had just made is on the user's screen, ready to download. Before it stopped, you had already changed your voice to Bora and switched to the model Claude Sonnet 5.5, and that still holds.]",
  );
  chat.noteInterruption('Done.', { changes: {} });
  assert.equal(
    chat.pendingNote,
    '[Voice system note: the user interrupted your previous reply. They heard it only up to: "Done."]',
  );

  chat.noteFailure({ changes: {} });
  assert.match(chat.pendingNote, /the user interrupted/, 'nothing to tell: the note stays as it was');
  chat.noteFailure({ changes: { model: 'Claude Haiku 5.5' } });
  assert.equal(
    chat.pendingNote,
    '[Voice system note: your previous reply stopped because of an error. Before it stopped, you had already switched to the model Claude Haiku 5.5, and that still holds.]',
  );
});

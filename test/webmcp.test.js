// WebMCP: the three tools the page offers to an AI agent in the browser
// (public/webmcp.js). The browser's side is played by a stand-in here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADVISED, findModelContext, offerWebMcpTools, webMcpTools } from '../public/webmcp.js';

const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', about: 'the usual choice' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', about: 'faster and cheaper' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', about: 'the fastest and cheapest, for simple talk' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', about: 'the most capable; slower, and costs the most' },
];

/** A page with a few settings, and a record of what was chosen in it. */
function fakePage(over = {}) {
  const page = {
    chosen: [],
    settings: {
      assistantName: 'Kiri',
      voice: 'Maly',
      voices: [
        { name: 'Bora', value: 'Bora' },
        { name: 'Maly', value: 'Maly' },
        { name: 'My own voice', value: 'clone_17' },
      ],
      model: 'claude-opus-5-5',
      models: MODELS,
      // What a page also knows, and no tool may pass on.
      keys: { kiri: 'kiri-secret', claude: 'sk-ant-secret' },
      persona: 'Call me Dara.',
      ...over,
    },
    state: () => page.settings,
    setVoice: (value) => {
      page.chosen.push(['voice', value]);
      page.settings.voice = value;
    },
    setModel: (id) => {
      page.chosen.push(['model', id]);
      page.settings.model = id;
    },
  };
  return page;
}

/** The browser's side of WebMCP, as Chrome documents it: registerTool(tool, { signal }). */
function fakeModelContext({ refuse = '' } = {}) {
  const context = {
    tools: new Map(),
    calls: [],
    async registerTool(tool, options) {
      context.calls.push({ tool, options });
      if (tool.name === refuse) throw new Error(`The tool ${tool.name} was refused.`);
      if (context.tools.has(tool.name)) throw new Error(`A tool named ${tool.name} is registered already.`);
      context.tools.set(tool.name, tool);
      options?.signal?.addEventListener('abort', () => context.tools.delete(tool.name));
    },
  };
  return context;
}

const tool = (page, name) => webMcpTools(page).find((t) => t.name === name);

test('a browser without WebMCP is left alone', async () => {
  const page = fakePage();
  assert.deepEqual(await offerWebMcpTools(page, { modelContext: null }), { available: false, tools: [] });
  assert.equal(findModelContext({}, {}), null);
  assert.equal(findModelContext(undefined, undefined), null);
  assert.equal(findModelContext({ modelContext: { registerTool: 'not a function' } }, {}), null, 'something else of that name is not WebMCP');
  assert.deepEqual(page.chosen, []);
});

test('WebMCP is found where the browser has it: on the document, and before Chrome 152 on navigator', () => {
  const onDocument = { registerTool() {} };
  const onNavigator = { registerTool() {} };
  assert.equal(findModelContext({ modelContext: onDocument }, { modelContext: onNavigator }), onDocument);
  assert.equal(findModelContext({}, { modelContext: onNavigator }), onNavigator);
});

test('the three tools are registered the way the browser takes them', async () => {
  const context = fakeModelContext();
  const offered = await offerWebMcpTools(fakePage(), { modelContext: context });
  assert.equal(offered.available, true);
  assert.equal(offered.error, undefined);
  assert.deepEqual(offered.tools, ['get_assistant_settings', 'set_assistant_voice', 'set_assistant_model']);
  assert.deepEqual([...context.tools.keys()], offered.tools);

  for (const { tool: t, options } of context.calls) {
    assert.match(t.name, /^[a-z][a-z_]*$/);
    assert.ok(t.name.length <= ADVISED.name, `${t.name} is short enough`);
    assert.ok(t.description.length > 40 && t.description.length <= ADVISED.description, `${t.name} says what it does, briefly`);
    assert.equal(typeof t.execute, 'function');
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.additionalProperties, false);
    for (const [key, property] of Object.entries(t.inputSchema.properties)) {
      assert.ok(key.length <= ADVISED.name);
      assert.equal(property.type, 'string');
      assert.ok(property.description.length <= ADVISED.parameter);
      assert.ok(t.inputSchema.required.includes(key), `${t.name} needs its ${key}`);
    }
    assert.ok(options.signal instanceof AbortSignal, 'a tool can be taken back');
    assert.doesNotThrow(() => JSON.stringify(t.inputSchema));
  }
  // Only the one that reads says that it only reads.
  assert.deepEqual(
    context.calls.map(({ tool: t }) => [t.name, t.annotations?.readOnlyHint === true]),
    [['get_assistant_settings', true], ['set_assistant_voice', false], ['set_assistant_model', false]],
  );

  offered.stop();
  assert.equal(context.tools.size, 0, 'stop takes them all back');
});

test('if the browser refuses one tool, none of them stays', async () => {
  const context = fakeModelContext({ refuse: 'set_assistant_model' });
  const offered = await offerWebMcpTools(fakePage(), { modelContext: context });
  assert.deepEqual(offered, { available: true, tools: [], error: 'The tool set_assistant_model was refused.' });
  assert.equal(context.calls.length, 3);
  assert.equal(context.tools.size, 0);
});

test('reading the settings gives the voice, the model and the choices, and nothing else of the page', () => {
  const page = fakePage();
  const answer = tool(page, 'get_assistant_settings').execute({});
  assert.equal(typeof answer, 'string');
  assert.deepEqual(JSON.parse(answer), {
    assistant: 'Kiri',
    voice: 'Maly',
    voices: ['Bora', 'Maly', 'My own voice'],
    model: 'claude-opus-5-5',
    models: MODELS.map(({ id, label, about }) => ({ id, name: label, about })),
  });
  assert.doesNotMatch(answer, /secret|Dara|clone_17/);
  assert.deepEqual(page.chosen, []);

  // A cloned voice is named, not shown by its id.
  page.settings.voice = 'clone_17';
  assert.equal(JSON.parse(tool(page, 'get_assistant_settings').execute()).voice, 'My own voice');
});

test('the voice is changed to one of the voices there are, whatever the capitals', () => {
  const page = fakePage();
  const setVoice = tool(page, 'set_assistant_voice').execute;

  assert.equal(setVoice({ voice: ' bora ' }), 'The voice is now Bora. The assistant speaks with it from now on.');
  assert.deepEqual(page.chosen, [['voice', 'Bora']]);
  assert.equal(setVoice({ voice: 'BORA' }), 'The voice is already Bora.');
  assert.equal(setVoice({ voice: 'my own voice' }), 'The voice is now My own voice. The assistant speaks with it from now on.');
  assert.deepEqual(page.chosen, [['voice', 'Bora'], ['voice', 'clone_17']], 'a cloned voice is chosen by its id');

  const before = page.chosen.length;
  assert.equal(setVoice({ voice: 'Nita' }), 'Nothing was changed: there is no voice named "Nita". The voices are: Bora, Maly, My own voice.');
  for (const input of [{}, undefined, null, { voice: '' }, { voice: '   ' }, { voice: 7 }, { voice: ['Bora'] }, { voice: { name: 'Bora' } }]) {
    assert.equal(setVoice(input), 'Nothing was changed: say which voice. The voices are: Bora, Maly, My own voice.');
  }
  assert.match(setVoice({ voice: 'x'.repeat(5000) }), /^Nothing was changed: there is no voice named "x{80}"\. /, 'a long name is cut where it is quoted back');
  assert.equal(page.chosen.length, before, 'nothing is chosen when the name fits no voice');
});

test('the model is switched by its id, its name, or the word people say', () => {
  const page = fakePage();
  const setModel = tool(page, 'set_assistant_model').execute;
  const chosen = (label) => `${label} is chosen. It answers from the user's next message. If the user's Anthropic key cannot use it, the assistant keeps the model it had and says so.`;

  assert.equal(setModel({ model: 'claude-sonnet-5-5' }), chosen('Claude Sonnet 5.5'));
  assert.equal(setModel({ model: 'Claude Haiku 5.5' }), chosen('Claude Haiku 5.5'));
  assert.equal(setModel({ model: 'fable' }), chosen('Claude Fable 5.2'));
  assert.equal(setModel({ model: 'Opus 5.5' }), chosen('Claude Opus 5.5'));
  assert.deepEqual(page.chosen.map(([, id]) => id), ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-5-5']);
  assert.equal(setModel({ model: 'OPUS' }), 'The model is already Claude Opus 5.5.');

  const before = page.chosen.length;
  const list = 'Claude Opus 5.5 (claude-opus-5-5), Claude Sonnet 5.5 (claude-sonnet-5-5), Claude Haiku 5.5 (claude-haiku-5-5), Claude Fable 5.2 (claude-fable-5-2)';
  assert.equal(setModel({ model: 'gpt-9' }), `Nothing was changed: there is no model named "gpt-9". The models are: ${list}.`);
  assert.equal(setModel({ model: 'claude' }), `Nothing was changed: there is no model named "claude". The models are: ${list}.`);
  for (const input of [{}, undefined, { model: '' }, { model: 5 }]) {
    assert.equal(setModel(input), `Nothing was changed: say which model. The models are: ${list}.`);
  }
  assert.equal(page.chosen.length, before);
});

test('a word that fits two models chooses neither, and a model set in .env is chosen by its id', () => {
  const page = fakePage({
    model: 'claude-opus-4-8',
    models: [{ id: 'claude-opus-4-8', label: 'claude-opus-4-8', about: 'set in .env' }, ...MODELS, { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', about: 'the one before' }],
  });
  const setModel = tool(page, 'set_assistant_model').execute;
  assert.match(setModel({ model: 'sonnet' }), /^Nothing was changed: "sonnet" fits more than one model\. The models are: claude-opus-4-8 \(claude-opus-4-8\), /);
  assert.deepEqual(page.chosen, []);
  assert.match(setModel({ model: 'Sonnet 5' }), /^Claude Sonnet 5 is chosen\./);
  assert.match(setModel({ model: 'opus' }), /^Claude Opus 5\.5 is chosen\./, 'the word is the name of the model that has a name');
  assert.match(setModel({ model: 'claude-opus-4-8' }), /^claude-opus-4-8 is chosen\./);
  assert.deepEqual(page.chosen.map(([, id]) => id), ['claude-sonnet-5', 'claude-opus-5-5', 'claude-opus-4-8']);
});

test('the tools read the page each time they are called, not when they were made', () => {
  const page = fakePage();
  const [get, setVoice] = webMcpTools(page);
  page.settings.voice = 'Bora'; // chosen in Settings after the tools were registered
  page.settings.voices = [...page.settings.voices, { name: 'Nita', value: 'Nita' }]; // the list of voices arrived later
  assert.equal(JSON.parse(get.execute()).voice, 'Bora');
  assert.equal(setVoice.execute({ voice: 'nita' }), 'The voice is now Nita. The assistant speaks with it from now on.');
  // A page that has nothing yet does not break them.
  const empty = webMcpTools({ state: () => undefined, setVoice() {}, setModel() {} });
  assert.deepEqual(JSON.parse(empty[0].execute()), { assistant: '', voice: '', voices: [], model: '', models: [] });
  assert.equal(empty[1].execute({ voice: 'Bora' }), 'Nothing was changed: there is no voice named "Bora". The page has no voices to choose from yet.');
  assert.equal(empty[2].execute({ model: 'Sonnet' }), 'Nothing was changed: there is no model named "Sonnet". The page has no models to choose from yet.');
});

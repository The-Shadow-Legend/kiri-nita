// WebMCP: offers two of this page's settings, the voice and the Claude model,
// to an AI agent that works inside the browser.
//
// WebMCP is a browser API still in the making (document.modelContext). A page
// registers tools with it: a name, a description, a JSON Schema for the input,
// and a function. An agent in the browser can then call them, instead of
// clicking its way through the page. In December 2026 Chrome has it as an
// origin trial, and behind chrome://flags/#enable-webmcp-testing
// (https://developer.chrome.com/docs/ai/webmcp). A browser without it is left
// alone: nothing here runs.
//
// The tools are the three that Claude has when the user asks out loud ("change
// your voice to Bora", "switch to Sonnet": get_settings, set_voice and
// set_model in server/claude.js). They do what choosing in Settings does, and
// nothing more is offered: no tool sends the assistant a message, starts a job,
// reads the conversation or the notes, or comes near the API keys.
//
// What the tools need of the page is handed in (`page`), so this file knows
// nothing about the screen and is tested without a browser (test/webmcp.test.js).

/** The lengths Chrome advises for a tool, in characters. The tests hold the tools to them. */
export const ADVISED = Object.freeze({ name: 30, description: 500, parameter: 150 });

const MAX_WANTED_CHARS = 80; // of a name the agent gives, when it is quoted back

/** For comparing names: capitals, spaces and punctuation do not count. */
const fold = (text) =>
  String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '');

const wantedName = (value) => (typeof value === 'string' ? value.trim().slice(0, MAX_WANTED_CHARS) : '');

function findVoice(voices, wanted) {
  const key = fold(wanted);
  if (!key) return null;
  return voices.find((voice) => fold(voice.value) === key) ?? voices.find((voice) => fold(voice.name) === key) ?? null;
}

/** What a model answers to: its id, its name, and of "Claude Sonnet 5.5" also "Sonnet 5.5" and "Sonnet". */
function modelNames(model) {
  const names = [model.id, model.label];
  const short = /^claude\s+(\S.*)$/i.exec(String(model.label ?? ''))?.[1];
  if (short) names.push(short, short.split(/\s+/)[0]);
  return names.map(fold).filter(Boolean);
}

function findModels(models, wanted) {
  const key = fold(wanted);
  if (!key) return [];
  const exact = models.filter((model) => fold(model.id) === key || fold(model.label) === key);
  return exact.length ? exact : models.filter((model) => modelNames(model).includes(key));
}

/**
 * The tools, as WebMCP takes them.
 *
 * @param {object} page
 * @param {() => { assistantName: string, voice: string, voices: { name: string, value: string }[], model: string, models: { id: string, label: string, about?: string }[] }} page.state
 *        the settings as they are now, and what there is to choose from
 * @param {(value: string) => void} page.setVoice  chooses a voice, as Settings does
 * @param {(id: string) => void} page.setModel     chooses a model, as Settings does
 */
export function webMcpTools(page) {
  const now = () => {
    const state = page.state() ?? {};
    return {
      assistantName: String(state.assistantName ?? ''),
      voice: String(state.voice ?? ''),
      voices: Array.isArray(state.voices) ? state.voices : [],
      model: String(state.model ?? ''),
      models: Array.isArray(state.models) ? state.models : [],
    };
  };
  // What there is to choose from, said with every "nothing was changed", so that the agent can try again.
  const voicesThere = (voices) =>
    voices.length ? `The voices are: ${voices.map((voice) => voice.name).join(', ')}.` : 'The page has no voices to choose from yet.';
  const modelsThere = (models) =>
    models.length ? `The models are: ${models.map((model) => `${model.label} (${model.id})`).join(', ')}.` : 'The page has no models to choose from yet.';

  return [
    {
      name: 'get_assistant_settings',
      description:
        "Reads the voice assistant's speaking voice and its Claude model, and lists the voices and the models they can be changed to. Call it first, to get the exact names.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: () => {
        const s = now();
        return JSON.stringify({
          assistant: s.assistantName,
          voice: s.voices.find((voice) => voice.value === s.voice)?.name ?? s.voice,
          voices: s.voices.map((voice) => voice.name),
          model: s.model,
          models: s.models.map((model) => ({ id: model.id, name: model.label, about: model.about ?? '' })),
        });
      },
    },
    {
      name: 'set_assistant_voice',
      description:
        "Changes the voice the assistant speaks with, as choosing it in the app's Settings does. Give one of the voice names that get_assistant_settings lists. The assistant speaks with it from then on.",
      inputSchema: {
        type: 'object',
        properties: { voice: { type: 'string', description: 'The name of the voice, for example "Bora".' } },
        required: ['voice'],
        additionalProperties: false,
      },
      execute: (input) => {
        const wanted = wantedName(input?.voice);
        const s = now();
        if (!wanted) return `Nothing was changed: say which voice. ${voicesThere(s.voices)}`;
        const voice = findVoice(s.voices, wanted);
        if (!voice) return `Nothing was changed: there is no voice named "${wanted}". ${voicesThere(s.voices)}`;
        if (voice.value === s.voice) return `The voice is already ${voice.name}.`;
        page.setVoice(voice.value);
        return `The voice is now ${voice.name}. The assistant speaks with it from now on.`;
      },
    },
    {
      name: 'set_assistant_model',
      description:
        'Switches the Claude model that writes the assistant\'s replies, as choosing it in the app\'s Settings does. Give a model id or name that get_assistant_settings lists, for example "claude-sonnet-5-5" or "Sonnet". It applies from the user\'s next message, in the same conversation. In a long conversation, the first reply after a switch is slower and costs more.',
      inputSchema: {
        type: 'object',
        properties: { model: { type: 'string', description: 'The id or the name of the model, for example "claude-sonnet-5-5" or "Sonnet".' } },
        required: ['model'],
        additionalProperties: false,
      },
      execute: (input) => {
        const wanted = wantedName(input?.model);
        const s = now();
        if (!wanted) return `Nothing was changed: say which model. ${modelsThere(s.models)}`;
        const found = findModels(s.models, wanted);
        if (found.length === 0) return `Nothing was changed: there is no model named "${wanted}". ${modelsThere(s.models)}`;
        if (found.length > 1) return `Nothing was changed: "${wanted}" fits more than one model. ${modelsThere(s.models)}`;
        const [model] = found;
        if (model.id === s.model) return `The model is already ${model.label}.`;
        page.setModel(model.id);
        return `${model.label} is chosen. It answers from the user's next message. If the user's Anthropic key cannot use it, the assistant keeps the model it had and says so.`;
      },
    },
  ];
}

/**
 * The browser's WebMCP, if it has one. It lives at document.modelContext;
 * until Chrome 152 it was navigator.modelContext.
 */
export function findModelContext(doc = globalThis.document, nav = globalThis.navigator) {
  const context = doc?.modelContext ?? nav?.modelContext;
  return context && typeof context.registerTool === 'function' ? context : null;
}

/**
 * Registers the tools with the browser: all of them, or none.
 *
 * @returns {Promise<{ available: boolean, tools: string[], error?: string, stop?: () => void }>}
 *          `available` says whether the browser has WebMCP at all; `stop` takes the tools back.
 */
export async function offerWebMcpTools(page, { modelContext = findModelContext() } = {}) {
  if (!modelContext) return { available: false, tools: [] };
  const taken = new AbortController(); // aborting it takes a registered tool back
  const tools = [];
  try {
    for (const tool of webMcpTools(page)) {
      await modelContext.registerTool(tool, { signal: taken.signal });
      tools.push(tool.name);
    }
  } catch (err) {
    taken.abort(); // one was refused: the ones before it are taken back
    return { available: true, tools: [], error: String(err?.message ?? err) };
  }
  return { available: true, tools, stop: () => taken.abort() };
}

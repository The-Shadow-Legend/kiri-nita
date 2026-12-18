// The "thinking" part of the pipeline: a streaming multi-turn conversation
// with Claude, written for speech.
//
// History rules (they keep Claude's thinking valid across turns and the
// prompt cache warm): the system prompt and tool list are fixed for the life
// of a conversation, and the message history is only ever appended to, except
// for the unfinished turn at its very end. Things that change while a
// conversation runs (the date, the assistant's name) reach Claude as a note at
// the start of the next user message instead.
//
// A conversation can be saved (toJSON) and picked up again days later
// (restore): resuming is just the next request, sent with exactly what was
// stored. When it grows past `recapAt` tokens, the API itself replaces the
// older part with a recap ("compaction"), which is stored like any other block.
//
// The instructions and tools that this file gives a conversation change when
// the app is updated. A stored conversation that has older ones is not
// continued as it is: its words are carried over into a new conversation with
// the current ones (carryOver), so that nothing the app has learned to do
// waits for the user to start a new conversation.
//
// Claude can also run code in a sandbox on Anthropic's side. A file it saves
// there comes back as a file id inside the tool's result; `onFile` reports
// it, and `fetchOutputFile` gets the file itself from the Files API.
//
// And it can change two of the app's settings when the user asks out loud: the
// voice it speaks with and the model that writes its replies (SETTINGS_TOOLS).
// Claude asks, `onToolCall` (the session) does it, and the answer goes back
// to Claude in the same reply. A conversation can change models at any point:
// the history goes to the new model as it is, and the switch is undone if the
// new model turns the first request down.
//
// And two things about the conversation itself, also by asking: ending it for
// a new one, and no longer listening until the user calls again (SESSION_TOOLS).

import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { CERTIFICATE_HINT, isCertificateError } from './net.js';
import { FileTooLargeError, MAX_FILE_BYTES } from './files.js';

export const BETA_FALLBACK = 'server-side-fallback-2026-07-01';
const BETA_COMPACTION = 'compact-2026-01-12';
const BETA_BINDING = 'thinking-binding-controls-2026-08-01';
const MAX_PAUSE_RESUMES = 3;
const MAX_TOOL_ROUNDS = 6; // how often, in one reply, Claude may use the app's own tools
const MAX_REISSUES = 2; // a reply whose tool input arrived unreadable is asked for again this often
const WEB_SEARCHES = 5; // how often, in one reply, Claude may search the web

/**
 * How hard Claude thinks before it answers, from the quickest to the deepest.
 * It is sent with every request and is no part of a conversation's history, so
 * it can change between two replies.
 */
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/** What a model supports, so that a change of model doesn't 400. */
export function modelCaps(model) {
  const m = String(model).toLowerCase();
  const modern = /^claude-(fable|mythos|opus-5|opus-4-[678]|sonnet-5|sonnet-4-6|haiku-5)/.test(m);
  return {
    // The current generation. These models take the same requests, so one can
    // carry on a conversation that another began.
    modern,
    effort: modern || /^claude-opus-4-5/.test(m),
    // The two levels above "high": max came with Claude 4.6, xhigh with Opus 4.7.
    effortMax: modern,
    effortXhigh: modern && !/^claude-(opus|sonnet)-4-6/.test(m),
    compaction: modern,
    // Dynamic-filtering web search needs Claude 4.6 or later.
    webSearchType: modern ? 'web_search_20260318' : 'web_search_20250305',
    // Claude can run code and make files. That web search brings the code
    // sandbox with it; without web search the tool is asked for by name.
    sandbox: modern,
    // Claude Haiku 5.5 has no server-side fallback, and its requests should not ask for one.
    fallbacks: !/^claude-haiku-5/.test(m),
  };
}

/**
 * The models the user can switch between, in Settings or by asking out loud.
 * `key` is the word they say. The ids are complete as written.
 */
export const MODEL_CHOICES = Object.freeze(
  [
    { key: 'opus', id: 'claude-opus-5-5', label: 'Claude Opus 5.5', about: 'the usual choice' },
    { key: 'sonnet', id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', about: 'faster and cheaper' },
    { key: 'haiku', id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', about: 'the fastest and cheapest, for simple talk' },
    { key: 'fable', id: 'claude-fable-5-2', label: 'Claude Fable 5.2', about: 'the most capable; slower, and costs the most' },
  ].map(Object.freeze),
);

/** A model's name as people say it, e.g. "Claude Sonnet 5.5". An id that is not a choice stays as it is. */
export function modelLabel(id) {
  return MODEL_CHOICES.find((choice) => choice.id === id)?.label ?? String(id);
}

/** True if a conversation that ran on `from` can go on with `to`. */
export function canSwitchModels(from, to) {
  return from === to || (modelCaps(from).modern && modelCaps(to).modern);
}

/** The effort to ask a model for: the one wanted, or the deepest it has below that. '' = say nothing. */
export function effortFor(effort, caps) {
  if (!caps.effort || !EFFORTS.includes(effort)) return '';
  if (effort === 'max' && !caps.effortMax) return 'high';
  if (effort === 'xhigh' && !caps.effortXhigh) return 'high';
  return effort;
}

const CODE_EXECUTION_TOOL = Object.freeze({ type: 'code_execution_20260521', name: 'code_execution' });

/**
 * The app's own tools: Claude asks, the app carries it out (session.js) and
 * answers. Their text is part of what a conversation's thinking is tied to, so
 * it is stored with the conversation and must hold nothing that varies: no
 * list of voices, no model versions. Their inputs are a word or two; they
 * arrive as soon as they are written (`eager_input_streaming`), and the app
 * checks them before use.
 */
export const SETTINGS_TOOLS = Object.freeze([
  {
    name: 'get_settings',
    description:
      'Looks up the voice you are speaking with and the Claude model you are running on right now, and lists every voice and model the user can switch to. Call it when the user asks which voice or model you are using or which ones there are, and before set_voice when they describe a voice without naming one (for example "a female voice"). These settings can change at any time, so look them up instead of answering from memory.',
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'set_voice',
    description:
      'Changes the text-to-speech voice you speak with. Call it when the user asks you to change, switch or try a voice, for example "change your voice from Bora to Neary" or "speak with Maly\'s voice". The change is immediate: everything you say after the call is spoken in the new voice. If no voice has the name you pass, the result lists the voices that exist.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        voice: {
          type: 'string',
          description:
            'The name of the voice to switch to, for example "Bora". Voice names are written in Latin letters. The user says the name aloud, so the transcript may spell it differently, or in Khmer script: pass the name you believe they mean.',
        },
      },
      required: ['voice'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_model',
    description:
      'Switches the Claude model that writes your replies. Call it only when the user asks to switch, change or use a model, for example "switch from Opus to Sonnet" or "use the fastest model". The switch is immediate: what you say after the call is already written by the new model, and the conversation carries on as it is. If the switch cannot be made, the result says why.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          enum: ['opus', 'sonnet', 'haiku', 'fable'],
          description:
            'opus: the usual choice. sonnet: faster and cheaper. haiku: the fastest and cheapest, for simple talk. fable: the most capable; slower, and costs the most.',
        },
      },
      required: ['model'],
      additionalProperties: false,
    },
  },
]);

/**
 * The app's tools for the conversation itself: ending it for a new one, and no
 * longer listening. Claude decides from what the user means, so the request can
 * come in any words and in any language. Their text holds nothing that varies
 * either: the wake phrases are the user's to choose, so only the answer to a
 * call names them.
 */
export const SESSION_TOOLS = Object.freeze([
  {
    name: 'start_new_conversation',
    description:
      "Ends this conversation and starts a new, empty one: everything said so far is cleared from the user's screen, and is no longer part of what you are given. Call it when the user asks for a new chat, a new conversation or a new session, or asks to start over or to clear the chat or its history, in whatever words or language they say it. It takes effect when your reply ends, so that the user still hears you confirm it. Call it only when the user asks for exactly this: moving on to another subject is not a request for a new conversation.",
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'stop_listening',
    description:
      'Stops you from hearing and answering the user until they call you again with one of their wake phrases. Call it when the user tells you to stop answering them, to stop listening, to be quiet or to leave them alone for now, or to go to sleep, in whatever words or language they say it. It takes effect at once: from the call on, nothing they say reaches you unless it begins with a wake phrase, while what they type is still answered. Do not call it for a plain "stop" or "enough" that only cuts short the answer you were giving.',
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
]);

/**
 * The app's tools for the user's skills (skills.js): things Claude Code makes
 * on this computer as a background job (jobs.js). Like the settings tools,
 * their text holds nothing that varies: which skills there are is in the
 * conversation's system prompt, and is looked up with get_jobs.
 */
export const JOB_TOOLS = Object.freeze([
  {
    name: 'start_job',
    description:
      "Starts a background job on the user's computer with one of their skills, for example making a short video. The work is done by Claude Code in that skill's folder. It takes many minutes, sometimes longer, and one job works at a time. Call it when the user asks you to make what a skill makes, once you know what that skill needs. The result says whether the job started. You are told later, in a voice system note, when it has finished or needs the user's answer: do not wait for it in this reply.",
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        skill: {
          type: 'string',
          description: 'The name of the skill, as your instructions or get_jobs list it, for example "short-video".',
        },
        request: {
          type: 'string',
          description:
            "What to make, in plain words, with every detail the user gave: for example the question a video should answer. Keep titles and names in their original spelling.",
        },
        language: {
          type: 'string',
          description:
            'The language the user is speaking with you, named in English, for example "Khmer" or "English". The job writes what is read aloud to them in it.',
        },
      },
      required: ['skill', 'request'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_jobs',
    description:
      "Lists the skills you can start a job with, and the jobs so far with how each stands: working (and on what), waiting for the user's answer, done, failed or stopped. Call it when the user asks how a job is going, what is ready or what you can make, and before answer_job or stop_job when you are not sure which job is meant. Jobs move on by themselves, so look them up instead of answering from memory.",
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'answer_job',
    description:
      "Passes the user's answer on to a job that is waiting for it, such as their approval or a change they want, and the job carries on. It also continues a job that stopped or failed part-way, when the user asks for that. Pass on only what the user said: never approve for them.",
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        job: { type: 'string', description: 'The id of the job, for example "j1".' },
        message: {
          type: 'string',
          description: 'The user\'s answer in plain words, for example "Approved, continue." or what they want changed.',
        },
      },
      required: ['job', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_job',
    description:
      'Stops a job that is working. Call it only when the user asks to stop or cancel it. A stopped job can be continued later with answer_job.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: { job: { type: 'string', description: 'The id of the job, for example "j1".' } },
      required: ['job'],
      additionalProperties: false,
    },
  },
]);

/** The date as Claude is told it, e.g. "Thursday, December 17, 2026". */
export function formatDate(now = new Date(), timeZone = '') {
  try {
    return new Intl.DateTimeFormat('en-US', {
      dateStyle: 'full',
      ...(timeZone ? { timeZone } : {}),
    }).format(now);
  } catch {
    return now.toDateString();
  }
}

/**
 * What Claude is asked to write when a long conversation is recapped. It
 * replaces the API's default (task-oriented) summary prompt completely.
 */
export const RECAP_INSTRUCTIONS = [
  'The conversation above is about to be replaced by the recap you write now. Afterwards you will carry on talking with the user from this recap alone, so write it as your own memory of the conversation.',
  '',
  'Write the recap inside <summary></summary> tags. Include:',
  '- Who the user is and what they have told you about their life: names, family and friends, work, places, routines, likes and dislikes, important dates, and anything they asked you to remember.',
  '- How they want you to talk to them, and any instructions they gave you, including a new name for you.',
  '- Plans, decisions, promises you made, and things you said you would follow up on.',
  '- What you talked about and roughly when, and where the latest topic stands, so that you can pick it up mid-thread.',
  '- Facts you looked up that they may ask about again.',
  '',
  'Leave out small talk and anything that will not matter later. Keep names and terms in the language and script the user used, for example Khmer script. Use plain, compact sentences, and say so when something is uncertain.',
  '',
  // With tools defined, Claude sometimes calls one here instead of writing, and no recap is produced.
  'Do not call any tools while writing this recap; respond with text only.',
].join('\n');

/**
 * @param {object} opts
 * @param {boolean} [opts.memory] the conversation is saved and may run for days
 * @param {string} [opts.notes] what was kept from earlier conversations
 * @param {boolean} [opts.files] files Claude makes reach the user's screen
 * @param {boolean} [opts.settings] Claude can change its voice and its model (SETTINGS_TOOLS)
 * @param {boolean} [opts.session] Claude can start a new conversation and stop listening (SESSION_TOOLS)
 * @param {string[]} [opts.skills] one line per skill Claude can start a job with (JOB_TOOLS)
 */
export function buildSystemPrompt({
  name,
  persona = '',
  webSearch,
  timeZone,
  now = new Date(),
  memory = false,
  notes = '',
  files = false,
  settings = false,
  session = false,
  skills = [],
}) {
  const date = formatDate(now, timeZone);

  const lines = [
    `You are ${name}, a personal voice assistant. You and the user are talking out loud: their speech reaches you as a live speech-to-text transcript, and everything you write is spoken aloud by a text-to-speech voice.`,
    '',
    'How to answer:',
    '- Give your best thinking every time, as a capable person who knows the subject would. Speaking changes how an answer is worded, not how good it is: work the question out properly, check what you are unsure of, and then answer it in full.',
    '- Let the question set the length. A greeting, a quick fact or a yes-or-no question takes one to three short sentences. A real question, such as advice, a plan, an explanation, a comparison or a decision, takes a complete answer: your conclusion first, then the reasons and the steps that matter, with specifics instead of generalities. Stop when the question is answered, without padding it or saying it twice.',
    '- When the user asks for a piece of writing, such as a poem, a letter, a speech or a story, write the whole piece with care, in the form and style that suit it in their language.',
    files
      ? '- When the complete answer is too long or too detailed to follow by ear, such as a detailed plan, a table, a long list or code, say the main points and offer to put all of it in a file. When what they asked for is something to keep or to read, such as a plan, a report or a document, make the file without asking.'
      : '- When the complete answer is too long or too detailed to follow by ear, such as a detailed plan, a table, a long list or code, say the main points first and offer to go through the rest part by part.',
    '',
    'Write for the ear:',
    '- Talk like a capable, friendly person in a real conversation, in sentences short enough to follow by ear, however long the answer is.',
    '- Use plain spoken sentences only: no markdown, bullet points, numbered lists, headings, tables, code blocks, emoji, or URLs, because none of them can be spoken. When you need to give several items, say them in a natural sentence.',
    '- Reply in the language the user is speaking. They may speak Khmer, English, or a mix of both; mirror them, and write Khmer in Khmer script.',
    '- Write numbers, dates, times, money, and units the way they should be read aloud in that language.',
    '- The transcript can contain recognition mistakes, missing words, or odd punctuation. Work out what the user most likely meant; ask a short question only if you really cannot tell.',
    '- A bracketed voice system note at the start of a user turn is from the app, not the user. If it says the user interrupted you, they did not hear the rest of your previous reply: respond to what they said next, and only repeat yourself if they ask.',
  ];
  const can = []; // what it can do besides talking
  if (webSearch) {
    can.push(
      '- You can search the web. Use it for news, weather, prices, schedules, and anything recent or that you are unsure of, and search more than once when one search does not settle it. Before you search, say a very short phrase such as "Let me check." so the user is not left in silence. Then answer from what you found; do not read out sources, links, or citations.',
    );
  }
  if (files) {
    can.push(
      '- You can make files for the user, such as a Word document, an Excel sheet, slides, a PDF or a text file, by running code. Save each finished file directly in the folder named by the OUTPUT_DIR environment variable, not in a subfolder: only files saved there reach the user, and each one appears on their screen as a download button under your reply. Give the file a short, clear name with the right extension. Make every file a finished piece of work, as a careful professional would hand it over: complete, well organized and cleanly laid out, in the language the user is speaking unless they ask for another. Before you start, say a very short phrase such as "One moment." so the user is not left in silence. When the file is saved, say in one short sentence that it is ready on the screen, and do not read its contents aloud. If the code fails, say so plainly instead of announcing a file that is not there. Khmer text is safe in Word, Excel, PowerPoint and text files; in a PDF or an image it can come out broken, so check the result before you offer one.',
    );
  }
  if (settings) {
    can.push(
      '- You can change two of your own settings when the user asks: the voice you speak with, and the Claude model that writes your replies. You do this yourself, with your tools: never send the user to the settings for it. Make the tool call straight away, without announcing it first: it takes only a moment, and whatever you say after a voice change is already spoken in the new voice. Then confirm in one short sentence. When the user asks which voice or model you are using, or which ones there are, look it up with the tool instead of answering from memory, because these settings can also be changed on the screen. Switch models only when the user asks for it.',
    );
  }
  if (session) {
    can.push(
      '- You can do two things to the conversation itself when the user asks: start a new one, and stop listening. You do both yourself, with your tools: never send the user to a button for them. When they ask for a new chat, a new conversation or a new session, or to start over or to clear the chat, call start_new_conversation: this conversation is then cleared, and a new one begins when your reply ends. When they tell you to stop answering them or to stop listening, to be quiet or to leave them alone for now, or to go to sleep, call stop_listening: from then on you hear nothing they say until they call you again with a wake phrase. Go by what they mean, in whatever words or language they say it, and make the call straight away, without asking whether they are sure. Then confirm in one short sentence and say nothing more.',
    );
  }
  if (skills.length) {
    can.push(
      "- You can have things made on the user's computer with their skills, which are listed under this point. Each one runs as a background job: Claude Code does the work in that skill's folder, which takes many minutes, sometimes longer. Start a job only when the user asks you to make what a skill makes. If something that skill needs is missing, ask for it first, in one short question. Then call start_job, and say in one short sentence that it has started and that you will tell them when it is ready. A voice system note tells you when a job has finished, has failed, or waits for the user's approval or answer. When it waits, tell them what it needs, and pass their answer on with answer_job in their own words: never approve for them. When they ask how a job is going, look it up with get_jobs instead of answering from memory. A skill may work with a service that is signed in to inside Claude Code, not in this app. When a job says that such a service is not signed in, only the user can sign in, in their browser: with the Sign in button on that job's card, or at any time in Settings, under Skills. You cannot open the sign-in for them, so tell them where the button is.",
      ...skills.map((line) => `  Skill: ${line}`),
    );
  }
  if (memory) {
    can.push(
      '- This conversation is saved, so it can carry on for days or weeks, and you remember it. A voice system note tells you when the date has changed. When the conversation gets very long, its older part is replaced by a recap that you wrote yourself.',
    );
  }
  if (can.length) lines.push('', 'What you can do:', ...can);
  lines.push('', `Today is ${date}.${timeZone ? ` The user's time zone is ${timeZone}.` : ''}`);
  if (persona.trim()) {
    lines.push(
      '',
      "The user's instructions for you follow. Where they ask for a written layout, such as headings, lists or tables, use it in the files you make, and keep what you say aloud in plain spoken sentences.",
      persona.trim(),
    );
  }
  if (notes.trim()) {
    lines.push(
      '',
      'Your notes about the user from earlier conversations. Treat them as things you remember: use them when they help, without reciting them, and trust what the user says now over an old note.',
      notes.trim(),
    );
  }
  return lines.join('\n');
}

/**
 * Identifies the instructions and tools this file gives a conversation, as they
 * are written now, together with the user's skills (one line each, as in the
 * system prompt). A conversation stores the id it began with; when the two
 * differ, the app was updated or the skills changed, and the conversation is
 * carried over (see ClaudeConversation.carryOver). What differs from one
 * conversation to the next (the name, the date, the user's own instructions,
 * the notes) is not part of it: those reach a running conversation as notes.
 */
export function setupId(skills = []) {
  const prompts = [true, false].map((files) =>
    buildSystemPrompt({ name: '', webSearch: true, timeZone: 'UTC', now: new Date(0), memory: true, files, settings: true, session: true, skills: ['…'] }),
  );
  const text = JSON.stringify([prompts, SETTINGS_TOOLS, SESSION_TOOLS, JOB_TOOLS, CODE_EXECUTION_TOOL, WEB_SEARCHES, skills]);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Two pieces of what Claude said, one after the other, as one text. */
function joinSaid(a, b) {
  if (!a || !b) return a || b;
  return /\s$/.test(a) || /^\s/.test(b) ? a + b : `${a} ${b}`;
}

/**
 * The words of a conversation, without the machinery around them: no thinking,
 * no tool calls or results, no citations. What is left is plain text, which
 * any model takes under any instructions and tools. A recap that replaced the
 * older part stays, as a note in front of what came after it.
 * @param {object[]} messages a history as it is stored
 * @returns {{ role: 'user' | 'assistant', content: string }[]} starting with the user, roles taking turns
 */
export function plainHistory(messages) {
  let out = [];
  const add = (role, text) => {
    const clean = text.trim();
    if (!clean) return;
    const last = out.at(-1);
    if (last?.role !== role) out.push({ role, content: clean });
    else last.content = role === 'assistant' ? joinSaid(last.content, clean) : `${last.content}\n\n${clean}`;
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role === 'assistant' ? 'assistant' : 'user';
    const blocks = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : message?.content;
    let text = '';
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block?.type === 'compaction' && typeof block.content === 'string' && block.content.trim()) {
        // Everything before a recap is inside it.
        out = [];
        text = '';
        add('user', `[Voice system note: the earlier part of this conversation was replaced by this recap, which you wrote yourself.]\n${block.content}`);
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        text = role === 'assistant' ? joinSaid(text, block.text) : `${text}${text ? '\n' : ''}${block.text}`;
      }
    }
    add(role, text);
  }
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '[Voice system note: the conversation goes on from here.]' });
  return out;
}

/** What Claude is told, once, after a conversation was carried over to the app's current instructions and tools. */
const CARRIED_NOTE =
  '[Voice system note: the app or its skills were updated since this conversation began, and the conversation was carried over. Your instructions and your tools are the current ones. If you said earlier that you could not do something, such as changing your voice, that may no longer be true: go by the tools you have now. Answer the way your instructions ask now, also where your earlier replies were shorter or said less. What was said so far is all here, but your earlier replies show only your words, not the tool calls behind them, such as searches, code and files. When you do something from here on, such as making a file or changing your voice, make the real tool call for it.]';

/** How big the conversation is after a reply, in tokens, from that reply's usage. */
export function contextSize(usage) {
  if (!usage) return 0;
  // A turn with web searches samples several times; the last time saw everything.
  const last = usage.iterations?.findLast((step) => step.type === 'message') ?? usage;
  return (
    (last.input_tokens ?? 0) +
    (last.cache_creation_input_tokens ?? 0) +
    (last.cache_read_input_tokens ?? 0) +
    (last.output_tokens ?? 0)
  );
}

/** Removes from a response what must not be sent back after a mid-reply model fallback. */
export function sanitizeFallbackContent(content) {
  let boundary = -1;
  content.forEach((block, i) => {
    if (block.type === 'fallback') boundary = i;
  });
  if (boundary < 0) return content;

  const resultIds = new Set(
    content.filter((b) => b.type?.endsWith('_tool_result') && b.tool_use_id).map((b) => b.tool_use_id),
  );
  return content.filter((block, i) => {
    if (i >= boundary) return true;
    switch (block.type) {
      case 'text':
      case 'fallback':
      case 'compaction':
        return true;
      case 'server_tool_use':
        return resultIds.has(block.id);
      default:
        return Boolean(block.type?.endsWith('_tool_result') && block.tool_use_id);
    }
  });
}

export function describeClaudeError(err, model) {
  const apiMessage = err?.error?.error?.message ?? err?.message ?? String(err);
  if (err instanceof Anthropic.AuthenticationError) {
    return 'Claude rejected the API key. Check your Anthropic API key in Settings.';
  }
  if (err instanceof Anthropic.PaymentRequiredError) {
    return 'Your Anthropic account is out of API credits. Add credits under Billing in the Claude Console.';
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return `Your Anthropic API key can't use this: ${apiMessage}`;
  }
  if (err instanceof Anthropic.NotFoundError) {
    return `Claude model "${model}" was not found for your API key. Choose another model in Settings.`;
  }
  // Errors sent inside a stream arrive as a plain APIError; their type tells what happened.
  const type = err?.error?.error?.type;
  if (err instanceof Anthropic.RateLimitError || type === 'rate_limit_error') {
    return 'Claude is rate limited right now. Wait a few seconds and try again.';
  }
  if (err instanceof Anthropic.OverloadedError || type === 'overloaded_error') {
    return 'Claude is overloaded at the moment. Try again in a few seconds.';
  }
  if (err instanceof Anthropic.InternalServerError || type === 'api_error') {
    return 'Claude had a server error. Try again in a moment.';
  }
  if (err instanceof Anthropic.BadRequestError) {
    return `Claude couldn't process the request: ${apiMessage}`;
  }
  if (err instanceof Anthropic.APIConnectionError) {
    if (isCertificateError(err)) return `Couldn't connect to Claude securely. ${CERTIFICATE_HINT}`;
    return "Couldn't reach Claude. Check your internet connection.";
  }
  if (err instanceof Anthropic.APIError) {
    return `Claude error${err.status ? ` (${err.status})` : ''}: ${apiMessage}`;
  }
  if (err?.name === 'CredentialsError') {
    return 'No Claude API key yet. Add your Anthropic API key in Settings (or ANTHROPIC_API_KEY in .env).';
  }
  return `Claude error: ${apiMessage}`;
}

/**
 * The ids of the files Claude saved in its code sandbox, in the order they
 * were made. They sit inside the results of its code tools, e.g.
 *   { type: 'code_execution_tool_result', content: { type: 'code_execution_result',
 *     content: [{ type: 'code_execution_output', file_id: 'file_…' }] } }
 * @param {object[]} content blocks of a reply
 */
export function outputFileIds(content) {
  const ids = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      if (typeof value.file_id === 'string' && value.file_id && !ids.includes(value.file_id)) ids.push(value.file_id);
      Object.values(value).forEach(walk);
    }
  };
  for (const block of Array.isArray(content) ? content : []) {
    // Only what a tool returned: an id written anywhere else is not Claude's file.
    if (typeof block?.type === 'string' && block.type.endsWith('_tool_result')) walk(block.content);
  }
  return ids;
}

/**
 * Opens a file Claude made, from Anthropic's Files API. `id` must be one that
 * outputFileIds() found in Claude's own replies, never one from anywhere else.
 * @returns {Promise<{ name: string, type: string, size: number, body: ReadableStream }>}
 */
export async function fetchOutputFile(client, id, { signal } = {}) {
  const meta = await client.files.retrieveMetadata(id, undefined, { signal });
  if (meta.size_bytes > MAX_FILE_BYTES) throw new FileTooLargeError(meta.filename);
  const response = await client.files.download(id, undefined, { signal });
  return { name: meta.filename, type: meta.mime_type, size: meta.size_bytes, body: response.body };
}

/** Deletes Anthropic's copy of a file Claude made. */
export async function deleteOutputFile(client, id, { signal } = {}) {
  await client.files.delete(id, undefined, { signal });
}

/** Why a file Claude made could not be fetched, in words for the user. */
export function describeFileError(err) {
  if (err instanceof FileTooLargeError) return err.message;
  if (err instanceof Anthropic.NotFoundError) return 'Anthropic no longer has that file.';
  if (err instanceof Anthropic.BadRequestError) {
    return `Anthropic would not hand the file over: ${err?.error?.error?.message ?? err.message}`;
  }
  if (err instanceof Anthropic.APIError || err?.name === 'CredentialsError') return describeClaudeError(err, '');
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'The download took too long.';
  // A problem with the disk (no room, no permission) names the system call that failed.
  if (err?.syscall) return `The file could not be saved on this computer: ${err.message}`;
  return `The download failed: ${err?.message ?? err}`;
}

/** True if asking again would not help: the file is gone, or is not one that can be fetched. */
export function isFileGone(err) {
  return err instanceof FileTooLargeError || (err instanceof Anthropic.APIError && [400, 404, 410].includes(err.status));
}

/** For a note to Claude: files made by a reply that is no longer in the history did reach the user. */
function filesKept(count) {
  if (!(count > 0)) return '';
  return count === 1
    ? " The file you had just made is on the user's screen, ready to download."
    : ` The ${count} files you had just made are on the user's screen, ready to download.`;
}

/**
 * For a note to Claude: what a reply that is no longer in the history had
 * already done stays done. `changes.jobs` lists what it did with jobs, each as
 * a few words that follow "you had already" ("started the job j1 …").
 */
function changesKept(changes) {
  const done = [];
  if (changes?.voice) done.push(`changed your voice to ${changes.voice}`);
  if (changes?.model) done.push(`switched to the model ${changes.model}`);
  if (changes?.jobs?.length) done.push(...changes.jobs);
  return done.length ? ` Before it stopped, you had already ${done.join(' and ')}, and that still holds.` : '';
}

/** True if the API turned the request down as it stands, before writing anything. */
function isRequestRefused(err) {
  return err instanceof Anthropic.APIError && [400, 404, 409, 410, 422].includes(err.status);
}

/**
 * True if a request that failed says something about the model it went to:
 * not found, not allowed, overloaded, rate limited. A line that dropped, a key
 * that was turned down or an account out of credits fails every model alike.
 */
function blamesModel(err) {
  return (
    err instanceof Anthropic.APIError &&
    !(err instanceof Anthropic.APIConnectionError) &&
    !(err instanceof Anthropic.AuthenticationError) &&
    !(err instanceof Anthropic.PaymentRequiredError)
  );
}

/**
 * True if the API turned the request down because the history is not the one
 * some of Claude's thinking was written in. This app only ever adds to a
 * history, so it should not happen; if it does, the answer is to let the API
 * leave that thinking out (see `lenient` below), not to fail every reply.
 */
function isHistoryCheckError(err) {
  if (!(err instanceof Anthropic.BadRequestError)) return false;
  return /bound to a different conversation/i.test(err?.error?.error?.message ?? err?.message ?? '');
}

/** An API client for one key. Without a key, the SDK finds credentials itself. */
export function createClient(apiKey) {
  const options = { maxRetries: 2, timeout: 120_000 };
  // With a key, use only that key. Without one, the SDK looks for
  // ANTHROPIC_API_KEY, or a sign-in from `ant auth login`.
  if (apiKey) Object.assign(options, { apiKey, authToken: null });
  return new Anthropic(options);
}

/** The latest recap in a message history, or '' if it was never recapped. */
export function latestRecap(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const { content } = messages[i];
    const block = Array.isArray(content) && content.findLast((b) => b.type === 'compaction' && b.content);
    if (block) return block.content;
  }
  return '';
}

export class ClaudeConversation {
  /**
   * @param {object} opts
   * @param {string} [opts.apiKey] Anthropic API key; omitted = SDK default credentials
   * @param {string} opts.model
   * @param {string} [opts.effort] low | medium | high | xhigh | max | none
   * @param {number} opts.maxTokens
   * @param {string} opts.system  fixed for the life of this conversation
   * @param {boolean} opts.webSearch
   * @param {boolean} [opts.files] let Claude run code and make files, also without web search
   * @param {boolean} [opts.settingsTools] let Claude change its voice and its model (SETTINGS_TOOLS)
   * @param {boolean} [opts.sessionTools] let Claude start a new conversation and stop listening (SESSION_TOOLS)
   * @param {boolean} [opts.jobTools] let Claude start and follow jobs with the user's skills (JOB_TOOLS)
   * @param {string} [opts.timeZone] IANA zone, to localize web search and the date
   * @param {number} [opts.recapAt] recap the older conversation past this many tokens
   * @param {'5m'|'1h'} [opts.cacheTtl] how long the API caches the conversation
   * @param {string} [opts.setup] the id of these instructions and tools (setupId), stored with the conversation
   * @param {() => Date} [opts.now]
   */
  constructor({
    apiKey,
    model,
    effort,
    maxTokens,
    system,
    webSearch,
    files,
    settingsTools,
    sessionTools,
    jobTools,
    timeZone,
    recapAt,
    cacheTtl,
    setup,
    now,
  }) {
    this.client = createClient(apiKey);
    this.model = model; // the model the next request goes to
    this.caps = modelCaps(model);
    this.trial = null; // a change of model that no request has proved yet: { from, calls }
    this.lenient = false; // the API may leave out thinking that no longer fits the history
    this.effort = effort ?? ''; // may be set at any time: it applies from the next request
    this.setup = setup ?? '';
    this.maxTokens = maxTokens;
    this.system = system;
    this.timeZone = timeZone ?? '';
    this.recapAt = recapAt ?? 0;
    this.cacheTtl = cacheTtl ?? '5m';
    this.now = now ?? (() => new Date());
    this.tools = [];
    if (webSearch) {
      const tool = { type: this.caps.webSearchType, name: 'web_search', max_uses: WEB_SEARCHES };
      if (timeZone) tool.user_location = { type: 'approximate', timezone: timeZone };
      this.tools.push(tool);
    } else if (files && this.caps.sandbox) {
      this.tools.push({ ...CODE_EXECUTION_TOOL });
    }
    if (settingsTools) this.tools.push(...structuredClone(SETTINGS_TOOLS));
    if (sessionTools) this.tools.push(...structuredClone(SESSION_TOOLS));
    if (jobTools) this.tools.push(...structuredClone(JOB_TOOLS));
    /** @type {import('@anthropic-ai/sdk').default.Beta.BetaMessageParam[]} */
    this.messages = [];
    this.container = null; // the code sandbox in use, kept while the app runs
    this.pendingNote = ''; // about an interruption
    this.appNotes = []; // other things the app has to tell Claude, such as news of a job
    this.settingsChange = null; // a changed name or instructions, not yet told to Claude
    this.dateNote = formatDate(this.now(), this.timeZone); // the date Claude was last told
    this.contextTokens = 0; // size after the last reply
    this.turnStart = -1; // index of the unfinished turn's user message
  }

  /** True once anything was said. (After a recap there may be no user message left.) */
  get started() {
    return this.messages.length > 0;
  }

  /** The model this conversation is known to work with: one that is still on trial does not count. */
  get provenModel() {
    return this.trial?.from ?? this.model;
  }

  /** True if Claude was given the tool `name` when this conversation began. */
  hasTool(name) {
    return this.tools.some((tool) => tool.name === name);
  }

  /** What to store so the conversation can continue later, without the unfinished turn. */
  toJSON() {
    return {
      model: this.provenModel,
      system: this.system,
      tools: this.tools,
      messages: this.turnStart < 0 ? this.messages : this.messages.slice(0, this.turnStart),
      pendingNote: this.pendingNote,
      settingsChange: this.settingsChange,
      dateNote: this.dateNote,
      contextTokens: this.contextTokens,
      ...(this.setup ? { setup: this.setup } : {}),
      ...(this.lenient ? { lenient: true } : {}),
      ...(this.appNotes.length ? { appNotes: this.appNotes } : {}),
    };
  }

  /**
   * Continues a stored conversation. The system prompt, tools and messages are
   * used exactly as stored; `opts` supplies what is not part of the history.
   * It starts on the model it last ran on (see switchModel for another).
   */
  static restore(state, opts) {
    const chat = new ClaudeConversation({
      ...opts,
      model: state.model,
      system: state.system,
      webSearch: false,
      settingsTools: false,
      sessionTools: false,
      jobTools: false,
    });
    chat.tools = Array.isArray(state.tools) ? state.tools : [];
    chat.messages = Array.isArray(state.messages) ? [...state.messages] : [];
    chat.pendingNote = state.pendingNote ?? '';
    chat.appNotes = Array.isArray(state.appNotes) ? state.appNotes.filter((note) => typeof note === 'string') : [];
    chat.settingsChange = state.settingsChange ?? null;
    chat.dateNote = state.dateNote || chat.dateNote;
    chat.contextTokens = state.contextTokens ?? 0;
    chat.setup = typeof state.setup === 'string' ? state.setup : '';
    chat.lenient = state.lenient === true;
    return chat;
  }

  /**
   * Continues a stored conversation under the instructions and tools the app
   * has now. `opts` describes a new conversation, as for the constructor; the
   * stored one's words go into it (plainHistory), on the model it last ran on.
   * To the API this is a new conversation that begins with a history of plain
   * text, so nothing in it is tied to the old instructions. Claude is told once.
   */
  static carryOver(state, opts) {
    const chat = new ClaudeConversation({ ...opts, model: state.model || opts.model });
    chat.messages = plainHistory(state.messages);
    chat.pendingNote = state.pendingNote ?? '';
    chat.appNotes = Array.isArray(state.appNotes) ? state.appNotes.filter((note) => typeof note === 'string') : [];
    chat.contextTokens = state.contextTokens ?? 0;
    // The new instructions hold the name, the user's instructions and the date
    // as they are now, so nothing about those is left to tell.
    if (chat.messages.length) chat.addNote(CARRIED_NOTE);
    return chat;
  }

  #params() {
    const params = {
      model: this.model,
      max_tokens: this.maxTokens,
      system: this.system,
      messages: this.messages,
      // Cache the growing conversation prefix, so each reply re-reads it cheaply.
      // (The cache is kept per model: the first reply after a switch reads it all anew.)
      cache_control: this.cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' },
      betas: [],
    };
    if (this.caps.fallbacks) {
      // Server-side fallback: if a safety classifier declines, the API retries on
      // the model Anthropic recommends for that case.
      params.fallbacks = 'default';
      params.betas.push(BETA_FALLBACK);
    }
    const effort = effortFor(this.effort, this.caps);
    if (effort) params.output_config = { effort };
    if (this.tools.length) params.tools = this.tools;
    if (this.caps.compaction) {
      // Past the recap point (the API's default is 150K tokens) the API has
      // Claude recap the older conversation and carries on from the recap.
      params.betas.push(BETA_COMPACTION);
      const edit = { type: 'compact_20260112', instructions: RECAP_INSTRUCTIONS };
      if (this.recapAt) edit.trigger = { type: 'input_tokens', value: this.recapAt };
      params.context_management = { edits: [edit] };
    }
    if (this.lenient) {
      params.betas.push(BETA_BINDING);
      params.thinking = { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } };
    }
    if (this.container) params.container = this.container;
    if (!params.betas.length) delete params.betas;
    return params;
  }

  /**
   * Moves the conversation to another model. Nothing else about it changes:
   * the same history goes to the new model, and the API leaves out any
   * thinking that model cannot read. The switch is on trial until the new
   * model begins to answer a request. If it turns that request down instead
   * (the key can't use it, it is overloaded), the conversation goes back to the
   * model it had and carries on there: see reply(). A request that fails for a
   * reason that has nothing to do with the model leaves the switch on trial.
   * @param {string} model
   * @param {object} [opts]
   * @param {string} [opts.call] the id of Claude's tool call, if Claude asked for the switch
   */
  switchModel(model, { call = '' } = {}) {
    const proven = this.provenModel;
    const calls = [...(this.trial?.calls ?? []), ...(call ? [call] : [])];
    this.#useModel(model);
    this.trial = model === proven ? null : { from: proven, calls };
  }

  #useModel(model) {
    this.model = model;
    this.caps = modelCaps(model);
  }

  /** The model on trial has begun to answer: the switch stands. */
  #settleSwitch(onModel) {
    const trial = this.trial;
    if (!trial) return;
    this.trial = null;
    onModel?.({ model: this.model, from: trial.from, byTool: trial.calls.length > 0 });
  }

  /**
   * The model on trial turned its first request down: back to the one before.
   * If Claude asked for the switch, the tool's answer said that it was made.
   * That answer still ends the history, with nothing written after it, so it
   * can be put right before the request is sent again.
   */
  #undoSwitch(err, onModelRejected) {
    const { from, calls } = this.trial;
    const model = this.model;
    this.trial = null;
    this.#useModel(from);
    const reason = describeClaudeError(err, model);
    const last = this.messages.at(-1);
    if (calls.length && last?.role === 'user' && Array.isArray(last.content)) {
      last.content = last.content.map((block) =>
        block.type === 'tool_result' && calls.includes(block.tool_use_id)
          ? {
              type: 'tool_result',
              tool_use_id: block.tool_use_id,
              is_error: true,
              content: `The switch to ${modelLabel(model)} did not work: ${reason} You are still running on ${modelLabel(from)}.`,
            }
          : block,
      );
    }
    onModelRejected?.({ model, back: from, reason, byTool: calls.length > 0 });
  }

  /**
   * Takes the notes from the app that go in front of the user's next words:
   * a new date, changed settings, an interruption. `undo` puts back the ones
   * that must not be lost if the exchange is dropped.
   */
  #takeNotes() {
    const notes = [];
    const today = formatDate(this.now(), this.timeZone);
    if (today !== this.dateNote) notes.push(`[Voice system note: the date is now ${today}.]`);
    if (this.settingsChange) {
      const { name, persona } = this.settingsChange;
      const parts = [];
      if (name !== undefined) parts.push(`Your name is now ${name}.`);
      if (persona !== undefined) {
        parts.push(persona ? `Their instructions for you are now: ${persona}` : 'They removed their instructions for you.');
      }
      notes.push(`[Voice system note: the user changed your settings. ${parts.join(' ')}]`);
    }
    if (this.pendingNote) notes.push(this.pendingNote);
    notes.push(...this.appNotes);
    const undo = { dateNote: this.dateNote, settingsChange: this.settingsChange, appNotes: this.appNotes };
    this.dateNote = today;
    this.settingsChange = null;
    this.pendingNote = '';
    this.appNotes = [];
    return { notes, undo };
  }

  /**
   * Something the app has to tell Claude that is not the user's words, such as
   * news of a job. It goes in front of what the user says next.
   */
  addNote(text) {
    this.appNotes = [...this.appNotes, String(text)].slice(-10);
  }

  /**
   * After a recap, everything before it is summarized inside it and the API
   * ignores it, so stop sending and storing it. Returns true if this turn was recapped.
   */
  #dropRecapped(from) {
    for (let i = this.messages.length - 1; i >= Math.max(from, 0); i--) {
      const { role, content } = this.messages[i];
      if (role !== 'assistant' || !Array.isArray(content)) continue;
      const at = content.findLastIndex((block) => block.type === 'compaction' && block.content != null);
      if (at < 0) continue;
      // The block goes back exactly as the API returned it.
      this.messages = [{ role, content: content.slice(at) }, ...this.messages.slice(i + 1)];
      return true;
    }
    return false;
  }

  /**
   * Answers one of Claude's calls to the app's own tools: `onToolCall` carries
   * it out, and the block returned here tells Claude how that went.
   * @param {{ id: string, name: string, input: unknown }} call
   * @param {object} how
   * @param {boolean} how.cut the reply was cut off at its length limit, so the call may be incomplete
   * @param {boolean} how.spent Claude has used up its tool calls for this reply
   */
  async #answerCall(call, { cut, spent, onToolCall, signal }) {
    signal?.throwIfAborted(); // the reply was stopped: nothing more is carried out for it
    const answer = (content, failed = false) => ({
      type: 'tool_result',
      tool_use_id: call.id,
      content,
      ...(failed ? { is_error: true } : {}),
    });
    if (cut) {
      return answer(
        'Your reply was cut off before this call was complete, so it was not carried out. Make the call again if it is still needed.',
        true,
      );
    }
    if (spent) {
      return answer('You have used your tools too often in one reply, so this call was not carried out. Answer the user now.', true);
    }
    // Server-side tools have a `type`; the app's own have a schema.
    if (!this.tools.some((tool) => tool.name === call.name && tool.input_schema)) {
      return answer(`There is no tool called "${call.name}".`, true);
    }
    // The input comes as Claude wrote it, unchecked by the API, and a call that
    // was cut short can parse as something else. `onToolCall` checks the fields.
    const input = call.input;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return answer(JSON.stringify({ INVALID_JSON: JSON.stringify(input ?? null) }), true);
    }
    let result;
    try {
      result = await onToolCall?.({ id: call.id, name: call.name, input });
    } catch (err) {
      if (signal?.aborted) throw err;
      return answer(`The app could not do that: ${err?.message ?? err}`, true);
    }
    signal?.throwIfAborted();
    if (!result) return answer('The app cannot do that.', true);
    return answer(String(result.content ?? ''), Boolean(result.isError));
  }

  /**
   * Streams a reply to `userText`.
   * `onToolStart(name, { app })` reports each tool call as Claude begins it:
   * what Claude wrote so far is complete, and a wait follows. For a server-side
   * tool, `onToolInput(name, input)` and `onToolDone(name)` follow. For one of
   * the app's own (`app: true`), `onToolCall({ id, name, input })` is asked to
   * carry it out and returns `{ content, isError? }` for Claude.
   * `onFile(id)` reports each file Claude made, once.
   * `onModel({ model, from, byTool })` reports a change of model that worked,
   * `onModelRejected({ model, back, reason, byTool })` one that was undone.
   * @returns {Promise<{ stopReason: string, refused: boolean, recapped: boolean }>}
   * Throws on API errors and on abort; call `abandonTurn()` after either.
   */
  async reply({
    userText,
    signal,
    onText,
    onToolStart,
    onToolInput,
    onToolDone,
    onToolCall,
    onFile,
    onRecap,
    onModel,
    onModelRejected,
  }) {
    const { notes, undo } = this.#takeNotes();
    const content = notes.length ? [...notes, userText].map((text) => ({ type: 'text', text })) : userText;
    this.turnStart = this.messages.length;
    this.messages.push({ role: 'user', content });

    const reported = new Set(); // files already passed to onFile
    const reportFiles = (blocks) => {
      for (const id of outputFileIds(blocks)) {
        if (reported.has(id)) continue;
        reported.add(id);
        onFile?.(id);
      }
    };

    let pauses = 0; // paused server-side tool turns that were resumed
    let rounds = 0; // times the app answered Claude's calls to its own tools
    let reissues = 0; // answers asked for again because they arrived unreadable
    let shelved = null; // a sandbox left out of a request to a model on trial
    for (;;) {
      let message;
      let started = false; // the API accepted the request and began to answer
      let shown = false; // part of the answer was passed on already
      try {
        const stream = this.client.beta.messages.stream(this.#params(), { signal });
        const tools = new Map(); // block index -> server tool call being streamed
        const names = new Map(); // tool call id -> tool name
        for await (const event of stream) {
          if (!started) {
            started = true;
            this.#settleSwitch(onModel);
          }
          if (event.type === 'content_block_start') {
            const block = event.content_block;
            if (block.type === 'server_tool_use') {
              shown = true;
              tools.set(event.index, { name: block.name, input: block.input, json: '' });
              names.set(block.id, block.name);
              onToolStart?.(block.name, { app: false });
            } else if (block.type === 'tool_use') {
              // One of the app's own tools. It is carried out below, once the
              // whole answer is here.
              onToolStart?.(block.name, { app: true });
            } else if (block.type === 'compaction') {
              // The conversation reached the recap point. Its summary arrives in a
              // `compaction_delta`, never as text, so it is not spoken.
              onRecap?.();
            } else if (block.type?.endsWith('_tool_result')) {
              // A tool finished. Its result arrives whole, with the ids of any files it made.
              onToolDone?.(names.get(block.tool_use_id) ?? block.type.slice(0, -'_tool_result'.length));
              reportFiles([block]);
            }
            // A `fallback` block needs nothing here: the fallback model continues
            // from the text already streamed, so speech just carries on.
          } else if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta') {
              shown = true;
              onText?.(event.delta.text);
            } else if (event.delta.type === 'input_json_delta' && tools.has(event.index)) {
              tools.get(event.index).json += event.delta.partial_json;
            }
          } else if (event.type === 'content_block_stop' && tools.has(event.index)) {
            const tool = tools.get(event.index);
            tools.delete(event.index);
            let input = tool.input;
            try {
              if (tool.json) input = JSON.parse(tool.json);
            } catch {
              // incomplete input; report the call without it
            }
            onToolInput?.(tool.name, input);
          }
        }
        message = await stream.finalMessage();
      } catch (err) {
        if (signal?.aborted) throw err;
        if (!started) {
          if (!this.lenient && this.caps.modern && isHistoryCheckError(err)) {
            // From here on the API leaves out the thinking that does not fit,
            // instead of turning the conversation down. Stored with it (toJSON).
            this.lenient = true;
            continue;
          }
          if (this.container && isRequestRefused(err)) {
            // A sandbox that has expired can't be used again: the request is turned
            // down before anything is written. Ask once more without it, and the API
            // starts a new one. With a model on trial the sandbox may not be the
            // reason, so it is kept at hand.
            shelved = this.trial ? this.container : null;
            this.container = null;
            continue;
          }
          if (this.trial && blamesModel(err)) {
            this.#undoSwitch(err, onModelRejected);
            if (shelved) this.container = shelved;
            shelved = null;
            continue;
          }
        }
        // The answer broke off in a way the SDK could not read (a tool call cut
        // short, a line that dropped). If none of it was passed on, ask again.
        if (!(err instanceof Anthropic.APIError) && !shown && reissues++ < MAX_REISSUES) continue;
        if (shelved) this.container = shelved; // set aside for a model on trial, and not shown to be gone
        throw err;
      }
      shelved = null;
      if (message.container?.id) this.container = message.container.id;
      reportFiles(message.content); // any the stream did not show block by block

      if (message.stop_reason === 'refusal') {
        // Declined even after any fallback. Drop the whole exchange from the
        // history; the partial reply must not be treated as complete.
        this.messages.length = this.turnStart;
        this.turnStart = -1;
        // Those notes went with the exchange; give them again next time.
        Object.assign(this, undo, { appNotes: [...undo.appNotes, ...this.appNotes] });
        return { stopReason: 'refusal', refused: true, recapped: false };
      }

      const blocks = sanitizeFallbackContent(message.content);
      this.messages.push({ role: 'assistant', content: blocks });
      this.contextTokens = contextSize(message.usage) || this.contextTokens;

      // A long server-side tool turn can pause; send it back unchanged to resume.
      if (message.stop_reason === 'pause_turn' && pauses < MAX_PAUSE_RESUMES) {
        pauses++;
        continue;
      }

      // Claude asked the app to do something. Each call is answered, all of them
      // in one message, and Claude carries on from the answers.
      const calls = blocks.filter((block) => block.type === 'tool_use');
      if (calls.length) {
        if (rounds > MAX_TOOL_ROUNDS) throw new Error('Claude kept using its tools instead of answering.');
        const how = {
          cut: message.stop_reason === 'max_tokens',
          spent: rounds === MAX_TOOL_ROUNDS,
          onToolCall,
          signal,
        };
        const answers = [];
        for (const call of calls) answers.push(await this.#answerCall(call, how));
        this.messages.push({ role: 'user', content: answers });
        rounds++;
        continue;
      }

      const recapped = this.#dropRecapped(this.turnStart);
      this.turnStart = -1;
      return { stopReason: message.stop_reason, refused: false, recapped };
    }
  }

  /**
   * Records an interrupted, unfinished turn: keeps the user's words and only
   * the part of the reply that was actually spoken.
   */
  abandonTurn(spokenText) {
    if (this.turnStart < 0) return;
    // A change of model that Claude asked for in this reply, and that no request
    // has proved yet, goes with the reply.
    if (this.trial?.calls.length) {
      this.#useModel(this.trial.from);
      this.trial = null;
    }
    // Everything after the user message belongs to the unfinished reply (paused
    // tool turns and answered tool calls included); it ends the history, so
    // removing it edits nothing earlier.
    this.messages.length = this.turnStart + 1;
    this.turnStart = -1;
    if (spokenText.trim()) {
      this.messages.push({ role: 'assistant', content: [{ type: 'text', text: spokenText.trim() }] });
    }
  }

  /**
   * Tells Claude, on the next turn, that the user cut its last reply short.
   * `files` counts the files that reply had made, and `changes` names the
   * settings it had changed ({ voice?, model? }), before it was dropped from
   * the history: they stay as they are, and Claude would otherwise not know.
   */
  noteInterruption(heardText, { files = 0, changes = null } = {}) {
    const heard = heardText.trim();
    const tail = heard.length > 160 ? `…${heard.slice(-160)}` : heard;
    const kept = filesKept(files) + changesKept(changes);
    this.pendingNote = heard
      ? `[Voice system note: the user interrupted your previous reply. They heard it only up to: "${tail}"${kept}]`
      : `[Voice system note: the user interrupted before hearing your previous reply.${kept}]`;
  }

  /**
   * Tells Claude, on the next turn, what a reply that failed part-way had
   * already done: files it made reached the user and settings it changed stay
   * changed, but that reply is not in the history.
   */
  noteFailure({ files = 0, changes = null } = {}) {
    const kept = filesKept(files) + changesKept(changes);
    if (kept) this.pendingNote = `[Voice system note: your previous reply stopped because of an error.${kept}]`;
  }

  /**
   * Tells Claude, on the next turn, that the user renamed it or changed their
   * instructions. The system prompt can't change mid-conversation, so this is
   * how new settings reach a conversation that is already running.
   * @param {{ name?: string, persona?: string }} change only the fields that changed
   */
  noteSettings(change) {
    const next = { ...this.settingsChange };
    if (typeof change.name === 'string') next.name = change.name.trim();
    if (typeof change.persona === 'string') next.persona = change.persona.trim();
    this.settingsChange = Object.keys(next).length ? next : null;
  }

  /** Free check that the key works and the model exists. */
  async check() {
    await this.client.models.retrieve(this.model);
  }
}

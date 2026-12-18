# kiri-nita

A voice assistant that runs on your own PC. You talk, it answers out loud, in
Khmer or English. **KiriTTS** listens and speaks, **Claude** thinks. You add
your two API keys, and that is all it needs.

```
 your voice ─► KiriTTS speech-to-text ─► Claude ─► KiriTTS text-to-speech ─► your speakers
             (live, streaming)          (thinks,   (sentence by sentence,
                                         can search  starts speaking before
                                         the web)    Claude has finished)
```

![The app in the browser: an orb that shows what it is doing, the Start button, and the conversation](docs/screenshot.png)

> [!IMPORTANT]
> **Made for a local PC, and for one person.** This is not a website to put on a server.
>
> - The app is a small server on **your own computer**. It listens on `127.0.0.1` only, and you open `http://localhost:3000` in a browser on the same PC.
> - Your API keys stay on that PC, in your browser or in a `.env` file. The local server uses them to call KiriTTS and Anthropic, and for nothing else.
> - The conversation, the notes about you and the files it makes are saved in the app's `data` folder, on your own disk.
> - There are no accounts and no sign-in. Whoever can reach the server talks with your keys, so don't put it on the internet or on a shared network.
> - Built and tested on **Windows 11**, with Node.js 24.24.0, Chrome 159 and Edge 159. The code has the branches for macOS and Linux, but it has not been run there yet.

## Contents

- [What it can do](#what-it-can-do)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [WebMCP](#webmcp)
- [Install](#install)
- [Run](#run)
- [Using it](#using-it)
- [Wake phrases](#wake-phrases)
- [Changing the voice or the model by asking](#changing-the-voice-or-the-model-by-asking)
- [A new chat, or quiet, by asking](#a-new-chat-or-quiet-by-asking)
- [Memory](#memory)
- [Files](#files)
- [Skills (short video)](#skills-short-video)
- [Costs](#costs)
- [Tuning](#tuning-optional-in-env)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Tests](#tests)

## What it can do

- **Wake phrases**: it stays quiet until you say **“Hey Kiri”**, **“Kiri talk”** or
  **“Let's start”**. You can change the phrases, or turn them off.
- **Hands-free**: once awake, just talk. It notices when you stop and answers.
- **It remembers**: the conversation is saved on your computer and carries on
  after you close the app. A very long one is recapped automatically.
- **Interrupt any time**: talk over it, or press **Esc**.
- **Push-to-talk** mode (hold **Space**) for noisy rooms.
- **It thinks before it answers**: a real question gets a complete, worked-out
  answer, a greeting gets a short one. How hard it thinks is a setting.
- **Web search** for news, weather, prices.
- **Files**: ask for a Word, Excel or PowerPoint file, a PDF or a text file, and
  it appears under the reply with a **Download** button.
- **Any KiriTTS voice**, including your own cloned voices, with a sample button.
- **Change it by asking**: *“Hey Kiri, change your voice to Bora”*, *“switch to
  Sonnet”*. The voice and the Claude model can both be changed out loud.
- **A new chat, or quiet, by asking**: *“start a new chat”* clears the
  conversation and begins a new one. *“Stop answering me”* makes it take nothing
  it hears until you say a wake phrase again.
- **Skills**: *“Hey Kiri, make a short video about why ice floats”*. Claude
  Code makes it on this computer in the background, and the assistant tells you
  when it is ready.
- **WebMCP**: in a browser that has it, an AI agent in the browser can read the
  voice and the model, and change them. See [WebMCP](#webmcp).
- You can also type.

## Architecture

Three things run on your PC: the page in your browser, a small Node.js server,
and (only for skills) Claude Code. Two services are on the internet: KiriTTS
and the Claude API.

```mermaid
flowchart LR
  subgraph pc["Your PC"]
    subgraph page["Browser page (public/)"]
      mic["Microphone"]
      out["Speaker and screen"]
      wm["WebMCP tools"]
    end
    subgraph srv["Local server (server/) on 127.0.0.1:3000"]
      sess["Voice session<br/>turns, wake phrases, echo"]
      conv["Claude conversation<br/>tools, memory, recap"]
      chunk["Sentence chunker"]
      jobs["Job manager"]
    end
    data[("data/ folder<br/>JSON files")]
    cc["Claude Code<br/>in a skill's folder"]
  end
  subgraph net["Internet"]
    stt["KiriTTS<br/>speech-to-text"]
    tts["KiriTTS<br/>text-to-speech"]
    claude["Claude API"]
    kmcp["KiriTTS MCP server"]
  end

  mic -->|"audio"| sess
  sess -->|"audio"| stt
  stt -->|"text"| sess
  sess -->|"what you said"| conv
  conv -->|"the conversation"| claude
  claude -->|"the reply, streamed"| conv
  conv -->|"reply text"| chunk
  chunk -->|"one sentence at a time"| tts
  tts -->|"audio"| sess
  sess -->|"audio, text, state"| out
  wm -.->|"voice or model"| sess
  conv -->|"saved every turn"| data
  conv -->|"start a job"| jobs
  jobs -->|"starts"| cc
  cc -.->|"narration"| kmcp
```

The page and the server talk over **one WebSocket** (`/ws`): microphone audio
goes up, speech and events come down. The server sits in the middle so that the
keys stay on your PC, one conversation lasts across reloads, and one place
decides when to listen, answer or stop.

### One spoken turn

```mermaid
sequenceDiagram
  actor You
  participant Page as Browser page
  participant Server as Local server
  participant STT as KiriTTS speech to text
  participant Claude as Claude API
  participant TTS as KiriTTS text to speech

  You->>Page: You speak
  Page->>Server: Microphone audio, 16 kHz PCM
  Server->>STT: Audio
  STT-->>Server: Live text, then the finished sentence
  Note over Server: Wake phrase heard? Its own echo? Talked over?
  Server->>Claude: The conversation and your sentence
  loop As the reply streams in
    Claude-->>Server: The next piece of text
    Server->>TTS: Each sentence, as soon as it is complete
    TTS-->>Server: Audio of that sentence
    Server-->>Page: Audio and text
    Page-->>You: It speaks
  end
  Note over Server: The turn is saved in data/conversation.json
```

1. The page records the microphone with an `AudioWorklet`, turns it into 16 kHz
   16-bit PCM, and sends it to the local server in 100 ms pieces.
2. The server passes the audio to KiriTTS's realtime speech-to-text. KiriTTS
   notices when you start and stop speaking, and returns the text.
3. The voice session decides what the text is: a wake phrase, the assistant
   hearing its own voice (dropped), you talking over it (the reply stops), or
   something to answer.
4. Claude gets the conversation and writes the reply as a stream. On the way it
   can think, search the web, run code to make a file, or call one of the app's
   tools (change the voice, switch the model, start a job, and so on).
5. The sentence chunker cuts the stream into sentences, English and Khmer. Each
   sentence goes to KiriTTS text-to-speech as soon as it is complete, so the
   assistant starts speaking before Claude has finished writing.
6. The audio streams back through the server to the page, which plays it
   without gaps and shows the text.
7. The turn is saved, so the conversation carries on after a reload or a
   restart.

### Where things are

| File | Role |
| --- | --- |
| `server/index.js` | Web server, `/api/*` endpoints, WebSocket at `/ws` |
| `server/session.js` | One voice session per tab: turn taking, interruptions, echo, push-to-talk, wake phrases, saving, carrying out a change of voice or model, a new chat or a quiet you asked for, starting jobs and reading their news out |
| `server/kiri-stt.js` | KiriTTS realtime speech-to-text (WebSocket, server-side voice activity detection) |
| `server/kiri.js` | KiriTTS speech (streamed WAV), voices, errors and retries |
| `server/claude.js` | Claude conversation: streaming, web search, files, the actions Claude can ask the app for (look up settings, change voice, switch model; start a new conversation, stop listening; start, look up, answer and stop a job), moving to another model, refusal fallback, history, recap, save and continue |
| `server/skills.js` | Reads the skill files in `skills` |
| `server/jobs.js` | Background jobs: starts Claude Code in a skill's folder, follows what it prints, continues it with your answer, stops it, remembers jobs in `data/jobs.json`. Also asks Claude Code whether a skill's service is signed in, and runs its sign-in, from a job's card or from Settings |
| `server/wake.js` | Finds a wake phrase at the start of what was said, allowing for recognition mistakes |
| `server/memory.js` | The conversation and notes in `data`: reads, writes, and which tab holds the conversation |
| `server/files.js` | The files it made: fetched once, kept in `data/files`, handed out as downloads |
| `server/notes.js` | Asks Claude for notes about you when a conversation ends |
| `server/chunker.js` | Splits Claude's text into sentences (English and Khmer) to speak early |
| `server/speakable.js`, `server/echo-guard.js` | Cleans text for speech; detects the assistant hearing itself |
| `server/wav.js` | Reads KiriTTS's streamed WAV as it arrives |
| `server/config.js`, `server/build.js` | Settings from `.env`; notices when the app's files changed while it was running |
| `skills/` | One small file per skill: where to work, when to use it, what to tell Claude Code |
| `public/app.js`, `public/index.html`, `public/styles.css` | The page: the conversation, Settings, job cards |
| `public/audio.js`, `public/mic-worklet.js` | Microphone capture and gapless playback |
| `public/webmcp.js` | The [WebMCP](#webmcp) tools |
| `test/`, `test-support/` | The tests, and a stand-in for Claude Code |
| `docs/flow.html` | A step-by-step picture of all this. Clone the repo and open it in a browser |

## Tech stack

| Part | What is used |
| --- | --- |
| Language and runtime | JavaScript (ES modules) on **Node.js** 20.12 or newer. No TypeScript, no bundler, no build step |
| Local server | Node's own `http` module, and [`ws`](https://github.com/websockets/ws) for the WebSocket. No web framework |
| Page | Plain HTML, CSS and JavaScript modules. No framework |
| Audio in the browser | Web Audio API: an `AudioWorklet` for the microphone (16 kHz PCM), scheduled buffers for gapless playback; the browser's own echo cancellation |
| Speech-to-text | **KiriTTS** realtime API over WebSocket (`/v1/realtime`), with its voice activity detection |
| Text-to-speech | **KiriTTS** speech API (`/v1/audio/speech`), streamed as WAV and played as it arrives |
| LLM | **Claude** through the official [`@anthropic-ai/sdk`](https://github.com/anthropics/anthropic-sdk-typescript): streaming Messages API, adaptive thinking, prompt caching, server-side compaction (the recap), refusal fallback |
| Claude's server tools | Web search, and code execution with the Files API (for the Word, Excel and other files it makes) |
| Spoken commands | **Claude tool use**: nine tools the local server carries out, such as `set_voice`, `set_model`, `start_new_conversation`, `stop_listening`, `start_job` |
| Browser agents | **WebMCP** (`document.modelContext`): three tools the page registers. See [WebMCP](#webmcp) |
| Skills | **Claude Code** started without a terminal (`claude -p`, JSON output), one job at a time |
| MCP | The **KiriTTS MCP server**, connected inside Claude Code, records a video's narration. Its sign-in is Claude Code's own (`claude mcp login`) |
| Storage | JSON and Markdown files in `data/`. No database |
| Tests | Node's built-in test runner (`node --test`), with stand-ins for KiriTTS, Claude and Claude Code |

The whole app has **two npm dependencies**: `@anthropic-ai/sdk` and `ws`.

## WebMCP

[WebMCP](https://developer.chrome.com/docs/ai/webmcp) is a browser API still in
the making. A page registers *tools* with the browser
(`document.modelContext.registerTool`), and an AI agent that works inside the
browser can call them, instead of clicking its way through the page.

This page registers three (`public/webmcp.js`):

| Tool | What it does |
| --- | --- |
| `get_assistant_settings` | Reads the voice and the Claude model in use, and lists the voices and models to choose from. It changes nothing |
| `set_assistant_voice` | Changes the voice, as **Settings → Voice** does |
| `set_assistant_model` | Switches the Claude model, as **Settings → Claude model** does |

So the same two settings can be changed in three ways:

| Who | How it reaches the app |
| --- | --- |
| You, in Settings | The page tells the local server |
| You, out loud: *“Hey Kiri, change your voice to Bora”* | **Claude tool use**: Claude calls `set_voice`, the local server carries it out and tells the page |
| An AI agent in your browser | **WebMCP**: the agent calls `set_assistant_voice` on the page, which tells the local server |

The spoken commands do not need WebMCP and do not use it: there the assistant
is Claude behind the local server, not an agent built into the browser.

**Switching it on.** WebMCP is experimental. In December 2026, Chrome has it as
an origin trial, and behind a flag for trying it on your own PC:

1. Open `chrome://flags/#enable-webmcp-testing` (in Edge:
   `edge://flags/#enable-webmcp-testing`), choose **Enabled**, and restart the
   browser.
2. Open the app. At the end of **Settings → Assistant** it now says *Browser
   agents (WebMCP): on*. Without the flag it says *off*, and the app works as
   before.
3. To call a tool by hand, open the browser's console on the page:

   ```js
   const tools = await document.modelContext.getTools();
   const setVoice = tools.find((tool) => tool.name === 'set_assistant_voice');
   await document.modelContext.executeTool(setVoice, { voice: 'Bora' });
   // "The voice is now Bora. The assistant speaks with it from now on."
   ```

   Chrome's DevTools also list a page's tools, under **Application → WebMCP**.

Good to know:

- **Only these three.** No tool sends the assistant a message, starts a job,
  reads the conversation or the notes, or comes near the API keys.
- **You see it.** When an agent changes the voice or the model, a notice on the
  page says so, and Settings shows the new choice.
- **A wrong name changes nothing.** The answer then lists the voices or models
  there are, so the agent can try again.
- **Tried with** Chrome 159 and Edge 159 on Windows, with the flag on: the
  browser lists the three tools and runs them. They were called through the
  browser's own `executeTool`, not yet by an AI agent.
- The API still changes from one Chrome version to the next. This code follows
  [Chrome's documentation](https://developer.chrome.com/docs/ai/webmcp) of
  December 2026.

## Install

You need:

- A PC. It is built and tested on Windows 11.
- **Node.js 20.12 or newer** (22 or newer recommended): https://nodejs.org
- **Git**, to get the code: https://git-scm.com
- **Chrome or Edge** (for the microphone's echo cancellation)
- A microphone and speakers. Headphones are best: with them it cannot hear
  itself.
- Two API keys. Both services are paid, see [Costs](#costs):
  - **KiriTTS**: https://kiritts.com/dashboard/api (listening and speaking)
  - **Anthropic**: https://platform.claude.com/settings/keys (Claude)
- Only for [skills](#skills-short-video): Claude Code, installed and signed in.

Then, in a terminal:

```bash
git clone https://github.com/The-Shadow-Legend/kiri-nita.git
cd kiri-nita
npm install
```

## Run

```bash
npm run app        # starts the local server and opens http://localhost:3000
```

1. Paste your two keys in **Settings → API keys**. The first time, Settings
   opens by itself. **Test keys** tells you whether they work.
2. Press **Start** and allow the microphone.
3. Say **“Hey Kiri”**, and talk.

To stop the app, press **Ctrl+C** in the terminal window. The page only works
while that window is open.

| Command | What it does |
| --- | --- |
| `npm run app` | Starts the server and opens the page in your browser |
| `npm start` | Starts the server only. Open `http://localhost:3000` yourself |
| `npm run dev` | Like `npm start`, and restarts when a file of the server changes |
| `npm test` | Runs the [tests](#tests) |

Prefer a file to pasting keys? Copy `.env.example` to `.env` and put the keys
there instead:

```
KIRITTS_API_KEY=...
ANTHROPIC_API_KEY=...
```

Keys pasted in the app are kept in that browser only (for the session, or on the
device if you tick *Remember keys*). Keys in the app override keys in `.env`.
The `.env` file and the `data` folder are in `.gitignore`, so they are not
committed.

**After an update of the app** (`git pull`, then `npm install`), close it
(Ctrl+C in its window), start it again, and reload the page (F5). A copy that
is still running keeps the old code, and a page that is still open keeps the
old page; the chat tells you when either one is still the old version. Your
saved conversation carries on with whatever is new (see [Memory](#memory)).

**Use it like an app**: in Edge, `⋯ → Apps → Install this site as an app`; in
Chrome, `⋮ → Cast, save, and share → Install page as app`. It then opens in its
own window from the Start menu. (The server must be running: `npm start`.)

## Using it

| Action | How |
| --- | --- |
| Wake it | Press **Start**, then say **“Hey Kiri”**, **“Kiri talk”** or **“Let's start”** |
| Talk | After the chime, just speak. Or say it in one go: *“Hey Kiri, what's the weather?”* |
| Interrupt the reply | Talk over it, or press **Esc** / **Stop reply** |
| Answer without a wake phrase | Settings → Responds → *Whenever I speak* |
| Push-to-talk | Settings → Talk mode → Push-to-talk, then hold **Space** |
| Type instead | The box under the conversation |
| Get a file | Ask for it: *“Put that story in a Word file.”* Then press **Download** under the reply |
| Change the voice | Ask for it: *“Change your voice to Bora.”* Or Settings → Voice |
| Switch the Claude model | Ask for it: *“Switch to Sonnet.”* Or Settings → Claude model |
| Start a new conversation | Ask for it: *“Start a new chat.”* Or the **+** button (top right) |
| Make it stop answering | Ask for it: *“Stop answering me.”* A wake phrase calls it back |
| See or delete what it remembers | Settings → Memory |

Settings worth knowing:

- **Language you speak**: *Khmer + English* (default) handles mixing both. Claude
  answers in whichever language you used.
- **Voice / Speed / Speaking style**: style (e.g. *warm and calm*) works at
  normal speed only; that's a KiriTTS rule.
- **Words to recognize**: names and jargon the speech recognizer should expect.
- **Custom instructions**: anything Claude should know about you or how to
  answer. There is room for a long text, such as a whole "master prompt" (up to
  20,000 characters). A layout it asks for, such as headings or tables, is used
  in the files Claude makes; what it says aloud stays plain speech.
- **Claude model**: Opus 5.5 (the default), Sonnet 5.5, Haiku 5.5 or Fable 5.2.
- **Thinking**: how hard Claude thinks before it answers, whichever model it is.
  *Deep* (the default) gives the best answers. *Balanced* is quicker and a little
  less thorough. *Quick* answers at once and is noticeably shallower. On a hard
  question, deep thinking means a longer wait before it starts to speak, and a
  higher price for that reply (see [Costs](#costs)).
- A new name, new instructions, another model or another thinking level apply
  from your next message, in the same conversation. A web search change applies
  from the next new conversation (**+**).

## Wake phrases

With *Responds → After a wake phrase* (the default), the microphone is on but the
assistant answers nothing until something you say **begins** with a wake phrase.

- Say the phrase alone, and a chime tells you it is listening. Or put your
  request right after it, and it answers at once.
- After each reply it keeps listening for **30 seconds**, so follow-up questions
  need no phrase. Then the orb goes grey and it waits for a phrase again.
- Matching is forgiving, because speech recognition rarely writes a short phrase
  the same way twice: capitals and punctuation don't count, *“Hi Kiri”* and
  *“Okay Kiri”* work for *“Hey Kiri”*, longer phrases may be a letter or two off,
  and *Kiri* is also recognized in Khmer script (គិរី).
- Change the phrases in **Settings → Listening → Wake phrases**: up to 10,
  separated by commas, at least 3 letters each. Khmer phrases work too. Pick
  phrases you don't say by accident.
- Typed messages and push-to-talk never need a wake phrase.
- With *Responds → Whenever I speak* it needs no phrase either. The phrases
  then do one thing: they call it back after you told it to stop answering (see
  [A new chat, or quiet, by asking](#a-new-chat-or-quiet-by-asking)).

**What happens to what it hears while waiting.** Recognizing the phrase is done
by KiriTTS, so the microphone audio streams to KiriTTS the whole time listening
is on. Speech that doesn't start with a wake phrase is shown for a few seconds
under the orb (*Heard “…”*), and then dropped: it is not sent to Claude and not
saved. KiriTTS still bills it as listening time. Press **Stop listening** when
you want the microphone off.

## Changing the voice or the model by asking

You can change two settings out loud, in any conversation:

| You say | What happens |
| --- | --- |
| *“Hey Kiri, change your voice to Bora.”* | The rest of that reply, and everything after it, is spoken in Bora's voice |
| *“Switch to Sonnet.”* | Claude Sonnet 5.5 writes the rest of that reply, and carries the conversation on as it is |
| *“Which voices do you have?”* *“Which model are you using?”* | It looks them up and tells you |

The reply shows a small line with what changed (*Voice: Bora*, *Model: Claude
Sonnet 5.5*). The new choice also shows in **Settings**, where both can be picked
by hand, and it is still there after a reload.

**Voices** are the ones in your KiriTTS account: the built-in voices and any you
cloned. **Settings → Voice** lists them. Asked for a name that doesn't exist, it
changes nothing and tells you which voices there are.

**Models** to choose from:

| Say | Model | What it is like |
| --- | --- | --- |
| “Opus” | Claude Opus 5.5 | The usual choice (the default) |
| “Sonnet” | Claude Sonnet 5.5 | Faster and cheaper |
| “Haiku” | Claude Haiku 5.5 | The fastest and cheapest, for simple talk |
| “Fable” | Claude Fable 5.2 | The most capable; slower, and costs the most |

Good to know:

- **A switch counts only once the new model answers.** If your Anthropic key
  can't use that model, or the model is overloaded, the conversation carries on
  with the model it had, and you are told why.
- **The first reply after a switch is slower and costs more** in a long
  conversation, because the new model reads all of it afresh. See [Costs](#costs).
- **It works in a conversation saved by an older version too.** When the app
  opens a saved conversation, it gives it the abilities the app has now (see
  [Memory](#memory)). If it still says that it can't, the app or the page is
  still an older version: see [Troubleshooting](#troubleshooting).
- It changes these two settings only, and only when you ask.

## A new chat, or quiet, by asking

Two more things you can ask for out loud. It goes by what you mean, so other
words work too, and so does Khmer.

| You say | What happens |
| --- | --- |
| *“Start a new chat.”* *“New session.”* *“Let's start over.”* | It says so in one sentence. When it has finished speaking, the conversation is cleared and a new one begins |
| *“Stop answering me.”* *“Stop listening.”* *“Be quiet for now.”* | It says so in one sentence, and then takes nothing it hears until you say a wake phrase |

**A new chat** is what the **+** button does: the screen is cleared, and Claude
starts the next conversation with none of the old one. With memory on, the notes
about you are kept, and what mattered in the old conversation is added to them
(see [Memory](#memory)). To delete those as well, use **Settings → Memory →
Forget everything**. If you cut the sentence short, with **Esc** or by talking
on, the new conversation begins all the same.

**Quiet** works in every way of listening, also with *Responds → Whenever I
speak*:

- The orb goes grey, a soft chime plays, and the label reads *Quiet until you
  say “Hey Kiri”*. What it hears is shown under the orb for a few seconds
  (*Heard “…”*) and dropped, as when it waits for a wake phrase.
- It ends when something you say begins with a wake phrase. With *Whenever I
  speak* it then listens all the time again.
- While it is quiet, talking does not interrupt what it is saying either. Only a
  wake phrase does.
- What you type is still answered, and news of a job is still read out.
- Pressing **Stop listening** and then **Start**, or changing *Responds* or
  *Talk mode* in Settings, also ends it. So does reloading the page.
- The microphone stays on, because that is how it hears the phrase: the audio
  still goes to KiriTTS and is billed as listening time. Press **Stop
  listening** when you want the microphone off.
- In push-to-talk there is nothing to stop: it hears you only while you hold
  the key.

## Memory

On by default (**Settings → Memory → Remember our conversation**).

- **The conversation continues.** It is saved after every turn, so closing the
  browser or restarting the server loses nothing: open the app and carry on.
- **A recap when it gets very long.** Claude can hold 1,000,000 tokens. When the
  conversation reaches the recap size (900,000 tokens by default), Claude writes
  a recap of the older part and carries on from that. The screen marks the spot;
  the recap is not read out. Smaller sizes are cheaper, see [Costs](#costs).
- **Notes about you.** When you start a new conversation (**+**), Claude first
  writes short notes from the old one: your name, preferences, plans, things you
  asked it to remember. Every new conversation starts with those notes. Read or
  correct them in **Settings → Memory → Notes about you**.
- **An update reaches the saved conversation.** What Claude is told and what it
  can do are set when a conversation begins. So when the app was updated, or a
  skill was added or changed, the app carries the saved conversation over the
  next time it opens it: everything that was said stays, and Claude gets the
  instructions and abilities of now. Nothing has to be started anew. The
  conversation as it was stored before is kept once, as a spare copy, until the
  next **+**.
- **Forget everything** deletes the saved conversation, the notes and the
  [files](#files) it made.
- **One window at a time.** The window you used last holds the conversation. An
  older one says so and stops listening; using it again brings the conversation back.

Where it lives: the app's `data` folder, on this computer only.

| File | What it is |
| --- | --- |
| `data/conversation.json` | The conversation in progress, exactly as it is sent to Claude, plus the text shown on screen |
| `data/conversation.before-update.json` | Only after an update: the conversation as the older version stored it. Deleted with the next **+** |
| `data/notes.md` | The notes about you. Plain text; you can edit it while the app is closed |
| `data/files/`, `data/files.json` | The [files](#files) it made for you, and the list of them |

They are not encrypted, so anyone who can open your files can read them. API
keys are never written there. A saved conversation can only be continued with
the same Anthropic key that made it; with another key, a new conversation starts
and the old one is kept as notes. The model may change: each of the four models
in Settings can carry on a conversation that another one began.

*Why not LangChain?* The recap is a feature of Claude's own API (server-side
compaction), and saving is a JSON file, so no extra library is needed. A
framework in between would also get in the way of things this app relies on:
the cached conversation, Claude's preserved thinking, the refusal fallback, and
speaking sentence by sentence as the reply streams.

## Files

Ask for a file, by voice or by typing: *“Put that story in a Word file”*, *“Make
an Excel sheet of these expenses”*. It says a short *“One moment”*, and the file
appears under the reply as a card with a **Download** button.

- **What it can make**: Word, Excel and PowerPoint files, PDFs, text and CSV
  files, simple charts and images. Claude writes the file by running a short
  program in a sandbox on Anthropic's side (it has no internet access, and
  nothing extra runs on your computer). The app then fetches the file.
- **Where they are kept**: in `data/files`, under their own names, so you can
  also open that folder directly. A second file with the same name becomes
  *name (2)*; nothing is overwritten.
- **They stay with the conversation.** The card is still under the reply after
  a reload or a restart. After **+** the old conversation leaves the screen, but
  its files stay in `data/files`.
- **If a file didn't arrive** (for example, the connection dropped), a line in
  the chat says why. Reload the page: each time the conversation is opened, the
  app fetches the files it doesn't have yet.
- **Forget everything** deletes these files too, and the copies Anthropic keeps
  in your account. Files you already downloaded stay where you saved them. If a
  file is open in another program and can't be deleted, the app tells you which.
- **Khmer** is reliable in Word, Excel, PowerPoint and text files. In a PDF or
  an image, Khmer letters can come out broken; ask for a Word file instead.
- All four models in Settings can make files. An older model set in
  `ASSISTANT_MODEL`, such as `claude-haiku-4-5`, can't.

A file is only ever offered as a download: the app does not open it or run it.
Open it like any other file from the internet.

## Skills (short video)

A skill is something the assistant can have **made on this computer** when you
ask for it. One is written down in the `skills` folder:

| You say | Skill | Where the work is done |
| --- | --- | --- |
| *“Make a short video about why ice floats”* | Short science video | `..\market\stickvideo` |

The skill that comes with this repository is an example from the author's own
PC: its folder, `..\market\stickvideo`, is **not part of the repository**. On
your PC the skill is left out until its file points at a folder of yours whose
`CLAUDE.md` says how the work is done (see
[Writing a skill down](#writing-a-skill-down)).

What happens:

1. You ask. If something is missing (the question the video should answer), it
   asks you for that first.
2. It starts a **job**: Claude Code works in that skill's folder, in the
   background, and follows the `CLAUDE.md` that is already there. How a video is
   made stays in that folder; nothing of it is copied into this app.
3. The job shows as a card above the conversation, with what it is doing now.
4. When it has finished, or needs your approval, the assistant **says so
   aloud**, and the card shows the result. Press a file on the card to open it
   on this computer, or **Open folder**.
5. If it stops to ask you something, answer out loud: *“Hey Kiri, approved,
   continue”*, or say what to change. You can also type the answer in the card;
   **Approve** sends a plain yes. (The short video is made without questions on
   the way; a skill you write yourself can ask for your approval.)

Good to know:

- **A skill you add or change needs no new conversation.** A new conversation
  has it at once; the saved one has it from the next time the page is loaded
  (press F5).
- **One job at a time.** These jobs render video, and two at once would run the
  computer out of memory. A second one has to wait until the first has finished
  or is stopped.
- **It takes a while**: many minutes for a short video. You can go on talking
  meanwhile, or close the page. The job belongs to the
  app, not to the page: it stops only when the app itself is closed, and can be
  continued after the next start.
- **To stop one**, say *“stop that job”*, or press **Stop** on the card twice.
  A job that stopped or failed can be continued: *“continue that job”*, or
  **Continue** on the card.
- **What it uses.** A job runs on your **Claude Code sign-in** and its usage
  limits, not on this app's Anthropic key. The narration is recorded through
  the KiriTTS connection inside Claude Code and spends **KiriTTS credits**. If
  the usage limit runs out part-way, the job fails with that message; continue
  it once the limit has reset.
- **Nobody sits at Claude Code while a job runs**, so it runs in Claude Code's
  `auto` mode: it works without asking, and a safety check reviews each step.
  Something that check refuses is skipped, not asked about. See
  `ASSISTANT_JOB_PERMISSIONS` under [Tuning](#tuning-optional-in-env). The
  KiriTTS tools need no such check: the `uses: kiritts` line of the skill
  allows them.
- **What has to be on this computer**: Claude Code, signed in (`claude` starts
  in a terminal); the folder above with the programs it needs (Python and
  ffmpeg); and **KiriTTS signed in inside Claude Code**. For that last one
  there is a **Sign in** button, in two places:
  - **Settings → Skills** shows whether KiriTTS is signed in inside Claude
    Code, and its **Sign in** button is there at any time, before you ask for
    anything. Press it and approve on the KiriTTS page that opens in your
    browser; the row then says **Signed in**. It only signs in, and starts no
    job.
  - A job checks the sign-in when it starts. If it is missing, the job ends at
    once and its card gets the same button; after you approve, that job starts
    again by itself.

  It is Claude Code's own sign-in (`claude mcp login kiritts`), which the app
  starts for you; Claude Code keeps it and renews it, so one approval should
  last. Your KiriTTS API key cannot stand in for it: KiriTTS takes no API keys
  on this connection.

### Writing a skill down

A skill is one small file in the `skills` folder, for example
`skills/short-video.md`:

```
---
name: short-video
title: Short science video
folder: ../market/stickvideo
when: The user asks you to create a short video, a science video or an explainer video about an everyday question.
ask: The question the video should answer, for example "Why does ice float?".
uses: kiritts
---
Make the full video package for the question below, exactly as this folder's CLAUDE.md
describes ...
```

| Line | What it is |
| --- | --- |
| `name` | A short name: lower-case letters, digits and hyphens |
| `title` | What the card and the assistant call it |
| `folder` | Where Claude Code works: a path from this app's folder, or a full path. The steps are in that folder's `CLAUDE.md` |
| `when` | When the assistant should use it |
| `ask` | What the assistant has to know before it starts |
| `uses` | Optional: the services connected to Claude Code that the job works with, by the name `/mcp` shows there, for example `kiritts`. The job may use their tools without anyone approving each call. If one of them is not signed in, the job ends at once and its card offers the sign-in |
| `model` | Optional: the Claude Code model for this skill, for example `sonnet` |

The text under the second `---` is what Claude Code is told, in your own words.
To add a skill, copy that file under a new name and change it, then reload the page
(or press **+**). The app does not need a restart. A skill whose folder is not on this computer is
left out.

## Costs

Every turn uses your own API credits:

- **KiriTTS**: speech is billed per character spoken; live listening per second of
  speech transcribed. Silence while the mic is on is not billed.
- **Claude**: billed per token. Web searches are billed per search on top of
  that; turn search off in Settings if you don't need it.
- **Files**: the program Claude writes, and its result, are tokens like the rest
  of the conversation. Running it costs nothing extra while web search is on.
  With web search off, Anthropic bills the running time: in December 2026 the
  first 1,550 hours a month are free, then $0.05 an hour, counted as at least 5
  minutes per run. Fetching the file is free.

**Thinking is part of the reply.** What Claude thinks before it answers is
billed like the words of the answer. With *Thinking → Deep* (the default) a
greeting takes almost none. A hard question takes more, often more than the
answer itself, and it takes longer before the reply starts. *Balanced* and
*Quick* spend less and start sooner.

**A long remembered conversation costs more per reply**, because every reply
re-reads all of it. Claude caches it for an hour after each reply, which makes
re-reading cheap while you keep talking, and expensive after a long silence. With
Claude Opus 5.5 at the prices on [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing)
in December 2026 ($0.20 per million tokens read from the cache, $8 per million
written to it):

| Conversation size | Each reply while you keep talking | First reply after more than an hour of silence |
| --- | --- | --- |
| 50,000 tokens | about $0.01 | about $0.40 |
| 200,000 tokens | about $0.04 | about $1.60 |
| 500,000 tokens | about $0.10 | about $4.00 |
| 900,000 tokens | about $0.18 | about $7.20 |

(The reply itself and your new words come on top, and are small.) Replies also
start more slowly as the conversation grows. A spoken exchange adds a few hundred
tokens; a web search adds far more, because its results stay in the conversation.
**Settings → Memory** shows how big the conversation is now.

**Switching models in a long conversation costs once.** The cache belongs to one
model, so the first reply after a switch re-reads the whole conversation at the
new model's full price, like the right-hand column above. (That column is at
Opus prices; Sonnet and Haiku cost less, Fable costs more.) After that, replies
are cheap again. Switching back and forth is the expensive way to use it.
Changing **Thinking** in Settings has the same one-time cost.

To spend less:

- Choose a smaller recap size in **Settings → Memory** (200,000 tokens costs
  under a quarter of what 900,000 does once it is full).
- Press **+** now and then. The notes carry what matters into the new conversation.
- If you use it less than once an hour, set `ASSISTANT_CACHE_TTL=5m`: a re-read
  after a silence then costs $5 per million tokens instead of $8.
- Use a cheaper model: **Settings → Claude model**, or ask (*“switch to
  Sonnet”*). In a long conversation, do it early or after pressing **+**.
- Choose *Balanced* or *Quick* in **Settings → Thinking** for everyday talk.

Starting a new conversation makes one extra, small request to write the notes.

**A job from a skill is not billed here.** It uses your Claude Code plan and
your KiriTTS credits (see [Skills](#skills-short-video)). Telling you that
it is ready costs one spoken sentence. Starting it, and answering it by voice,
are ordinary replies.

## Tuning (optional, in `.env`)

| Setting | Default | What it does |
| --- | --- | --- |
| `ASSISTANT_MODEL` | `claude-opus-5-5` | The Claude model, until you choose another in Settings or by asking |
| `ASSISTANT_EFFORT` | `high` | How hard Claude thinks before it answers, in a new browser: `low`, `medium`, `high`, `xhigh`, `max`. Higher is smarter, slower and costs more (change it in Settings → Thinking) |
| `ASSISTANT_MAX_TOKENS` | `32000` | The most one reply may take, its thinking included |
| `ASSISTANT_NAME` | `Kiri` | The assistant's name in a new browser (change it in Settings) |
| `ASSISTANT_WAKE_WINDOW_MS` | `30000` | How long it keeps listening after a reply before it needs a wake phrase again |
| `ASSISTANT_RECAP_AT` | `900000` | Recap size, in tokens, in a new browser (50,000 to 950,000; change it in Settings) |
| `ASSISTANT_CACHE_TTL` | `1h` | How long Claude caches the conversation between replies: `1h` or `5m` |
| `ASSISTANT_DATA_DIR` | `data` | Folder for the saved conversation, the notes and the files it made |
| `KIRITTS_VAD_SILENCE_MS` | `700` | Pause (ms) that ends your turn. Raise it if it cuts you off |
| `KIRITTS_STT_MODEL` | `stt-realtime` | `stt-realtime-fast` for fast or overlapping speech (costs more) |
| `ASSISTANT_PORT` | `3000` | Port for the web app |
| `ASSISTANT_SKILLS_DIR` | `skills` | Folder with the skill files |
| `ASSISTANT_CLAUDE_CODE` | `claude` | The Claude Code program that does the jobs: its name, or the full path of `claude.exe` |
| `ASSISTANT_JOB_PERMISSIONS` | `auto` | What Claude Code may do without asking during a job: `auto` (a safety check reviews each step), `acceptEdits`, `dontAsk`, or `bypassPermissions` (no checks at all) |
| `ASSISTANT_JOB_MODEL` | *(empty)* | The model jobs run on, for example `sonnet`. Empty: the one Claude Code uses by itself |

See `.env.example` for the full list.

**Refusal fallback is on.** Claude's safety classifiers can decline a request.
The app asks the API to retry such a request on Anthropic's recommended fallback
model automatically (`fallbacks: "default"` in `server/claude.js`). Claude Haiku
5.5 has no such fallback, so none is asked for while it is the model. If you
don't want the fallback at all, set `fallbacks` to `false` in `modelCaps` in that
file. If a request is still declined, the assistant says a short apology and the
exchange is dropped from the conversation.

## Troubleshooting

**It hears me but doesn't answer.** It is waiting for a wake phrase: the label
under the orb says *Say “Hey Kiri” to start*. Say the phrase first, or choose
*Settings → Responds → Whenever I speak*. If the label says *Quiet until you say
“Hey Kiri”*, you (or something it took for you) told it to stop answering: say
the phrase, or press **Stop listening** and then **Start**.

**It says it can't start a new chat or stop listening.** The app or the page is
still an older version: close the app, start it again, and reload the page.

**It doesn't catch the wake phrase.** The line under the orb shows what it heard.
If it keeps writing your phrase another way, add that spelling as a phrase, or
pick a phrase it recognizes more reliably.

**It hears itself and talks to itself.** Use headphones, turn the speaker volume
down, or switch off *Settings → Let me interrupt by talking over it* (then it
mutes the mic while it speaks). The app already ignores most of its own echo.

**It forgot our conversation.** Check that *Settings → Memory → Remember our
conversation* is on. A conversation is tied to the Anthropic key it started
with; after changing the key, a new one starts (your notes are kept).

**"The app was updated…" in the chat.** The files of the app are newer than
what is running. *…while it was running*: close the app (Ctrl+C in its window)
and start it again, then reload the page. *Reload this page*: press F5.

**It says it can't change its voice or its model.** The app or the page is
still an older version. Close the app (Ctrl+C in its window), start it again,
and reload the page; the saved conversation then gets the ability by itself. If
it still says so, press **+** for a new conversation. Meanwhile, change them in
**Settings**.

**The answers are short or shallow.** Set **Settings → Thinking** to *Deep*.
Look at **Settings → Custom instructions**: a long text pasted into an earlier
version was cut off at 2,000 characters (the box says so), so paste it again.
And ask for what you want: *“give me the full plan”*, *“explain it step by
step”*. For something long or detailed, ask for it as a file.

**It takes long before it starts to answer.** Deep thinking takes time on a hard
question. **Settings → Thinking → Balanced** or **Quick** answers sooner, and so
do Sonnet and Haiku.

**It misunderstands what I said.** The line under the orb, and your message in
the chat, show what speech recognition wrote. Names and special words can be
added in **Settings → Words to recognize**. In a noisy room, use push-to-talk,
or type.

**It can't find the voice I asked for.** The name has to be a voice in your
KiriTTS account; **Settings → Voice** lists them all, and so does asking *“which
voices do you have?”*. Speech recognition may also have written the name another
way: say it again, type it, or pick the voice in Settings. If it says that it
could not check your voices, KiriTTS did not answer at that moment: ask again.

**It says it can't make a video.** Reload the page, so that the
conversation gets the skills as they are written down now. If it still can't,
check that the `folder` in the skill's file (in `skills`) is on this computer.

**"Claude Code was not found on this computer."** Jobs are done by Claude Code.
Install it and sign in, so that `claude` starts in a terminal. If it is
installed somewhere unusual, set `ASSISTANT_CLAUDE_CODE` in `.env` to the full
path of `claude.exe`, and restart the app.

**"The kiritts connection is not signed in inside Claude Code."** A job needs
KiriTTS for the narration, and checks for it when it starts. Press **Sign in to
kiritts** on the job's card. The KiriTTS page opens in your browser; approve
there, and the job starts again by itself. The card waits five minutes for you,
and **Cancel sign-in** closes it sooner. This is Claude Code's own sign-in,
which it keeps and renews, so once should be enough; if it runs out, the next
job's card offers it again. The app never sees the sign-in, and your KiriTTS
API key cannot be used in its place.

**The card with the Sign in button is gone**, because you pressed **Dismiss**,
or you want to sign in before you ask for anything. Open **Settings**. Under
**Skills** there is a row for KiriTTS that says whether it is signed in inside
Claude Code, with a **Sign in** button that is always there. It only signs in
and starts no job, so ask for the video again afterwards. **Check again** asks
Claude Code once more, for when you signed in some other way. (The Skills
section shows only when a skill in the `skills` folder has a `uses` line.)

**What that row can say.** *Signed in*: nothing to do. *Not signed in*: press
**Sign in**. *Could not be reached*: Claude Code could not connect to the
service just now; press **Check again** a little later. *Switched off in Claude
Code* or *Not set up in Claude Code*: that is decided in Claude Code itself, in
the skill's folder (type `/mcp` there to see it), and the name after `uses:`
in the skill's file has to be the name the service has there. *Could not
check*: Claude Code gave no answer; see "Claude Code was not found" above.

**The sign-in page did not open, or "The sign-in did not go through."** Do it
by hand once: open a terminal in that skill's folder and run
`claude mcp login kiritts`. What stops it shows there. (The row in Settings
names the folder, while a sign-in is open and when one did not work.) Then
press **Check again** in Settings, or **Sign in** on the card, or ask for the
video again. (That command only works in a terminal, so the button gives it
one that is not shown. That part is made for Windows; on macOS and Linux, use
the command if the button does not open the page.)

**A job failed.** The card says why. For a usage limit, wait until it has reset
and press **Continue** on the card, or say *“continue that job”*: it carries on
where it stopped. For anything else, look at what Claude Code did: each job
is a Claude Code conversation, and its id is the job's `sessionId` in
`data/jobs.json`. In that skill's folder, `claude --resume <id>` opens it.

**A job is done, but I heard nothing.** It is read out in a page that you have
used since opening it (pressed Start, or typed). Otherwise the card shows it,
and the assistant tells you with its next reply. A job whose file you already
opened from the card, or whose card you dismissed, is not read out afterwards.

**"Couldn't switch to …"** The line says why: usually your Anthropic key can't
use that model, or the model was overloaded. The conversation carries on with
the model it had. Choose another model, or try again later. *Settings → Test
keys* checks the model that is chosen there.

**It says a file is ready, but there is no Download button.** Reload the page:
the app fetches missing files whenever it opens the conversation. If a line in
the chat says *Couldn't get a file…*, it gives the reason. *Anthropic no longer
has that file* means the copy on Anthropic's side is gone, so ask for the file
again. If it keeps happening, check that web search is on or that you are on a
current model (see [Files](#files)).

**"KiriTTS allows only a few live listening connections."** Each open tab with
listening on uses one realtime connection, and plans allow only a few at once.
Close other tabs or apps using KiriTTS realtime.

**"KiriTTS refused the listening connection."** The key is wrong, or your plan
doesn't include API access. Use *Settings → Test keys*.

**"Monthly credit limit is used up."** Top up at https://kiritts.com/dashboard/billing.

**Microphone blocked.** Click the icon at the left of the address bar, allow the
microphone, then press Start again. The page must be opened as
`http://localhost:3000` (browsers only allow microphones on localhost or https).

**API calls fail with `SELF_SIGNED_CERT_IN_CHAIN`.** Antivirus HTTPS scanning (for
example Kaspersky) re-signs encrypted traffic. The app already trusts the Windows
certificate store, which fixes this in most cases. If it still happens, exclude
`node.exe` from the antivirus' encrypted-connection scanning.

**Port 3000 is in use.** Set `ASSISTANT_PORT=3001` in `.env`.

**Settings says *Browser agents (WebMCP): off*.** That is the usual case:
browsers have WebMCP switched off, and nothing else in the app depends on it.
To switch it on, see [WebMCP](#webmcp).

## Security

- The server listens on `127.0.0.1` only, so other devices can't reach it.
- It refuses requests from other websites (Origin and Host checks), so a web page
  you visit can't use your keys through it.
- Keys never go to the browser from the server and are never logged.
- The saved conversation and notes stay in the `data` folder on this computer.
  They go nowhere except to Claude, as part of the conversation itself. The
  folder is listed in `.gitignore`.
- Files Claude makes are written by Claude, so the app trusts nothing about
  them: names are cleaned before they touch the disk, a file can only land in
  `data/files`, and the server hands it out as a download only, never as a page
  of the app. Only this app's own page can ask for one.
- Anthropic keeps its own copy of each file in your account until it is
  deleted. **Forget everything** deletes the ones this app made.
- **A job is Claude Code at work on this computer**, with your sign-in: it runs
  programs and changes files in the skill's folder, as it does when you use it
  there yourself. Only the assistant starts one, when it takes what you said as
  a request for it, and only with a skill from the `skills` folder; no web
  address of this app starts a job. The request is passed to Claude Code as
  text, never through a command line. This app's API keys are not handed to it.
- The assistant also reads web pages when it searches, and text on a page can
  try to give it instructions. It is told to start a job only when you ask, and
  Claude Code's `auto` mode reviews what a job then does. If you want no such
  path at all, turn web search off in Settings, or remove the files in `skills`.
- **Settings → Skills only asks and signs in.** To show whether a service is
  signed in, the app asks Claude Code (`claude mcp get`, which changes
  nothing). **Sign in** starts Claude Code's own sign-in: you approve in your
  browser, Claude Code keeps the sign-in, and this app never sees it.
- The page can open a job's files only through the app, which opens only files
  inside that job's folder, and only ordinary documents, pictures, audio and
  video. Anything else is shown in its folder instead of being opened.
- **WebMCP offers three tools and no more**: reading the voice and the model,
  and changing either one. A browser takes them only if WebMCP is switched on
  in it. No tool sends a message, starts a job, or reads the conversation, the
  notes or the keys, and a name an agent gives is checked against the voices
  and models there are (see [WebMCP](#webmcp)).

## Tests

```bash
npm test
```

About 200 tests, all offline. They run the real server against stand-ins for
KiriTTS, Claude and Claude Code, so they need no keys and spend no credits.

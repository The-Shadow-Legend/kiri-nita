// Background jobs: Claude Code doing a skill's work in that skill's folder.
//
// The voice assistant cannot run programs on this computer; Claude Code can.
// So a job is one Claude Code session, started without a terminal
// (`claude -p`) in the skill's folder, where the folder's own CLAUDE.md says
// how the work is done. Progress is read from the lines it prints. Its last
// line carries a small structured answer: done, needs the user's answer, or
// failed, with a sentence to say aloud and the files to show.
//
// A job that stops for the user's answer (an approval, say) is continued by
// starting Claude Code again on the same session, with that answer.
//
// One job works at a time: these jobs render video, and two at once run a
// laptop out of memory. Jobs belong to the app: closing the app stops the one
// that is working, and it can be continued afterwards.
//
// Claude Code works here with its own sign-in and its own permission rules
// (see config.jobs). The app's API keys are not passed on to it.
//
// A service that a skill works with (KiriTTS, say) is signed in to inside
// Claude Code as well, not in this app. A job that finds it is not signed in
// ends at once, and the app can then run Claude Code's own sign-in for it
// (`claude mcp login`): the service's page opens in the user's browser, they
// approve there, and the job starts again.
//
// The same sign-in can be asked for in Settings at any time, with no job
// waiting for it. Settings also shows how each such service stands, as Claude
// Code itself says (`claude mcp get`, which changes nothing).

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serviceKey, serviceList } from './skills.js';

const MAX_JOBS = 30; // how many are remembered
const MAX_FILES = 12;
const STEP_CHARS = 140;
const SAY_CHARS = 600;
const DETAILS_CHARS = 2000;
const REQUEST_CHARS = 2000;
const NOTIFY_MS = 1000; // progress is passed on at most this often
const STOP_WAIT_MS = 6000; // how long a stopped job gets to end
const EXIT_GRACE_MS = 2000; // how long the last of a job's output may take after it has ended
const SIGN_IN_MS = 5 * 60_000; // how long a sign-in waits for the user to approve in their browser
const CHECK_MS = 30_000; // how long Claude Code gets to say how a service stands
const CHECK_KEEP_MS = 20_000; // how long what it said is taken as still true
const EPOCH_GAP_MS = 11_644_473_600_000; // from 1601, where Windows counts from, to 1970
const CLOSED = 'The app was closed while this job was working.';
// How a program ends when it was interrupted with Ctrl+C, as Unix shells and
// Windows report it. Ctrl+C in the app's terminal reaches Claude Code as well.
const INTERRUPTED = new Set([130, 3221225786]);

/** What Claude Code is asked to end every run with. */
export const RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'needs_reply', 'failed'] },
    say: { type: 'string' },
    details: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'say'],
  additionalProperties: false,
});

const STATUS = { done: 'done', needs_reply: 'waiting', failed: 'failed' };

// Kinds of file that are safe to hand to the program that opens them. Anything
// else (a script, a program) is only shown in its folder.
const OPENABLE = new Set([
  'mp4', 'mov', 'webm', 'mkv', 'mp3', 'wav', 'm4a', 'png', 'jpg', 'jpeg', 'webp', 'gif',
  'pdf', 'md', 'txt', 'srt', 'vtt', 'csv', 'json', 'html', 'htm',
]);

// Not passed on to Claude Code: the app's own keys, and what a Claude Code
// session that started this app (if one did) set for itself.
const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];
const NOT_PASSED_ON = new Set([
  'KIRITTS_API_KEY',
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
]);

/** Something the user (or Claude) can be told as it is. */
export class JobError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

function isFolder(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function canOpen(name) {
  return OPENABLE.has(path.extname(String(name)).slice(1).toLowerCase());
}

function cleanLanguage(language) {
  const text = oneLine(language);
  return /^[\p{L}][\p{L} ()-]{1,39}$/u.test(text) ? text : 'English';
}

// ─────────────────────────── what Claude Code is told ───────────────────────────

function rules(language) {
  return [
    'How to work:',
    "- Follow this folder's own instructions (its CLAUDE.md files). If their text is not already in your context, read CLAUDE.md in this folder first.",
    '- Where those instructions say to stop for the user\'s approval, or you cannot go on without an answer that only the user can give, stop there and finish with the status "needs_reply". Their answer arrives as your next message. Do not stop to ask for anything else: where a choice is yours to make, make it, and mention it at the end.',
    '- Do the work in this session, with its own tools. Where the instructions say to call a tool directly (to record speech, for example), call it yourself. Do not start another `claude` program for any of it.',
    '- Work in the foreground, and leave nothing running when you finish.',
    '',
    'Your final answer has these parts:',
    '- status: "done" when everything asked for is finished. "needs_reply" when you stopped for the user\'s approval or answer. "failed" when you could not do it.',
    `- say: what the voice assistant reads aloud to the user, in ${language}. One to three short, plain sentences that begin by naming what this is about, because the user may have been doing something else meanwhile. No file paths, no markdown, no lists, no symbols. With "needs_reply", say what you need from them. With "failed", say what went wrong.`,
    '- details: a few plain lines for the screen: what was made, the numbers worth knowing (lengths, credits used), and what the user should check. No markdown.',
    '- files: the files the user should look at, the most important first, each as a path from this folder. With "needs_reply", the ones to review. At most 12.',
  ].join('\n');
}

export function firstPrompt(skill, job) {
  return [
    'A voice assistant started this Claude Code session for its user, to do the job below. Nobody is at this terminal: a question you ask while working gets no answer, and anything that would need a permission prompt is refused.',
    '',
    `The skill: ${skill.title}`,
    skill.brief,
    '',
    'The request, as the user said it to the voice assistant:',
    '"""',
    job.request,
    '"""',
    '',
    rules(job.language),
  ].join('\n');
}

export function answerPrompt(message) {
  return [
    "The user's answer, as they said it to the voice assistant:",
    '"""',
    message,
    '"""',
    '',
    'Carry on from where you stopped, under the same rules as before, and finish with the same final answer (status, say, details, files).',
  ].join('\n');
}

/** A few words on what Claude Code is doing, from one piece of what it printed. */
function stepOf(block) {
  if (block?.type === 'text') {
    const line = String(block.text ?? '').split('\n').map((text) => text.trim()).find(Boolean) ?? '';
    return clip(line.replace(/[*_`#>]+/g, '').trim(), STEP_CHARS);
  }
  if (block?.type !== 'tool_use') return '';
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const name = String(block.name ?? '');
  const base = (file) => path.basename(String(file ?? '')) || 'a file';
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return clip(`Running: ${oneLine(input.command)}`, STEP_CHARS);
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return clip(`Writing ${base(input.file_path ?? input.notebook_path)}`, STEP_CHARS);
    case 'Read':
      return clip(`Reading ${base(input.file_path)}`, STEP_CHARS);
    case 'Glob':
    case 'Grep':
      return 'Looking through the files';
    case 'WebSearch':
      return clip(`Searching the web: ${oneLine(input.query)}`, STEP_CHARS);
    case 'WebFetch':
      return 'Reading a web page';
    case 'Task':
    case 'Agent':
      return clip(`Working with a helper: ${oneLine(input.description)}`, STEP_CHARS);
    case 'StructuredOutput':
      return 'Finishing';
    default:
      break;
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return clip(`Using ${mcp[1]}: ${mcp[2].replace(/_/g, ' ')}`, STEP_CHARS);
  return name ? clip(`Using ${name}`, STEP_CHARS) : '';
}

const NOT_READY = { 'needs-auth': 'is not signed in', failed: 'could not be reached', disabled: 'is switched off' };

/** What a job says when a service it works with is not signed in. The app reads it aloud too. */
const notSignedIn = (service) =>
  `The ${service} connection is not signed in inside Claude Code, so the job did not start. Press Sign in on the job's card on the screen, and approve in the browser page that opens. The job then starts again by itself.`;

// What such a job said before the app could run the sign-in itself. One that
// was saved saying this gets the Sign in button too (see JobManager.load).
const NOT_SIGNED_IN_BEFORE =
  /^The (.{1,60}?) connection is not signed in inside Claude Code, so the job did not start\. Open Claude Code in this skill's folder, type \/mcp and sign in, then ask again\.$/;

/** The sign-in by hand, for when the button could not do it: what stops it shows in the terminal. */
const signInByHand = (service) =>
  `open a terminal in this skill's folder and run: claude mcp login ${/\s/.test(service) ? `"${service}"` : service}`;

// What a job says when a sign-in has just ended and it is still not signed in:
// the sign-in was closed unapproved ('late'), Claude Code ended it with an
// error ('failed'), or Claude Code said it went through ('done').
const AFTER_SIGN_IN = {
  late: (service) =>
    `The sign-in to ${service} was not approved in time, so it was closed. Press Sign in to try again. If no page opened in your browser, ${signInByHand(service)}`,
  failed: (service) =>
    `The sign-in to ${service} did not go through. Press Sign in to try again. If it keeps failing, ${signInByHand(service)}`,
  done: (service) =>
    `The sign-in seemed to go through, but the ${service} connection is still not signed in inside Claude Code. Press Sign in to try once more, or ${signInByHand(service)}`,
};

const APPROVE = (service) =>
  `The ${service} sign-in page opens in your browser. Approve there, and this job starts again by itself.`;
const CARRY_ON = 'The connection is signed in now. Carry on from where you stopped.';

/**
 * What stands in a job's way, if a service it uses is not ready in Claude
 * Code. `servers` is what Claude Code lists when it starts. null when all is
 * well (also for one that is still connecting), or when nothing can be told.
 * @returns {{ text: string, signIn: string } | null} what to tell the user, and
 *   the service to sign in to, as Claude Code names it ('' when a sign-in is not what it needs)
 */
export function serviceTrouble(uses, servers) {
  if (!Array.isArray(servers)) return null;
  for (const name of uses) {
    const key = serviceKey(name).toLowerCase();
    const server = servers.find((item) => typeof item?.name === 'string' && serviceKey(item.name).toLowerCase() === key);
    const what = server ? NOT_READY[server.status] : 'is not set up';
    if (!what) continue;
    if (server?.status === 'needs-auth') return { text: notSignedIn(name), signIn: serviceList([server.name])[0] ?? name };
    return {
      text: `The ${name} connection ${what} inside Claude Code, so the job did not start. Open Claude Code in this skill's folder, type /mcp and look at it, then ask again.`,
      signIn: '',
    };
  }
  return null;
}

/**
 * How a connected service stands, from what `claude mcp get <name>` printed
 * (a line such as "Status: ! Needs authentication"): 'ready' (signed in and
 * reachable), 'needs-auth', 'failed', 'disabled', 'missing' (not set up where
 * it was asked), or 'unknown' when nothing can be told.
 */
export function serviceStatus(stdout, stderr = '') {
  const line = /^[ \t]*Status:[ \t]*(.+?)[ \t]*$/im.exec(String(stdout ?? ''))?.[1] ?? '';
  if (/needs? auth/i.test(line)) return 'needs-auth';
  if (/fail|error|unreachable|timed? ?out|not connected|disconnected/i.test(line)) return 'failed';
  if (/disabled/i.test(line)) return 'disabled';
  if (/connected/i.test(line)) return 'ready';
  if (!line && /no mcp server named/i.test(String(stderr ?? ''))) return 'missing';
  return 'unknown';
}

/** The sign-in by hand, for one that was asked for in Settings: there is no card, so the folder is named. */
const signInByHandIn = (service, dir) =>
  `open a terminal in the folder ${dir} and run: claude mcp login ${/\s/.test(service) ? `"${service}"` : service}`;

/** What the row in Settings says while a sign-in is open: what to do, also when no page opens. */
const SIGNING_IN_NOW = (service, dir) =>
  `The ${service} sign-in page opens in your browser: approve there. If no page opens, press Cancel sign-in, then ${signInByHandIn(service, dir)}`;

// What Settings says when a sign-in that was asked for there has ended. Whether
// it went through is what Claude Code says about the service afterwards.
const SIGNED_IN_NOW = (service) => `Signed in to ${service}.`;
const SIGNED_IN_HERE = (service, done, left) =>
  `Signed in to ${service} for ${done}. ${left} still needs it: press Sign in again.`;
const NOT_SIGNED_IN_YET = {
  late: (service, dir) =>
    `The sign-in to ${service} was not approved in time, so it was closed. Press Sign in to try again. If no page opened in your browser, ${signInByHandIn(service, dir)}`,
  failed: (service, dir) =>
    `The sign-in to ${service} did not go through. Press Sign in to try again. If it keeps failing, ${signInByHandIn(service, dir)}`,
  done: (service, dir) =>
    `The sign-in ended, but Claude Code still does not list ${service} as signed in. Press Sign in to try once more, or ${signInByHandIn(service, dir)}`,
};

function failureLine(result, stderr, code, spawnError) {
  if (spawnError) {
    return spawnError.code === 'ENOENT'
      ? 'Claude Code could not be started on this computer.'
      : `Claude Code could not be started: ${spawnError.message}`;
  }
  const said = typeof result?.result === 'string' ? oneLine(result.result) : '';
  if (said) return clip(said, 300);
  if (result?.is_error && typeof result.subtype === 'string') return `Claude Code stopped: ${result.subtype.replace(/_/g, ' ')}.`;
  const last = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
  if (last) return clip(last, 300);
  return code ? `Claude Code stopped with exit code ${code}.` : 'Claude Code stopped without an answer.';
}

// ─────────────────────────── finding Claude Code ───────────────────────────

function findOnPath(name, env) {
  if (/[\\/]/.test(name)) return existsSync(name) ? path.resolve(name) : '';
  const endings = path.extname(name) ? [''] : ['.exe', '.cmd', '.bat'];
  const folders = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const folder of folders) {
    for (const ending of endings) {
      const file = path.join(folder, name + ending);
      if (existsSync(file)) return file;
    }
  }
  return '';
}

/**
 * The program to start for `command`, and what goes in front of its own
 * arguments. On Windows the `claude` that npm installs is a small .cmd file,
 * which Node can only start through a shell; the program it names is started
 * directly instead, so that what Claude Code is told needs no shell quoting.
 * A .js file is run with Node (the tests use that).
 * @returns {{ file: string, prefix: string[] }}
 */
export function resolveCommand(command, { platform = process.platform, env = process.env } = {}) {
  const text = String(command || 'claude').trim();
  if (/\.(mjs|cjs|js)$/i.test(text)) return { file: process.execPath, prefix: [path.resolve(text)] };
  if (platform !== 'win32') return { file: text, prefix: [] };

  const found = findOnPath(text, env);
  if (!found) {
    throw new JobError(
      `Claude Code was not found on this computer (looked for "${text}"). Install it, or set ASSISTANT_CLAUDE_CODE in .env to the full path of its program.`,
    );
  }
  if (!/\.(cmd|bat)$/i.test(found)) return { file: found, prefix: [] };

  const shim = readFileSync(found, 'utf8');
  const folder = path.dirname(found);
  const program = /"%(?:~)?dp0%?\\?([^"]+?\.exe)"/i.exec(shim);
  if (program && existsSync(path.join(folder, program[1]))) return { file: path.join(folder, program[1]), prefix: [] };
  const script = /"%(?:~)?dp0%?\\?([^"]+?\.(?:mjs|cjs|js))"/i.exec(shim);
  if (script && existsSync(path.join(folder, script[1]))) return { file: process.execPath, prefix: [path.join(folder, script[1])] };
  throw new JobError(
    `Could not tell which program "${found}" starts. Set ASSISTANT_CLAUDE_CODE in .env to the full path of claude.exe.`,
  );
}

// ─────────────────────── a terminal that nobody sees ───────────────────────

/** One argument, written so that a Windows program reads it back unchanged from its command line. */
function windowsArg(arg) {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

// Starts the program that S2S_RUN_FILE names in a console of its own that has
// no window, waits for it, and ends with its exit code.
const IN_OWN_CONSOLE = [
  "$ErrorActionPreference = 'Stop'",
  '$p = Start-Process -FilePath $env:S2S_RUN_FILE -ArgumentList $env:S2S_RUN_ARGS -WorkingDirectory $env:S2S_RUN_DIR -WindowStyle Hidden -PassThru',
  '$null = $p.Handle', // without this, its exit code cannot be read afterwards
  '$p.WaitForExit()',
  'exit $p.ExitCode',
].join('; ');

/**
 * Starts a program that only works in a terminal, without showing one. Claude
 * Code's sign-in is such a program: started the way a job is, with no
 * terminal, it gives up at once. On Windows it gets a console of its own that
 * has no window; what it prints there is not read. Elsewhere it is started as
 * it is. The process this returns ends with the program's exit code.
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string> }} where
 */
export function startUnseen(file, args, { cwd, env }) {
  if (process.platform !== 'win32') return spawn(file, args, { cwd, env, stdio: 'ignore', detached: true });
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', IN_OWN_CONSOLE], {
    cwd,
    env: { ...env, S2S_RUN_FILE: file, S2S_RUN_ARGS: args.map(windowsArg).join(' '), S2S_RUN_DIR: cwd },
    stdio: 'ignore',
    windowsHide: true,
  });
}

// ─────────────────────────── stopping a job ───────────────────────────

const PROCESS_LIST =
  "Get-CimInstance Win32_Process | ForEach-Object { $t = 0; if ($_.CreationDate) { $t = [math]::Floor($_.CreationDate.ToFileTimeUtc() / 10000) }; '{0},{1},{2}' -f $_.ProcessId, $_.ParentProcessId, $t }";

/** Every process on this (Windows) computer: its id, its parent's id, and when it began. */
function listProcesses() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PROCESS_LIST],
      { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        const rows = [];
        for (const line of String(stdout ?? '').split(/\r?\n/)) {
          const [pid, parent, born] = line.trim().split(',').map(Number);
          if (Number.isInteger(pid) && Number.isInteger(parent)) rows.push({ pid, parent, born: born || 0 });
        }
        resolve(rows);
      },
    );
  });
}

/**
 * Adds to `found` (id -> when it began) every process in `rows` that was
 * started by one in it. Windows gives a process's id to a new one once it has
 * ended, so a "parent" that began after its child is somebody else.
 */
function addDescendants(rows, found) {
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (found.has(row.pid) || !found.has(row.parent)) continue;
      const parentBorn = found.get(row.parent);
      if (row.born && parentBorn && row.born < parentBorn) continue;
      found.set(row.pid, row.born);
      grew = true;
    }
  }
  return found;
}

/**
 * Ends a program and everything it started. Only those: each one is found by
 * following who started whom from `pid`, and ended by its own id.
 */
export async function killTree(pid, { startedAt = 0 } = {}) {
  if (!Number.isInteger(pid)) return;
  const end = (target) => {
    try {
      process.kill(target);
    } catch {
      // already gone
    }
  };
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM'); // it was started as the head of its own group
    } catch {
      end(pid);
    }
    return;
  }

  const first = await listProcesses();
  const floor = startedAt ? startedAt + EPOCH_GAP_MS - 2000 : 0;
  const tree = addDescendants(first, new Map([[pid, first.find((row) => row.pid === pid)?.born || floor]]));
  // The program at the top first, so that it starts nothing new. It is ended
  // even if the list could not be made; the others only if they are on it.
  end(pid);
  for (const target of tree.keys()) if (target !== pid && first.some((row) => row.pid === target)) end(target);

  // Whatever was started in the moment before they ended.
  await sleep(300);
  const second = await listProcesses();
  const seed = new Map(tree);
  // An id that now belongs to another program is not followed.
  for (const row of second) if (seed.has(row.pid) && seed.get(row.pid) !== row.born) seed.delete(row.pid);
  const later = addDescendants(second, new Map(seed));
  for (const row of second) {
    if (!later.has(row.pid)) continue;
    const known = tree.get(row.pid);
    if (known === undefined || known === row.born) end(row.pid); // new, or the same one still there
  }
}

/** Opens a file with the program for it, or shows it (or a folder) in the file manager. */
export function openPath(target, { reveal = false } = {}) {
  const quiet = { detached: true, stdio: 'ignore' };
  let child;
  if (process.platform === 'win32') {
    child = reveal
      ? spawn('explorer.exe', [`/select,"${target}"`], { ...quiet, windowsVerbatimArguments: true })
      : spawn('explorer.exe', [target], quiet);
  } else if (process.platform === 'darwin') {
    child = spawn('open', reveal ? ['-R', target] : [target], quiet);
  } else {
    child = spawn('xdg-open', [reveal ? path.dirname(target) : target], quiet);
  }
  child.on('error', () => {});
  child.unref();
}

// ─────────────────────────────── the jobs ───────────────────────────────

/**
 * Events: `job` (a job as the screen shows it) whenever one changes, and
 * `news` (the same) when one finishes, fails, or stops for the user's answer.
 */
export class JobManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir where jobs.json is kept
   * @param {string} [opts.command] the Claude Code program
   * @param {string} [opts.permissionMode] what Claude Code may do without asking
   * @param {string} [opts.model] the model for jobs; '' = Claude Code's own choice
   * @param {boolean} [opts.useApiKey] pass the app's Anthropic key on to Claude Code
   * @param {(target: string, how: { reveal: boolean }) => void} [opts.open]
   * @param {number} [opts.signInMs] how long a sign-in waits for the user's approval
   */
  constructor({
    dataDir,
    command = 'claude',
    permissionMode = 'auto',
    model = '',
    useApiKey = false,
    open = openPath,
    log = console,
    now = Date.now,
    signInMs = SIGN_IN_MS,
  }) {
    super();
    this.setMaxListeners(0); // every open tab listens
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'jobs.json');
    this.command = command;
    this.permissionMode = permissionMode;
    this.model = model;
    this.useApiKey = useApiKey;
    this.opener = open;
    this.log = log;
    this.now = now;
    this.jobs = []; // oldest first
    this.running = null; // the run in progress: { job, child, stopped, result, ... }
    this.signInMs = signInMs;
    this.signing = null; // the sign-in that is open: { job (null if it was asked for in Settings), service, key, child, gaveUp, ... }
    this.checked = new Map(); // folder + service -> { status, asked, at }: what Claude Code last said about a service there
    this.checking = new Map(); // folder + service -> { promise, asked }: Claude Code is being asked
    this.settling = new Set(); // services whose sign-in from Settings has just ended: Claude Code is asked whether it went through
    this.signInNotes = new Map(); // service -> { text, ok }: how the last sign-in from Settings ended
    this.writing = Promise.resolve();
  }

  /** Reads the jobs of earlier runs of the app. One that was working then is not working now. */
  async load() {
    try {
      const stored = JSON.parse(await readFile(this.file, 'utf8'));
      this.jobs = (Array.isArray(stored?.jobs) ? stored.jobs : []).filter(
        (job) => job && typeof job.id === 'string' && typeof job.dir === 'string' && typeof job.status === 'string',
      );
    } catch (err) {
      if (err.code !== 'ENOENT') this.log.warn(`could not read the saved jobs: ${err.message}`);
      return;
    }
    let changed = false;
    for (const job of this.jobs) {
      if (job.status === 'working') {
        Object.assign(job, { status: 'stopped', step: '', error: CLOSED, endedAt: job.updatedAt ?? this.now() });
        changed = true;
      }
      // One that failed for a sign-in before the app could run it: the button is for it too.
      const before = job.status === 'failed' && !job.signIn ? NOT_SIGNED_IN_BEFORE.exec(job.error ?? '') : null;
      const service = before && serviceList(job.uses).find((name) => serviceKey(name).toLowerCase() === serviceKey(before[1]).toLowerCase());
      if (service) {
        Object.assign(job, { signIn: service, error: notSignedIn(service) });
        changed = true;
      }
    }
    if (changed) await this.#save();
  }

  #save() {
    const working = this.running?.job;
    while (this.jobs.length > MAX_JOBS) {
      const oldest = this.jobs.findIndex((job) => job !== working);
      if (oldest < 0) break;
      this.jobs.splice(oldest, 1);
    }
    const body = JSON.stringify({ version: 1, jobs: this.jobs }, null, 1);
    this.writing = this.writing
      .then(async () => {
        await mkdir(this.dataDir, { recursive: true });
        const draft = `${this.file}.tmp`;
        await writeFile(draft, body);
        await rename(draft, this.file).catch(() => writeFile(this.file, body));
      })
      .catch((err) => this.log.warn(`could not save the jobs: ${err.message}`));
    return this.writing;
  }

  /** A job as the screen and the assistant see it. */
  #view(job) {
    const signingIn = this.signing?.job === job;
    return {
      id: job.id,
      skill: job.skill,
      title: job.title,
      request: job.request,
      status: job.status,
      step: signingIn ? APPROVE(this.signing.service) : job.step || '',
      say: job.say || '',
      details: job.details || '',
      error: job.error || '',
      files: (job.files ?? []).map((file, index) => ({ index, name: file.name, path: file.rel, size: file.size })),
      startedAt: job.startedAt ?? job.createdAt,
      endedAt: job.endedAt || 0,
      canAnswer: job.status !== 'working' && !signingIn && Boolean(job.sessionId),
      // The service a sign-in would put right, if that is what stopped this job; and whether one is open now.
      signIn: job.status === 'failed' && !signingIn ? (serviceList([job.signIn])[0] ?? '') : '',
      signingIn,
      hidden: Boolean(job.hidden),
    };
  }

  /** True while a job is working, or a sign-in is open. */
  get busy() {
    return Boolean(this.running || this.signing);
  }

  /** The jobs on show, newest first. */
  list() {
    return this.jobs.filter((job) => !job.hidden).map((job) => this.#view(job)).reverse();
  }

  #find(id) {
    const wanted = String(id ?? '').trim().toLowerCase();
    const job = this.jobs.find((candidate) => candidate.id === wanted);
    if (job) return job;
    const known = this.jobs.filter((candidate) => !candidate.hidden).map((candidate) => candidate.id);
    throw new JobError(
      `There is no job "${clip(wanted, 40)}". ${known.length ? `The jobs are: ${known.join(', ')}.` : 'No job has been started yet.'}`,
    );
  }

  #mustBeFree() {
    const signing = this.signing;
    if (signing) {
      throw new JobError(
        signing.job
          ? `A sign-in is open for the job ${signing.job.id}, ${signing.job.title}: it waits for the user to approve in their browser. No job can start until that is done, or cancelled on the job's card.`
          : `A sign-in to ${signing.service} is open: it waits for the user to approve in their browser. No job can start until that is done, or cancelled in Settings.`,
      );
    }
    const busy = this.running?.job;
    if (!busy) return;
    throw new JobError(
      `Another job is still working: ${busy.id}, ${busy.title} ("${clip(busy.request, 80)}"). Only one job works at a time, so this has to wait until that one has finished or is stopped.`,
    );
  }

  /**
   * Starts a job with a skill (see skills.js).
   * @param {{ name: string, title: string, folder: string, brief: string, model: string, uses?: string[], ready: boolean }} skill
   * @param {{ request: string, language?: string }} what
   */
  start(skill, { request, language = '' }) {
    const text = clip(String(request ?? '').trim(), REQUEST_CHARS);
    if (!text) throw new JobError('Say what to make.');
    if (!skill?.ready) throw new JobError(`The folder of the skill "${skill?.title ?? ''}" is not on this computer: ${skill?.folder ?? ''}`);
    this.#mustBeFree();
    const command = resolveCommand(this.command);
    const last = this.jobs.reduce((max, job) => Math.max(max, Number(/^j(\d+)$/.exec(job.id)?.[1] ?? 0)), 0);
    const job = {
      id: `j${last + 1}`,
      skill: skill.name,
      title: skill.title,
      request: text,
      language: cleanLanguage(language),
      dir: skill.folder,
      model: skill.model || '',
      uses: serviceList(skill.uses),
      status: 'working',
      sessionId: '',
      createdAt: this.now(),
    };
    this.jobs.push(job);
    this.#run(job, command, firstPrompt(skill, job));
    return this.#view(job);
  }

  /** Gives a job the user's answer, or continues one that stopped or failed part-way. */
  answer(id, message) {
    const job = this.#find(id);
    const text = clip(String(message ?? '').trim(), REQUEST_CHARS);
    if (!text) throw new JobError('Say what to tell the job.');
    if (job.status === 'working') throw new JobError('That job is still working, so it cannot take an answer yet.');
    if (!job.sessionId) {
      throw new JobError(
        job.status === 'failed' && job.signIn
          ? 'That job is waiting for a sign-in: the user presses Sign in on its card on the screen, and it then starts again by itself.'
          : 'That job never got going, so it cannot be continued. Start it again.',
      );
    }
    if (!isFolder(job.dir)) throw new JobError(`Its folder is no longer on this computer: ${job.dir}`);
    this.#mustBeFree();
    const command = resolveCommand(this.command);
    job.hidden = false;
    this.#run(job, command, answerPrompt(text));
    return this.#view(job);
  }

  /**
   * Signs Claude Code in to the service that a failed job was missing, and
   * then starts that job again. The sign-in is Claude Code's own (`claude mcp
   * login`): it opens the service's page in the user's browser, and waits for
   * them to approve there. What is wrong with the request is thrown at once;
   * how it goes shows on the job.
   *
   * Whether the sign-in went through is not read from how it ended. The job
   * is started again whenever it has ended, and Claude Code's own first line
   * says whether the service is signed in now: a job that is not held up any
   * more simply works, whatever the sign-in reported.
   * @param {string} id the job
   * @param {(name: string) => object | null | undefined} [skillFor] finds a skill by its name: a
   *   job that an older version of the app saved is started again from its skill
   */
  signIn(id, skillFor) {
    const job = this.#find(id);
    const open = this.signing?.job;
    if (open === job) throw new JobError('The sign-in is already open: approve it in the browser page.');
    if (open) throw new JobError(`Another sign-in is still open, for the job ${open.id}. Finish or cancel that one first.`);
    const service = job.status === 'failed' ? (serviceList([job.signIn])[0] ?? '') : '';
    if (!service) throw new JobError('That job is not waiting for a sign-in.');
    this.#mustBeFree();
    if (!isFolder(job.dir)) throw new JobError(`Its folder is no longer on this computer: ${job.dir}`);
    // What the job is told once it can start: what it was told when the sign-in stopped it.
    let prompt = typeof job.retry === 'string' ? job.retry : '';
    if (!prompt && job.sessionId) prompt = answerPrompt(CARRY_ON);
    if (!prompt) {
      const skill = skillFor?.(job.skill);
      if (!skill) throw new JobError('The skill this job was started with is no longer written down, so it cannot be started again.');
      prompt = firstPrompt(skill, job);
    }
    const command = resolveCommand(this.command);

    const before = job.error;
    const signing = { job, service, key: serviceKey(service).toLowerCase(), dir: job.dir, child: null, startedAt: this.now(), gaveUp: '', ended: false, timer: null };
    signing.done = new Promise((resolve) => {
      signing.resolve = resolve;
    });
    signing.end = (code, spawnError) => {
      if (signing.ended) return;
      signing.ended = true;
      clearTimeout(signing.timer);
      if (this.signing === signing) this.signing = null;
      this.#forget(signing.key); // Settings asks Claude Code again how the service stands
      this.#changed();
      if (spawnError) this.log.warn(`could not start the sign-in to ${service}: ${spawnError.message}`);
      if (signing.gaveUp === 'cancelled') {
        job.error = before; // the user closed it: the card is as it was
        job.updatedAt = this.now();
        this.#save();
        this.#tell('job', job);
      } else {
        this.#run(job, command, prompt, { signIn: signing.gaveUp === 'late' ? 'late' : code === 0 ? 'done' : 'failed' });
      }
      signing.resolve();
    };
    this.signing = signing;
    if (this.#seen(job)) this.#save(); // the user is dealing with it on the screen

    try {
      signing.child = startUnseen(command.file, [...command.prefix, 'mcp', 'login', service], { cwd: job.dir, env: this.#childEnv() });
    } catch (err) {
      signing.end(null, err);
      return this.#view(job);
    }
    signing.child.on('error', (err) => signing.end(null, err));
    signing.child.on('exit', (code) => signing.end(code, null));
    signing.timer = setTimeout(() => {
      signing.gaveUp ||= 'late';
      this.#endSignIn(signing).catch(() => {});
    }, this.signInMs);
    signing.timer.unref();
    this.#tell('job', job);
    this.#changed();
    return this.#view(job);
  }

  /** Closes the sign-in that is open for a job. The promise it returns resolves once it has ended. */
  cancelSignIn(id) {
    const job = this.#find(id);
    const signing = this.signing;
    if (!signing || signing.job !== job) throw new JobError('No sign-in is open for that job.');
    signing.gaveUp ||= 'cancelled';
    return this.#endSignIn(signing).then(() => this.#view(job));
  }

  async #endSignIn(signing) {
    await killTree(signing.child?.pid, { startedAt: signing.startedAt });
    await Promise.race([signing.done, sleep(STOP_WAIT_MS)]);
    if (signing.ended) return;
    signing.child?.kill();
    signing.end(null, null);
  }

  // ─────────────── the services the skills work with (Settings) ───────────────

  /** Each service that a skill works with, once, with the folders where a skill uses it. */
  #servicesOf(skills) {
    const found = new Map();
    for (const skill of Array.isArray(skills) ? skills : []) {
      if (!skill?.ready) continue; // its folder is not on this computer: nothing can be asked or signed in there
      for (const name of serviceList(skill.uses)) {
        const key = serviceKey(name).toLowerCase();
        const service = found.get(key) ?? { key, name, places: [] };
        const place = service.places.find((other) => other.dir === skill.folder);
        if (place) place.titles.push(skill.title);
        else service.places.push({ dir: skill.folder, titles: [skill.title] });
        found.set(key, service);
      }
    }
    return [...found.values()];
  }

  /** What Claude Code said about a service in a folder, if it said so a moment ago, and not before `since`. */
  #known(dir, key, since = 0) {
    const entry = this.checked.get(`${dir}\n${key}`);
    return entry && entry.asked >= since && Date.now() - entry.at < CHECK_KEEP_MS ? entry.status : '';
  }

  /** What Claude Code said about a service is out of date: it is asked again when someone wants to know. */
  #forget(key) {
    for (const id of [...this.checked.keys()]) if (id.endsWith(`\n${key}`)) this.checked.delete(id);
  }

  /** Something about the services has changed: whoever shows them asks again. */
  #changed() {
    try {
      this.emit('services');
    } catch (err) {
      this.log.warn(`a listener for "services" failed: ${err?.message ?? err}`);
    }
  }

  /**
   * Asks Claude Code how a service stands in a folder, with its own
   * `claude mcp get`: that only looks, and changes nothing. An answer from
   * before `since` is not good enough, and it is asked again.
   * @returns {Promise<string>} see serviceStatus
   */
  #ask(dir, name, since = 0) {
    const key = serviceKey(name).toLowerCase();
    const id = `${dir}\n${key}`;
    const known = this.#known(dir, key, since);
    if (known) return Promise.resolve(known);
    const open = this.checking.get(id);
    if (open) return open.asked >= since ? open.promise : open.promise.then(() => this.#ask(dir, name, since));
    const asked = Date.now();
    const promise = new Promise((resolve) => {
      let command;
      try {
        command = resolveCommand(this.command);
      } catch {
        resolve('unknown'); // Claude Code is not on this computer
        return;
      }
      execFile(
        command.file,
        [...command.prefix, 'mcp', 'get', name],
        { cwd: dir, env: this.#childEnv(), windowsHide: true, timeout: CHECK_MS, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => resolve(serviceStatus(stdout, stderr)),
      );
    }).then((status) => {
      this.checking.delete(id);
      this.checked.set(id, { status, asked, at: Date.now() });
      return status;
    });
    this.checking.set(id, { promise, asked });
    return promise;
  }

  /** A service as Settings shows it. Used in several folders, it is as ready as the one where it is least so. */
  #serviceView(service, since = 0) {
    const stands = service.places.map((place) => this.#known(place.dir, service.key, since));
    let status = ['needs-auth', 'failed', 'disabled', 'missing', 'unknown'].find((kind) => stands.includes(kind)) ?? 'ready';
    const signing = this.signing?.key === service.key ? this.signing : null;
    if (signing) status = 'signing-in';
    else if (this.settling.has(service.key) || stands.includes('')) status = 'checking';
    // While a sign-in is open: what to do. Afterwards: how the last sign-in from
    // Settings ended, for as long as that still fits what Claude Code says.
    const note = this.signInNotes.get(service.key);
    const fits = note && !signing && status !== 'checking' && note.ok === (status === 'ready');
    return {
      name: service.name,
      usedBy: service.places.flatMap((place) => place.titles),
      status,
      note: signing ? SIGNING_IN_NOW(service.name, signing.dir) : fits ? note.text : '',
      ok: Boolean(fits && note.ok),
    };
  }

  /**
   * The services the skills work with, as far as is known without asking
   * Claude Code: 'checking' where it has to be asked first (see checkServices).
   * @param {object[]} skills as skills.js reads them
   * @param {{ since?: number }} [how] what Claude Code said before `since` does not count
   */
  knownServices(skills, { since = 0 } = {}) {
    return this.#servicesOf(skills).map((service) => this.#serviceView(service, since));
  }

  /** The same, once Claude Code has been asked wherever that was needed. */
  async checkServices(skills, { since = 0 } = {}) {
    const services = this.#servicesOf(skills);
    const waiting = (service) => this.signing?.key === service.key || this.settling.has(service.key);
    await Promise.all(
      services.flatMap((service) => (waiting(service) ? [] : service.places.map((place) => this.#ask(place.dir, service.name, since)))),
    );
    return services.map((service) => this.#serviceView(service, since));
  }

  /**
   * Signs Claude Code in to a service that the skills work with, when the
   * user asks for it in Settings: no job waits for it. It is the same sign-in
   * as a job's (see signIn), run in the folder of a skill that uses the
   * service. When it has ended, Claude Code is asked how the service stands
   * now, and that is what Settings shows. What is wrong with the request is
   * thrown at once.
   * @param {string} name the service, as a skill names it
   * @param {object[]} skills as skills.js reads them
   */
  signInService(name, skills) {
    const wanted = serviceKey(String(name ?? '')).toLowerCase();
    const service = this.#servicesOf(skills).find((item) => item.key === wanted);
    if (!service) throw new JobError('No skill on this computer works with a service of that name.');
    const open = this.signing;
    if (open?.key === service.key) throw new JobError('The sign-in is already open: approve it in the browser page.');
    if (open) throw new JobError(`Another sign-in is still open, to ${open.service}. Finish or cancel that one first.`);
    if (this.settling.has(service.key)) throw new JobError('The last sign-in is still being checked. Try again in a moment.');
    const busy = this.running?.job;
    if (busy && serviceList(busy.uses).some((used) => serviceKey(used).toLowerCase() === service.key)) {
      throw new JobError(
        `The job ${busy.id}, ${busy.title}, is working with ${service.name} right now. Sign in again when it has finished, or stop it first.`,
      );
    }
    // In the folder where it is needed most: one where Claude Code said it is not signed in.
    const stand = (place) => this.checked.get(`${place.dir}\n${service.key}`)?.status ?? '';
    const place =
      service.places.find((item) => stand(item) === 'needs-auth') ??
      service.places.find((item) => stand(item) !== 'ready') ??
      service.places[0];
    if (!isFolder(place.dir)) throw new JobError(`The folder of that skill is no longer on this computer: ${place.dir}`);
    const command = resolveCommand(this.command);

    const signing = { job: null, service: service.name, key: service.key, dir: place.dir, child: null, startedAt: this.now(), gaveUp: '', ended: false, timer: null };
    signing.done = new Promise((resolve) => {
      signing.resolve = resolve;
    });
    signing.end = (code, spawnError) => {
      if (signing.ended) return;
      signing.ended = true;
      clearTimeout(signing.timer);
      if (this.signing === signing) this.signing = null;
      if (spawnError) this.log.warn(`could not start the sign-in to ${service.name}: ${spawnError.message}`);
      const how = signing.gaveUp || (!spawnError && code === 0 ? 'done' : 'failed');
      this.#settle(service, place, how)
        .catch((err) => this.log.warn(`could not check the sign-in to ${service.name}: ${err?.message ?? err}`))
        .finally(() => signing.resolve());
    };
    this.signing = signing;
    this.signInNotes.delete(service.key);

    try {
      signing.child = startUnseen(command.file, [...command.prefix, 'mcp', 'login', service.name], { cwd: place.dir, env: this.#childEnv() });
    } catch (err) {
      signing.end(null, err);
      return;
    }
    signing.child.on('error', (err) => signing.end(null, err));
    signing.child.on('exit', (code) => signing.end(code, null));
    signing.timer = setTimeout(() => {
      signing.gaveUp ||= 'late';
      this.#endSignIn(signing).catch(() => {});
    }, this.signInMs);
    signing.timer.unref();
    this.#changed();
  }

  /**
   * A sign-in from Settings has ended. Whether it went through is not read
   * from how it ended: Claude Code is asked how the service stands now, in
   * every folder where a skill uses it.
   * @param {'cancelled' | 'late' | 'failed' | 'done'} how it ended
   */
  async #settle(service, place, how) {
    this.#forget(service.key);
    if (how === 'cancelled') {
      this.#changed(); // the user closed it themselves: there is nothing to say
      return;
    }
    this.settling.add(service.key);
    this.#changed();
    try {
      const since = Date.now();
      const stands = await Promise.all(service.places.map((item) => this.#ask(item.dir, service.name, since)));
      const left = service.places.filter((item, index) => stands[index] === 'needs-auth');
      let note;
      if (stands[service.places.indexOf(place)] !== 'ready') note = { ok: false, text: NOT_SIGNED_IN_YET[how](service.name, place.dir) };
      else if (left.length) {
        const titles = (places) => places.flatMap((item) => item.titles).join(', ');
        note = { ok: false, text: SIGNED_IN_HERE(service.name, titles([place]), titles(left)) };
      } else note = { ok: true, text: SIGNED_IN_NOW(service.name) };
      this.signInNotes.set(service.key, note);
    } finally {
      this.settling.delete(service.key);
      this.#changed();
    }
  }

  /** Closes the sign-in to a service that is open, wherever it was asked for. The promise resolves once it has ended. */
  cancelServiceSignIn(name) {
    const wanted = serviceKey(String(name ?? '')).toLowerCase();
    const signing = this.signing;
    if (!signing || signing.key !== wanted) throw new JobError('No sign-in to that service is open.');
    signing.gaveUp ||= 'cancelled';
    return this.#endSignIn(signing);
  }

  /**
   * Stops the job that is working. What is wrong with the request is thrown at
   * once; the promise it returns resolves once the job has ended.
   */
  stop(id, reason = '') {
    const job = this.#find(id);
    const run = this.running;
    if (!run || run.job !== job) throw new JobError('That job is not working right now.');
    run.stopped = true;
    run.reason = reason;
    return this.#end(run).then(() => this.#view(job));
  }

  async #end(run) {
    await killTree(run.child?.pid, { startedAt: run.job.startedAt });
    await Promise.race([run.done, sleep(STOP_WAIT_MS)]);
    if (run.finished) return;
    run.child?.kill();
    this.#finish(run, null, null);
  }

  /** Takes a job that is not working off the screen. It stays known. */
  dismiss(id) {
    const job = this.#find(id);
    if (job.status === 'working') throw new JobError('That job is still working. Stop it first.');
    if (this.signing?.job === job) throw new JobError('A sign-in is open for that job. Cancel it first.');
    job.hidden = true;
    this.#seen(job);
    this.#save();
    this.#tell('job', job);
  }

  /**
   * The user has dealt with a job on the screen (opened what it made, or put
   * it away), so its news is no longer read out to them.
   */
  #seen(job) {
    if (!job.news || job.news.told || job.news.spoken !== false) return false;
    job.news.spoken = 'seen';
    return true;
  }

  /** The place of one of a job's files on this computer, if it is still there, inside the job's folder. */
  #place(job, rel) {
    try {
      const root = realpathSync(job.dir);
      const file = realpathSync(path.resolve(job.dir, rel));
      const within = path.relative(root, file);
      if (!within || within.startsWith('..') || path.isAbsolute(within)) return '';
      return statSync(file).isFile() ? file : '';
    } catch {
      return '';
    }
  }

  #files(job, list) {
    const files = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (files.length >= MAX_FILES) break;
      if (typeof item !== 'string' || !item.trim()) continue;
      const file = this.#place(job, item.trim());
      if (!file) continue; // not there, or not inside the job's folder
      const rel = path.relative(realpathSync(job.dir), file).split(path.sep).join('/');
      if (files.some((other) => other.rel === rel)) continue;
      files.push({ rel, name: path.basename(file), size: statSync(file).size });
    }
    return files;
  }

  /** Opens one of a job's files on this computer, or (without `index`) the folder they are in. */
  open(id, index) {
    const job = this.#find(id);
    if (Number.isInteger(index)) {
      const entry = job.files?.[index];
      const file = entry ? this.#place(job, entry.rel) : '';
      if (!file) throw new JobError('That file is no longer there.');
      this.opener(file, { reveal: !canOpen(entry.name) });
    } else {
      const first = (job.files ?? []).map((entry) => this.#place(job, entry.rel)).find(Boolean);
      if (!first && !isFolder(job.dir)) throw new JobError(`Its folder is no longer on this computer: ${job.dir}`);
      this.opener(first ? path.dirname(first) : job.dir, { reveal: false });
    }
    if (this.#seen(job)) this.#save();
  }

  /**
   * News that Claude has not been told yet: the jobs it is about, and what the
   * user knows of each: it was read out to them (true), that was cut short
   * ('part'), they dealt with the job on the screen ('seen'), or nothing yet
   * (false). Each is handed out once.
   */
  takeNews() {
    const fresh = this.jobs.filter((job) => job.news && !job.news.told);
    if (!fresh.length) return [];
    const news = fresh.map((job) => ({ job: this.#view(job), spoken: job.news.spoken }));
    for (const job of fresh) job.news.told = true;
    this.#save();
    return news;
  }

  /** The jobs whose news nobody has heard or been told yet. */
  unheardNews() {
    return this.jobs.filter((job) => job.news && !job.news.told && !job.news.spoken).map((job) => this.#view(job));
  }

  /** True for the first caller that wants to read a job's news out: it is said once. */
  claimSpeech(id) {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job?.news || job.news.told || job.news.spoken) return false;
    job.news.spoken = true;
    this.#save();
    return true;
  }

  /** The news of a job was not read out after all, or (`part`) only some of it was. */
  unspoken(id, part = false) {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job?.news || job.news.told) return;
    job.news.spoken = part ? 'part' : false;
    this.#save();
  }

  /** Passes a job on to whoever listens. What a listener gets wrong must not stop the job's own bookkeeping. */
  #tell(event, job) {
    try {
      this.emit(event, this.#view(job));
    } catch (err) {
      this.log.warn(`a listener for "${event}" failed: ${err?.message ?? err}`);
    }
  }

  #childEnv() {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      const name = key.toUpperCase();
      if (NOT_PASSED_ON.has(name) || (!this.useApiKey && KEYS.includes(name))) continue;
      env[key] = value;
    }
    return env;
  }

  #run(job, command, prompt, { signIn = '' } = {}) {
    const args = [
      ...command.prefix,
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      this.permissionMode,
      '--permission-prompts',
      'none',
      '--json-schema',
      JSON.stringify(RESULT_SCHEMA),
    ];
    const model = job.model || this.model;
    if (model) args.push('--model', model);
    // The services this skill works with: nobody is there to approve each call of their tools.
    const uses = serviceList(job.uses);
    if (uses.length) args.push('--allowedTools', uses.map((name) => `mcp__${serviceKey(name)}`).join(','));
    if (job.sessionId) args.push('--resume', job.sessionId);

    const now = this.now();
    const step = signIn && signIn !== 'done' ? 'Checking the sign-in' : 'Starting';
    Object.assign(job, { status: 'working', step, say: '', details: '', error: '', files: [], news: null, signIn: '', retry: '', startedAt: now, updatedAt: now, endedAt: 0 });
    // blocked: what stands in its way, if a service it works with is not ready (see serviceTrouble).
    // signIn: a sign-in has just ended, and how ('done', 'failed' or 'late'): this run shows whether it went through.
    const run = { job, prompt, signIn, child: null, stopped: false, reason: '', blocked: null, fresh: !job.sessionId, finished: false, result: null, stderr: '', pending: '', timer: null, notifiedAt: 0 };
    run.done = new Promise((resolve) => {
      run.resolve = resolve;
    });
    this.running = run;
    this.#save();
    this.#tell('job', job);

    let child;
    try {
      child = spawn(command.file, args, {
        cwd: job.dir,
        env: this.#childEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32', // its own group, so that all of it can be stopped
      });
    } catch (err) {
      this.#finish(run, null, err);
      return;
    }
    run.child = child;
    child.on('error', (err) => this.#finish(run, null, err));
    child.on('close', (code) => this.#finish(run, code, null));
    // Something it started may hold its output open after it has ended: don't wait for that.
    child.on('exit', (code) => setTimeout(() => this.#finish(run, code, null), EXIT_GRACE_MS).unref());
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#read(run, chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      run.stderr = (run.stderr + chunk).slice(-4000);
    });
  }

  #read(run, chunk) {
    run.pending += chunk;
    for (let at = run.pending.indexOf('\n'); at >= 0; at = run.pending.indexOf('\n')) {
      const line = run.pending.slice(0, at).trim();
      run.pending = run.pending.slice(at + 1);
      if (line) this.#onLine(run, line);
    }
    if (run.pending.length > 8_000_000) run.pending = ''; // a line that never ends
  }

  #onLine(run, line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return; // not one of its events
    }
    const job = run.job;
    const session = typeof event?.session_id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(event.session_id) ? event.session_id : '';
    if (event?.type === 'system' && event.subtype === 'init') {
      if (session && session !== job.sessionId) {
        job.sessionId = session;
        this.#save();
      }
      // A service the job works with is not ready: it ends now, not at the step that needs it.
      const trouble = serviceTrouble(serviceList(job.uses), event.mcp_servers);
      if (trouble && !run.blocked && !run.stopped) {
        run.blocked = trouble;
        this.#end(run).catch(() => {});
      }
    } else if (event?.type === 'assistant' && !event.parent_tool_use_id) {
      const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
      const step = blocks.map(stepOf).filter(Boolean).at(-1);
      if (step && step !== job.step) {
        job.step = step;
        job.updatedAt = this.now();
        this.#notify(run);
      }
    } else if (event?.type === 'result') {
      run.result = event;
      if (session) job.sessionId = session;
    }
  }

  /** Passes progress on: at once, but not more often than the screen can use. */
  #notify(run) {
    if (run.timer || run.finished) return;
    const pass = () => {
      run.timer = null;
      if (run.finished) return;
      run.notifiedAt = Date.now();
      this.#tell('job', run.job);
    };
    const wait = NOTIFY_MS - (Date.now() - run.notifiedAt);
    if (wait <= 0) pass();
    else run.timer = setTimeout(pass, wait);
  }

  #finish(run, code, spawnError) {
    if (run.finished) return;
    run.finished = true;
    clearTimeout(run.timer);
    if (run.pending.trim()) this.#onLine(run, run.pending.trim());
    if (this.running === run) this.running = null;

    const job = run.job;
    const result = run.result;
    const answer = result && !result.is_error ? result.structured_output : null;
    const now = this.now();
    Object.assign(job, { step: '', endedAt: now, updatedAt: now });
    if (run.stopped) {
      job.status = 'stopped';
      job.error = run.reason;
    } else if (run.blocked) {
      job.status = 'failed';
      job.error = run.blocked.text;
      job.signIn = run.blocked.signIn;
      if (job.signIn) {
        job.retry = run.prompt; // what it is told again once the user has signed in
        if (run.signIn) job.error = AFTER_SIGN_IN[run.signIn](job.signIn);
      }
      if (run.fresh) job.sessionId = ''; // nothing was done in it: there is nothing to continue
      for (const used of serviceList(job.uses)) this.#forget(serviceKey(used).toLowerCase());
    } else if (answer && typeof answer === 'object' && STATUS[answer.status]) {
      job.status = STATUS[answer.status];
      job.say = clip(oneLine(answer.say), SAY_CHARS);
      job.details = clip(String(answer.details ?? '').trim(), DETAILS_CHARS);
      job.files = this.#files(job, answer.files);
      if (job.status === 'failed') job.error = job.say || 'It reported that it could not do it.';
    } else if (result && !result.is_error && typeof result.result === 'string' && result.result.trim()) {
      // It finished without the structured answer: its last words are passed on as they are.
      job.status = 'done';
      job.say = clip(oneLine(result.result), SAY_CHARS);
    } else if (!result && !spawnError && INTERRUPTED.has(code)) {
      job.status = 'stopped';
      job.error = 'It was interrupted before it finished.';
    } else {
      job.status = 'failed';
      job.error = failureLine(result, run.stderr, code, spawnError);
    }
    // Stopping is something the user did, so it is not news to them. Nor is a
    // sign-in of theirs that has not gone through: the card they pressed says so.
    const theirs = job.status === 'stopped' || Boolean(run.blocked && run.signIn && job.signIn);
    if (!theirs) job.news = { kind: job.status, told: false, spoken: false };
    this.#save();
    this.#tell('job', job);
    if (job.news) this.#tell('news', job);
    if (run.blocked) this.#changed(); // Settings shows how that service stands
    run.resolve();
  }

  /** The app is closing: the job that is working stops with it, and so does a sign-in that is open. */
  async dispose() {
    const signing = this.signing;
    if (signing) {
      signing.gaveUp ||= 'cancelled';
      await this.#endSignIn(signing).catch(() => {});
    }
    const run = this.running;
    if (!run) return;
    await Promise.resolve()
      .then(() => this.stop(run.job.id, CLOSED))
      .catch(() => {});
    await this.writing;
  }
}

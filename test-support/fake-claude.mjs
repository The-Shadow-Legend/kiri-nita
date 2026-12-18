// A stand-in for Claude Code in the tests: it reads the prompt, prints the
// kind of lines `claude -p --output-format stream-json` prints, and ends.
// It is kept outside test/, where the test runner runs every file as a test.
//
// What it does comes from the JSON file named by FAKE_CLAUDE_PLAN: one plan,
// or a list of them (the first run takes the first, and so on; the last one
// repeats). A plan: { steps: [...], result: {...} | null, error, exit, hang,
// servers: [{ name, status }] (the connected services it says it has) }.
// Each call is noted in <plan file>.calls.jsonl for the test to read.
//
// `mcp login <name>` is the sign-in, which the real one only does in a
// terminal: it takes a plan too, { login: { sleep, exit, hang, signsIn } },
// reads nothing, and notes whether it was given a terminal. With signsIn the
// user "approved": from then on the service is signed in (signsIn: 'here' =
// only in the folder it was run in).
//
// `mcp get <name>` says how a connected service stands, in the words of the
// real one. It is no run of a plan: what it says is in <plan file>.status.json,
// { "<name>": "connected" | "needs-auth" | "failed" | "disabled" | "missing",
// "<name>@<folder>": the same for one folder, "sleep": ms }. Without the file
// or the name, the service is not signed in. Each call is noted in
// <plan file>.status-calls.jsonl.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const planFile = process.env.FAKE_CLAUDE_PLAN;
const args = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const statusFile = `${planFile}.status.json`;
const readStands = () => {
  try {
    return JSON.parse(readFileSync(statusFile, 'utf8'));
  } catch {
    return {};
  }
};

if (args[0] === 'mcp' && args[1] === 'get') {
  const name = args[2] ?? '';
  appendFileSync(
    `${planFile}.status-calls.jsonl`,
    `${JSON.stringify({ args, cwd: process.cwd(), passedOn: ['ANTHROPIC_API_KEY', 'KIRITTS_API_KEY', 'CLAUDECODE'].filter((key) => key in process.env) })}\n`,
  );
  const stands = readStands();
  if (stands.sleep) await sleep(stands.sleep);
  const status = stands[`${name}@${path.basename(process.cwd())}`] ?? stands[name] ?? 'needs-auth';
  if (status === 'missing') {
    process.stderr.write(`No MCP server named "${name}". Configured servers: claude.ai Canva, claude.ai Box (and 20 more — run \`claude mcp list\` to see all)\n`);
    process.exit(1);
  }
  const line =
    { connected: '✔ Connected', 'needs-auth': '! Needs authentication', failed: '✘ Failed to connect — HTTP 410', disabled: '○ Disabled' }[status] ?? status;
  process.stdout.write(
    `${name}:\n  Scope: Local config (private to you in this project)\n  Status: ${line}\n  Type: http\n  URL: https://mcp.example.com/mcp\n\nTo remove this server, run: claude mcp remove ${name} -s local\n`,
  );
  process.exit(0);
}

const countFile = `${planFile}.count`;
const run = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0;
writeFileSync(countFile, String(run + 1));
const plans = JSON.parse(readFileSync(planFile, 'utf8'));
const plan = Array.isArray(plans) ? plans[Math.min(run, plans.length - 1)] : plans;

if (args[0] === 'mcp') {
  appendFileSync(
    `${planFile}.calls.jsonl`,
    `${JSON.stringify({
      args,
      cwd: process.cwd(),
      pid: process.pid,
      terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      passedOn: ['ANTHROPIC_API_KEY', 'KIRITTS_API_KEY', 'CLAUDECODE'].filter((name) => name in process.env),
    })}\n`,
  );
  const login = plan.login ?? {};
  if (login.sleep) await sleep(login.sleep);
  if (login.hang) await sleep(60_000); // waits for an approval that never comes (or a test forgets it)
  if (login.signsIn) {
    const name = args[2] ?? '';
    const stands = readStands();
    if (login.signsIn === 'here') stands[`${name}@${path.basename(process.cwd())}`] = 'connected';
    else {
      for (const key of Object.keys(stands)) if (key.startsWith(`${name}@`)) delete stands[key];
      stands[name] = 'connected';
    }
    writeFileSync(statusFile, JSON.stringify(stands));
  }
  process.exit(login.hang ? 1 : (login.exit ?? 0));
}

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '';
appendFileSync(
  `${planFile}.calls.jsonl`,
  `${JSON.stringify({
    args,
    prompt,
    cwd: process.cwd(),
    resume,
    pid: process.pid,
    passedOn: ['ANTHROPIC_API_KEY', 'KIRITTS_API_KEY', 'CLAUDECODE'].filter((name) => name in process.env),
  })}\n`,
);

const sessionId = resume || plan.sessionId || '11111111-2222-4333-8444-555555555555';
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const says = (content) => print({ type: 'assistant', parent_tool_use_id: null, session_id: sessionId, message: { role: 'assistant', content } });

print({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), tools: [], mcp_servers: plan.servers ?? [] });
for (const step of plan.steps ?? []) {
  if (step.sleep) await sleep(step.sleep);
  if (step.text) says([{ type: 'text', text: step.text }]);
  if (step.tool) says([{ type: 'tool_use', id: 'toolu_1', name: step.tool, input: step.input ?? {} }]);
  if (step.write) {
    const file = path.resolve(step.write);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, step.content ?? 'made by the stand-in');
  }
  if (step.child) {
    // Something it started and left running, like a render.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); // not for ever, if a test forgets it
    writeFileSync(`${planFile}.child`, String(child.pid));
  }
  if (step.noise) process.stdout.write(`${step.noise}\n`);
  if (step.stderr) process.stderr.write(`${step.stderr}\n`);
}

if (plan.hang) {
  setTimeout(() => process.exit(1), 60_000); // works until it is stopped (or a test forgets it)
} else {
  if (plan.result !== null) {
    print({
      type: 'result',
      subtype: plan.error ? 'error_during_execution' : 'success',
      is_error: Boolean(plan.error),
      result: plan.error ?? (typeof plan.result === 'string' ? plan.result : JSON.stringify(plan.result ?? {})),
      ...(plan.error || typeof plan.result === 'string' ? {} : { structured_output: plan.result ?? {} }),
      session_id: sessionId,
      num_turns: 1,
      total_cost_usd: 0,
    });
  }
  process.exitCode = plan.exit ?? 0;
}

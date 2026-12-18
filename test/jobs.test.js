import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JobError, JobManager, canOpen, resolveCommand, serviceStatus, serviceTrouble } from '../server/jobs.js';
import { findSkill, loadSkills, parseSkill, skillLines } from '../server/skills.js';

const FAKE = fileURLToPath(new URL('../test-support/fake-claude.mjs', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 's2s-jobs-'));
const quiet = { warn() {}, info() {}, error() {}, debug() {} };
let seq = 0;
let made = []; // managers to shut down
let box; // { dir, data, work, plan, skill } for one test

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await condition();
    if (value) return value;
    await sleep(25);
  }
  throw new Error('timed out waiting');
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function plan(value) {
  writeFileSync(box.plan, JSON.stringify(value));
  rmSync(`${box.plan}.count`, { force: true });
}

const calls = () =>
  existsSync(`${box.plan}.calls.jsonl`)
    ? readFileSync(`${box.plan}.calls.jsonl`, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [];

function manager(extra = {}) {
  process.env.FAKE_CLAUDE_PLAN = box.plan;
  const jobs = new JobManager({ dataDir: box.data, command: FAKE, log: quiet, ...extra });
  made.push(jobs);
  return jobs;
}

const ended = (jobs, id) => waitUntil(() => jobs.list().find((job) => job.id === id && job.status !== 'working'));

beforeEach(() => {
  const dir = path.join(tmp, `t${++seq}`);
  box = { dir, data: path.join(dir, 'data'), work: path.join(dir, 'work'), plan: path.join(dir, 'plan.json') };
  mkdirSync(box.work, { recursive: true });
  box.skill = { name: 'short-video', title: 'Short science video', folder: box.work, brief: 'Make the video package.', model: '', ready: true };
  made = [];
});

after(async () => {
  for (const jobs of made) await jobs.dispose();
  delete process.env.FAKE_CLAUDE_PLAN;
  rmSync(tmp, { recursive: true, force: true });
});

// ─────────────────────────────── skills ───────────────────────────────

test('a skill is a small file: a header that says where and when, then what to tell Claude Code', () => {
  const text = ['---', 'name: short-video', 'title: Short science video', 'folder: work', 'when: The user asks for a short video.', 'ask: "The question."', 'uses: kiritts, claude.ai kiriTTS, Bash(rm:*), kiritts', '---', 'Make the package.', '', 'List the videos first.'].join('\r\n');
  const skill = parseSkill(text, 'whatever.md', box.dir);
  assert.deepEqual(skill, {
    name: 'short-video',
    title: 'Short science video',
    folder: box.work,
    when: 'The user asks for a short video.',
    ask: 'The question.',
    model: '',
    uses: ['kiritts', 'claude.ai kiriTTS'], // the names of connected services, each once, and nothing else
    brief: 'Make the package.\n\nList the videos first.',
    ready: true,
  });
  // The file's name is the skill's name when the header gives none; a folder that is not there is said so.
  const other = parseSkill('---\nfolder: nowhere\n---\nDo it.', 'Ebook.md', box.dir);
  assert.equal(other.name, 'ebook');
  assert.equal(other.title, 'ebook');
  assert.equal(other.ready, false);
  assert.deepEqual(other.uses, []);
  // Not skills: no header, no folder, a name that is not plain words.
  assert.equal(parseSkill('Just a note.', 'note.md', box.dir), null);
  assert.equal(parseSkill('---\nname: x\n---\nNo folder.', 'x.md', box.dir), null);
  assert.equal(parseSkill('---\nname: Bad Name!\nfolder: work\n---\n', 'x.md', box.dir), null);
});

test('the skills folder is read as it is now, and a skill is found by its name or its title', () => {
  const dir = path.join(box.dir, 'skills');
  assert.deepEqual(loadSkills(dir, box.dir), []); // no folder: no skills
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'b-ebook.md'), '---\nname: ebook\ntitle: Ebook (book video)\nfolder: work\nwhen: A book.\nask: Title and author.\n---\nMake it.');
  writeFileSync(path.join(dir, 'a-video.md'), '---\nname: short-video\ntitle: Short science video\nfolder: work\n---\nMake it.');
  writeFileSync(path.join(dir, 'c-twice.md'), '---\nname: ebook\nfolder: work\n---\nA second one of the same name.');
  writeFileSync(path.join(dir, 'readme.txt'), 'not a skill');
  const skills = loadSkills(dir, box.dir);
  assert.deepEqual(skills.map((skill) => skill.name), ['short-video', 'ebook']);
  assert.equal(findSkill(skills, 'EBOOK').name, 'ebook');
  assert.equal(findSkill(skills, 'short video').name, 'short-video');
  assert.equal(findSkill(skills, 'Short Science Video').name, 'short-video');
  assert.equal(findSkill(skills, 'podcast'), null);
  assert.deepEqual(skillLines(skills), [
    'short-video (Short science video).',
    'ebook (Ebook (book video)). Use it when: A book. It needs: Title and author.',
  ]);
  assert.deepEqual(skillLines([{ name: 'x', title: 'X', when: 'Asked for "x"', ask: '', ready: false }]), [
    'x (X). Use it when: Asked for "x" It cannot be used now: its folder is not on this computer.',
  ]);
});

test('the skills that come with the app are skills', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const skills = loadSkills(path.join(root, 'skills'), root);
  assert.deepEqual(skills.map((skill) => skill.name), ['short-video']); // the one skill the app comes with
  for (const skill of skills) {
    assert.ok(skill.when && skill.ask && skill.brief, `${skill.name} says when to use it, what it needs and what to do`);
    assert.ok(path.isAbsolute(skill.folder));
    // It records narration with KiriTTS, and nobody is there to approve that while a job works.
    assert.deepEqual(skill.uses, ['kiritts'], `${skill.name} works with KiriTTS`);
  }
});

// ─────────────────────────── starting Claude Code ───────────────────────────

test('a .js file is run with Node, and on Windows the program inside the npm shim is started directly', () => {
  assert.deepEqual(resolveCommand(FAKE), { file: process.execPath, prefix: [FAKE] });
  assert.deepEqual(resolveCommand('claude', { platform: 'linux' }), { file: 'claude', prefix: [] });

  const bin = path.join(box.dir, 'npm');
  const program = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  mkdirSync(path.dirname(program), { recursive: true });
  writeFileSync(program, '');
  writeFileSync(
    path.join(bin, 'claude.cmd'),
    '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
  );
  const env = { PATH: [path.join(box.dir, 'empty'), bin].join(path.delimiter) };
  assert.deepEqual(resolveCommand('claude', { platform: 'win32', env }), { file: program, prefix: [] });
  // A program found as it is needs no looking into.
  assert.deepEqual(resolveCommand(program, { platform: 'win32', env }), { file: path.resolve(program), prefix: [] });
  assert.throws(() => resolveCommand('claude', { platform: 'win32', env: { PATH: '' } }), (err) => err instanceof JobError && /was not found/.test(err.message));
  writeFileSync(path.join(bin, 'odd.cmd'), '@echo something else\r\n');
  assert.throws(() => resolveCommand('odd', { platform: 'win32', env }), (err) => err instanceof JobError && /Could not tell/.test(err.message));
});

// ─────────────────────────────── jobs ───────────────────────────────

test('a job runs Claude Code in the skill’s folder, shows what it is doing, and ends with what it made', async () => {
  plan({
    servers: [{ name: 'kiritts', status: 'connected' }, { name: 'claude.ai kiriTTS', status: 'pending' }, { name: 'another', status: 'needs-auth' }],
    steps: [
      { text: '**Writing the script** for the video.\nMore words.' },
      { sleep: 1200 },
      { tool: 'PowerShell', input: { command: 'python render.py   --topic ice_float' } },
      { write: 'ice_float/ice_float_explained.mp4' },
      { write: 'ice_float/YOUTUBE.md' },
      { noise: 'not a line of JSON' },
    ],
    result: {
      status: 'done',
      say: 'Your video about why ice floats is ready.',
      details: 'Long video 1:32, Short 0:38.',
      files: ['ice_float/ice_float_explained.mp4', 'ice_float/YOUTUBE.md', 'ice_float/missing.mp4', '../outside.txt', 'ice_float/YOUTUBE.md'],
    },
  });
  writeFileSync(path.join(box.dir, 'outside.txt'), 'not in the folder');
  const jobs = manager({ model: 'sonnet' });
  await jobs.load();
  const seen = [];
  const news = [];
  jobs.on('job', (job) => seen.push(job));
  jobs.on('news', (job) => news.push(job));

  const started = jobs.start({ ...box.skill, uses: ['kiritts', 'Bash(rm:*)', 'claude.ai kiriTTS', 'kiritts'] }, { request: '  Why does ice float?  ', language: 'Khmer' });
  assert.equal(started.id, 'j1');
  assert.equal(started.status, 'working');
  assert.equal(started.request, 'Why does ice float?');
  assert.equal(started.canAnswer, false);

  const done = await ended(jobs, 'j1');
  assert.equal(done.status, 'done');
  assert.equal(done.say, 'Your video about why ice floats is ready.');
  assert.equal(done.details, 'Long video 1:32, Short 0:38.');
  // Only files that are there, inside the job's folder, each once.
  assert.deepEqual(done.files.map((file) => [file.index, file.name, file.path]), [
    [0, 'ice_float_explained.mp4', 'ice_float/ice_float_explained.mp4'],
    [1, 'YOUTUBE.md', 'ice_float/YOUTUBE.md'],
  ]);
  assert.equal(done.canAnswer, true);
  assert.equal(done.step, '');

  // What it was doing was passed on while it worked.
  const steps = seen.map((job) => job.step).filter(Boolean);
  assert.ok(steps.includes('Writing the script for the video.'), `steps were ${JSON.stringify(steps)}`);
  assert.deepEqual(news.map((job) => [job.id, job.status]), [['j1', 'done']]);

  // How Claude Code was started: no terminal, in the folder, with the request and the rules.
  const [call] = calls();
  assert.equal(call.cwd, box.work);
  assert.deepEqual(call.args.slice(0, 8), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--permission-prompts', 'none']);
  assert.equal(JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]).required[0], 'status');
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet');
  assert.ok(!call.args.includes('--resume'));
  // The tools of the services the skill works with need nobody's approval; nothing else was slipped into that list.
  assert.equal(call.args[call.args.indexOf('--allowedTools') + 1], 'mcp__kiritts,mcp__claude_ai_kiriTTS');
  assert.match(call.prompt, /The skill: Short science video\nMake the video package\./);
  assert.match(call.prompt, /"""\nWhy does ice float\?\n"""/);
  assert.match(call.prompt, /reads aloud to the user, in Khmer\./);
  // The app's keys stay with the app.
  assert.deepEqual(call.passedOn, []);

  // It is remembered across a restart of the app.
  await jobs.writing;
  const again = manager();
  await again.load();
  assert.deepEqual(again.list().map((job) => [job.id, job.status, job.files.length]), [['j1', 'done', 2]]);
});

test('a job that needs the user’s answer waits, and carries on in the same session when it gets one', async () => {
  plan([
    { steps: [{ write: '00_outline.md' }], result: { status: 'needs_reply', say: 'The outline for Deep Work is ready. Can I continue?', files: ['00_outline.md'] }, sessionId: 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb' },
    { steps: [{ text: 'Carrying on with the script.' }], result: { status: 'done', say: 'The book video is finished.' } },
  ]);
  const jobs = manager();
  jobs.start({ ...box.skill, name: 'ebook', title: 'Ebook (book video)' }, { request: 'Deep Work by Cal Newport' });
  const waiting = await ended(jobs, 'j1');
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.say, 'The outline for Deep Work is ready. Can I continue?');
  assert.deepEqual(waiting.files.map((file) => file.name), ['00_outline.md']);

  assert.throws(() => jobs.answer('j1', '   '), JobError);
  assert.throws(() => jobs.answer('j9', 'yes'), (err) => err instanceof JobError && /There is no job "j9"\. The jobs are: j1\./.test(err.message));
  assert.equal(jobs.answer('J1 ', 'Approved, continue.').status, 'working');
  const done = await ended(jobs, 'j1');
  assert.equal(done.status, 'done');
  assert.equal(done.say, 'The book video is finished.');
  assert.deepEqual(done.files, []);

  const [, second] = calls();
  assert.equal(second.resume, 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb');
  assert.match(second.prompt, /^The user's answer, as they said it to the voice assistant:\n"""\nApproved, continue\.\n"""/);
});

test('one job works at a time, and news about a job is handed out once', async () => {
  plan({ steps: [{ sleep: 400 }], result: { status: 'done', say: 'Ready.' } });
  const jobs = manager();
  jobs.start(box.skill, { request: 'first' });
  assert.throws(() => jobs.start(box.skill, { request: 'second' }), (err) => err instanceof JobError && /Another job is still working: j1/.test(err.message));
  assert.throws(() => jobs.answer('j1', 'go on'), (err) => err instanceof JobError && /still working/.test(err.message));
  assert.throws(() => jobs.dismiss('j1'), JobError);
  assert.throws(() => jobs.start(box.skill, { request: ' ' }), JobError);
  assert.throws(() => jobs.start({ ...box.skill, ready: false }, { request: 'x' }), (err) => err instanceof JobError && /is not on this computer/.test(err.message));
  assert.deepEqual(jobs.takeNews(), []); // nothing to tell while it works
  await ended(jobs, 'j1');

  // One tab reads the news out; Claude is told once, and how much of it was heard.
  assert.deepEqual(jobs.unheardNews().map((job) => job.id), ['j1']);
  assert.equal(jobs.claimSpeech('j1'), true);
  assert.equal(jobs.claimSpeech('j1'), false);
  assert.deepEqual(jobs.unheardNews(), []);
  jobs.unspoken('j1', true); // it was interrupted
  assert.equal(jobs.claimSpeech('j1'), false);
  const news = jobs.takeNews();
  assert.deepEqual(news.map((item) => [item.job.id, item.job.status, item.spoken]), [['j1', 'done', 'part']]);
  assert.deepEqual(jobs.takeNews(), []);
  assert.equal(jobs.claimSpeech('j1'), false); // told already: nothing left to read out

  assert.equal(jobs.start(box.skill, { request: 'second' }).id, 'j2');
  await ended(jobs, 'j2');
  jobs.dismiss('j1');
  assert.deepEqual(jobs.list().map((job) => job.id), ['j2']); // off the screen, newest first
});

test('a job that fails says why: its own error, what it printed last, or how it ended', async () => {
  const jobs = manager();
  plan({ error: 'Claude usage limit reached. Your limit will reset at 6pm.', exit: 1 });
  jobs.start(box.skill, { request: 'one' });
  let job = await ended(jobs, 'j1');
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'Claude usage limit reached. Your limit will reset at 6pm.');
  assert.equal(job.canAnswer, true); // it can be continued later

  plan({ steps: [{ stderr: 'Error: something broke' }], result: null, exit: 3 });
  jobs.start(box.skill, { request: 'two' });
  job = await ended(jobs, 'j2');
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'Error: something broke');

  plan({ result: null, exit: 2 });
  jobs.start(box.skill, { request: 'three' });
  job = await ended(jobs, 'j3');
  assert.equal(job.error, 'Claude Code stopped with exit code 2.');

  plan({ result: { status: 'failed', say: 'The narration could not be recorded.' } });
  jobs.start(box.skill, { request: 'four' });
  job = await ended(jobs, 'j4');
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'The narration could not be recorded.');

  // Without the structured answer, its last words are passed on.
  plan({ result: 'All finished, the video is in the folder.' });
  jobs.start(box.skill, { request: 'five' });
  job = await ended(jobs, 'j5');
  assert.equal(job.status, 'done');
  assert.equal(job.say, 'All finished, the video is in the folder.');

  // A program that is not there.
  const lost = manager({ command: path.join(box.dir, 'no-such-claude.mjs') });
  lost.start(box.skill, { request: 'six' });
  job = await ended(lost, 'j1');
  assert.equal(job.status, 'failed');
  assert.equal(job.canAnswer, false);
  assert.throws(() => lost.answer('j1', 'continue'), (err) => err instanceof JobError && /never got going/.test(err.message));
});

test('stopping a job ends Claude Code and what it had started, and nothing else', async () => {
  plan({ steps: [{ text: 'Rendering the video.' }, { child: true }], hang: true });
  const jobs = manager();
  const news = [];
  jobs.on('news', (job) => news.push(job));
  jobs.start(box.skill, { request: 'a long render' });
  const childFile = `${box.plan}.child`;
  await waitUntil(() => existsSync(childFile));
  const [call] = await waitUntil(() => (calls().length ? calls() : null));
  const grandchild = Number(readFileSync(childFile, 'utf8'));
  assert.ok(alive(call.pid) && alive(grandchild));
  assert.throws(() => jobs.stop('j7'), JobError);

  const stopped = await jobs.stop('j1');
  assert.equal(stopped.status, 'stopped');
  await waitUntil(() => !alive(call.pid) && !alive(grandchild), 10_000);
  assert.ok(alive(process.pid)); // this test is still here
  assert.deepEqual(news, []); // the user did it: no news
  assert.throws(() => jobs.stop('j1'), (err) => err instanceof JobError && /not working right now/.test(err.message));

  // It can be continued afterwards.
  plan({ result: { status: 'done', say: 'Finished after all.' } });
  jobs.answer('j1', 'Continue where you left off.');
  assert.equal((await ended(jobs, 'j1')).status, 'done');
});

test('a job that was working when the app closed is shown as stopped, not as working', async () => {
  mkdirSync(box.data, { recursive: true });
  writeFileSync(
    path.join(box.data, 'jobs.json'),
    JSON.stringify({ version: 1, jobs: [{ id: 'j4', skill: 'ebook', title: 'Ebook', request: 'Deep Work', dir: box.work, status: 'working', step: 'Rendering', sessionId: 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb', createdAt: 1, updatedAt: 2 }, { nonsense: true }] }),
  );
  const jobs = manager();
  await jobs.load();
  const [job] = jobs.list();
  assert.equal(job.status, 'stopped');
  assert.equal(job.error, 'The app was closed while this job was working.');
  assert.equal(job.canAnswer, true);
  plan({ result: { status: 'done', say: 'Done.' } });
  assert.equal(jobs.start(box.skill, { request: 'next' }).id, 'j5'); // numbering carries on
  await ended(jobs, 'j5');
});

test('a job’s files open with their own program; anything that could run is only shown in its folder', async () => {
  plan({
    steps: [{ write: 'out/video.mp4' }, { write: 'out/run.bat' }],
    result: { status: 'done', say: 'Ready.', files: ['out/video.mp4', 'out/run.bat'] },
  });
  const opened = [];
  const jobs = manager({ open: (target, how) => opened.push([path.relative(box.work, target), how.reveal]) });
  jobs.start(box.skill, { request: 'x' });
  await ended(jobs, 'j1');
  jobs.open('j1', 0);
  jobs.open('j1', 1);
  jobs.open('j1');
  assert.deepEqual(opened, [[path.join('out', 'video.mp4'), false], [path.join('out', 'run.bat'), true], ['out', false]]);
  rmSync(path.join(box.work, 'out', 'video.mp4'));
  assert.throws(() => jobs.open('j1', 0), (err) => err instanceof JobError && /no longer there/.test(err.message));
  assert.throws(() => jobs.open('j1', 5), JobError);
  assert.equal(canOpen('Review.HTML'), true);
  assert.equal(canOpen('setup.exe'), false);
  assert.equal(canOpen('script.ps1'), false);
});

test('a job that was interrupted with Ctrl+C is stopped, which is not news', async () => {
  const jobs = manager();
  // Ctrl+C in the app's terminal reaches Claude Code too: it ends without an answer, the way an interrupted program does.
  const codes = process.platform === 'win32' ? [130, 3221225786] : [130];
  for (const [index, exit] of codes.entries()) {
    plan({ steps: [{ text: 'Rendering.' }], result: null, exit });
    jobs.start(box.skill, { request: `video ${index + 1}` });
    const job = await ended(jobs, `j${index + 1}`);
    assert.deepEqual([job.status, job.error, job.canAnswer], ['stopped', 'It was interrupted before it finished.', true]);
  }
  assert.deepEqual(jobs.unheardNews(), []);
  assert.deepEqual(jobs.takeNews(), []);

  // With an answer it is not an interruption, whatever the exit code.
  plan({ result: { status: 'done', say: 'Ready.' }, exit: 130 });
  jobs.start(box.skill, { request: 'another' });
  const done = await ended(jobs, `j${codes.length + 1}`);
  assert.equal(done.status, 'done');
});

test('news of a job that the user has dealt with on the screen is not read out to them', async () => {
  plan({ steps: [{ write: 'out/video.mp4' }], result: { status: 'done', say: 'Ready.', files: ['out/video.mp4'] } });
  const jobs = manager({ open: () => {} });

  // They opened what it made before any tab could read the news out.
  jobs.start(box.skill, { request: 'one' });
  await ended(jobs, 'j1');
  assert.deepEqual(jobs.unheardNews().map((job) => job.id), ['j1']);
  jobs.open('j1', 0);
  assert.deepEqual(jobs.unheardNews(), []);
  assert.equal(jobs.claimSpeech('j1'), false);
  assert.deepEqual(jobs.takeNews().map((item) => [item.job.id, item.spoken]), [['j1', 'seen']]); // Claude still learns of it

  // They put the card away.
  jobs.start(box.skill, { request: 'two' });
  await ended(jobs, 'j2');
  jobs.dismiss('j2');
  assert.deepEqual(jobs.unheardNews(), []);
  assert.deepEqual(jobs.takeNews().map((item) => [item.job.id, item.spoken]), [['j2', 'seen']]);

  // News that was read out stays "read out" when they open the folder afterwards.
  jobs.start(box.skill, { request: 'three' });
  await ended(jobs, 'j3');
  assert.equal(jobs.claimSpeech('j3'), true);
  jobs.open('j3');
  assert.deepEqual(jobs.takeNews().map((item) => [item.job.id, item.spoken]), [['j3', true]]);

  // And it is kept across a restart of the app.
  jobs.start(box.skill, { request: 'four' });
  await ended(jobs, 'j4');
  jobs.open('j4');
  await jobs.writing;
  const again = manager();
  await again.load();
  assert.deepEqual(again.unheardNews(), []);
  assert.deepEqual(again.takeNews().map((item) => [item.job.id, item.spoken]), [['j4', 'seen']]);
});

test('a job whose service is not signed in inside Claude Code ends at once and says what to do', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const jobs = manager();

  // KiriTTS needs signing in: the job does not get as far as its first step.
  plan({
    servers: [{ name: 'kiritts', status: 'needs-auth', source: 'local' }],
    steps: [{ sleep: 8000 }, { write: 'out/too-late.txt' }],
    result: { status: 'done', say: 'Should not get here.' },
  });
  jobs.start(skill, { request: 'one' });
  let job = await ended(jobs, 'j1');
  assert.equal(job.status, 'failed');
  assert.equal(
    job.error,
    "The kiritts connection is not signed in inside Claude Code, so the job did not start. Press Sign in on the job's card on the screen, and approve in the browser page that opens. The job then starts again by itself.",
  );
  assert.deepEqual([job.signIn, job.signingIn], ['kiritts', false]); // its card offers the sign-in
  assert.equal(job.canAnswer, false); // nothing to continue: it is started again once that is put right
  assert.ok(!existsSync(path.join(box.work, 'out', 'too-late.txt')));
  await waitUntil(() => !alive(calls()[0].pid));
  assert.deepEqual(jobs.unheardNews().map((item) => [item.id, item.status]), [['j1', 'failed']]); // the user is told

  // Other states, and a service that is not there at all.
  // A sign-in is not what puts those right, so none is offered for them.
  let trouble = serviceTrouble(['kiritts'], [{ name: 'kiritts', status: 'failed' }]);
  assert.match(trouble.text, /kiritts connection could not be reached inside Claude Code.*look at it/);
  assert.equal(trouble.signIn, '');
  trouble = serviceTrouble(['kiritts'], [{ name: 'other', status: 'connected' }]);
  assert.match(trouble.text, /kiritts connection is not set up inside Claude Code/);
  assert.equal(trouble.signIn, '');
  // The sign-in is for the service as Claude Code spells its name.
  trouble = serviceTrouble(['claude.ai kiritts'], [{ name: 'claude.ai kiriTTS', status: 'needs-auth' }]);
  assert.match(trouble.text, /claude\.ai kiritts connection is not signed in/);
  assert.equal(trouble.signIn, 'claude.ai kiriTTS');
  // Nothing in the way: connected, still connecting, a skill that uses no service, or a Claude Code that does not list them.
  assert.equal(serviceTrouble(['kiritts'], [{ name: 'kiritts', status: 'connected' }]), null);
  assert.equal(serviceTrouble(['kiritts'], [{ name: 'KiriTTS', status: 'pending' }]), null);
  assert.equal(serviceTrouble([], [{ name: 'kiritts', status: 'needs-auth' }]), null);
  assert.equal(serviceTrouble(['kiritts'], undefined), null);

  // A skill that names no service is not held up by one that needs signing in.
  plan({ servers: [{ name: 'kiritts', status: 'needs-auth' }], result: { status: 'done', say: 'Ready.' } });
  jobs.start(box.skill, { request: 'two' });
  job = await ended(jobs, 'j2');
  assert.equal(job.status, 'done');

  // A job that had stopped for an answer keeps its session when the sign-in has run out meanwhile:
  // it can be continued after signing in.
  plan([
    { servers: [{ name: 'kiritts', status: 'connected' }], result: { status: 'needs_reply', say: 'May I record it?' } },
    { servers: [{ name: 'kiritts', status: 'needs-auth' }], steps: [{ sleep: 8000 }], result: { status: 'done', say: 'Should not get here.' } },
    { servers: [{ name: 'kiritts', status: 'connected' }], result: { status: 'done', say: 'Ready.' } },
  ]);
  jobs.start(skill, { request: 'three' });
  job = await ended(jobs, 'j3');
  assert.equal(job.status, 'waiting');
  jobs.answer('j3', 'Yes.');
  job = await ended(jobs, 'j3');
  assert.deepEqual([job.status, /not signed in/.test(job.error), job.canAnswer, job.signIn], ['failed', true, true, 'kiritts']);
  jobs.answer('j3', 'Yes, I have signed in.');
  job = await ended(jobs, 'j3');
  assert.equal(job.status, 'done');
  assert.equal(calls().at(-1).resume, '11111111-2222-4333-8444-555555555555');
});

// ─────────────────────────────── signing in ───────────────────────────────
// The sign-in is Claude Code's own, `claude mcp login <service>`. The real one
// opens the service's page in the browser and waits for the user; the stand-in
// plays how that ends.

const NEEDS_SIGN_IN = { servers: [{ name: 'kiritts', status: 'needs-auth' }], steps: [{ sleep: 8000 }], result: { status: 'done', say: 'Should not get here.' } };
const SIGNED_IN = [{ name: 'kiritts', status: 'connected' }];
const isDone = (jobs, id) => waitUntil(() => jobs.list().find((job) => job.id === id && job.status === 'done'));
const settled = (jobs, id) => waitUntil(() => jobs.list().find((job) => job.id === id && job.status !== 'working' && !job.signingIn));

test('a job that a sign-in stopped is signed in by Claude Code itself, and then starts again as it was asked for', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const jobs = manager();
  plan([
    NEEDS_SIGN_IN,
    { login: { sleep: 400 } },
    { servers: SIGNED_IN, steps: [{ write: 'out/final.mp4' }], result: { status: 'done', say: 'The video is ready.', files: ['out/final.mp4'] } },
  ]);
  jobs.start(skill, { request: 'Why can some insects stand on water?', language: 'Khmer' });
  let job = await ended(jobs, 'j1');
  assert.deepEqual([job.status, job.signIn], ['failed', 'kiritts']);
  assert.equal(jobs.busy, false);

  // The user presses Sign in on the job's card.
  job = jobs.signIn('j1');
  assert.deepEqual([job.status, job.signIn, job.signingIn, job.canAnswer], ['failed', '', true, false]);
  assert.equal(job.step, 'The kiritts sign-in page opens in your browser. Approve there, and this job starts again by itself.');
  assert.equal(jobs.busy, true); // the app waits for it before it closes
  assert.deepEqual(jobs.unheardNews(), []); // the user is dealing with it on the screen: it is not read out to them
  // While it is open, no job starts, and this one can be neither signed in twice nor put away.
  assert.throws(() => jobs.start(box.skill, { request: 'another' }), /A sign-in is open for the job j1/);
  assert.throws(() => jobs.signIn('j1'), /already open/);
  assert.throws(() => jobs.dismiss('j1'), /Cancel it first/);

  job = await isDone(jobs, 'j1');
  assert.deepEqual([job.say, job.signIn, job.signingIn, job.files.map((file) => file.path)], ['The video is ready.', '', false, ['out/final.mp4']]);
  assert.equal(jobs.list().length, 1); // the same job, not a second one
  assert.equal(jobs.busy, false);

  const [first, login, second] = calls();
  assert.deepEqual(login.args.slice(-3), ['mcp', 'login', 'kiritts']);
  assert.equal(login.cwd, box.work); // in the skill's folder, where that connection is set up
  assert.deepEqual(login.passedOn, []); // without the app's API keys, like a job
  if (process.platform === 'win32') assert.equal(login.terminal, true, 'the sign-in is given a terminal: without one Claude Code gives up');
  // The job is told again exactly what it was told the first time, in a session of its own.
  assert.equal(second.prompt, first.prompt);
  assert.match(second.prompt, /"""\nWhy can some insects stand on water\?\n"""/);
  assert.match(second.prompt, /in Khmer\./);
  assert.equal(second.resume, '');
  assert.ok(second.args.includes('mcp__kiritts'));
});

test('whether a sign-in went through is for Claude Code to say when the job starts again; if it did not, the card says so and keeps its button', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const jobs = manager();
  plan([
    NEEDS_SIGN_IN,
    { login: { exit: 1 } }, // the user said no on the service's page, say
    NEEDS_SIGN_IN, // so it is still not signed in
    { login: {} }, // Claude Code says this one went through...
    NEEDS_SIGN_IN, // ...and still it is not signed in
    { login: { exit: 1 } }, // this one ended with an error...
    { servers: SIGNED_IN, result: { status: 'done', say: 'Ready.' } }, // ...but the service is signed in now, and that is what counts
  ]);
  jobs.start(skill, { request: 'one' });
  await ended(jobs, 'j1');
  const news = [];
  const steps = [];
  jobs.on('news', (job) => news.push(job.status));
  jobs.on('job', (job) => steps.push(job.step));
  const says = (words) => waitUntil(() => jobs.list().find((item) => item.id === 'j1' && item.status === 'failed' && words.test(item.error)));

  jobs.signIn('j1');
  let job = await says(/did not go through/);
  assert.deepEqual([job.signIn, job.signingIn], ['kiritts', false]);
  assert.equal(
    job.error,
    "The sign-in to kiritts did not go through. Press Sign in to try again. If it keeps failing, open a terminal in this skill's folder and run: claude mcp login kiritts",
  );
  assert.ok(steps.includes('Checking the sign-in')); // what the card showed while the job looked
  assert.equal(jobs.busy, false);

  jobs.signIn('j1');
  job = await says(/seemed to go through/);
  assert.deepEqual([job.signIn, job.signingIn], ['kiritts', false]);
  assert.equal(
    job.error,
    "The sign-in seemed to go through, but the kiritts connection is still not signed in inside Claude Code. Press Sign in to try once more, or open a terminal in this skill's folder and run: claude mcp login kiritts",
  );
  // The user was at the card both times: what it says is not read out to them as well.
  assert.deepEqual([news, jobs.unheardNews()], [[], []]);

  jobs.signIn('j1');
  job = await isDone(jobs, 'j1');
  assert.equal(job.say, 'Ready.');
  assert.deepEqual(news, ['done']);
  assert.deepEqual(calls().map((call) => call.args.includes('login')), [false, true, false, true, false, true, false]);
  // Each time it started, the job was told the same.
  const told = calls().filter((call) => !call.args.includes('login')).map((call) => call.prompt);
  assert.ok(told.length === 4 && told.every((prompt) => prompt === told[0]));
  // Only a job that a sign-in stopped can be signed in.
  assert.throws(() => jobs.signIn('j1'), /not waiting for a sign-in/);
  assert.throws(() => jobs.cancelSignIn('j1'), /No sign-in is open/);
});

test('a sign-in can be cancelled, and one that is never approved is closed after a while', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const jobs = manager({ signInMs: 4000 });
  // From the second on, every start of Claude Code is this: as a sign-in it is never approved, and as a job it is not signed in.
  plan([NEEDS_SIGN_IN, { ...NEEDS_SIGN_IN, login: { hang: true } }]);
  jobs.start(skill, { request: 'one' });
  const failed = await ended(jobs, 'j1');

  // Cancelled: the sign-in ends, and the card is as it was.
  jobs.signIn('j1');
  const login = await waitUntil(() => calls()[1]);
  assert.ok(alive(login.pid));
  let job = await jobs.cancelSignIn('j1');
  assert.deepEqual([job.status, job.signIn, job.signingIn, job.error], ['failed', 'kiritts', false, failed.error]);
  await waitUntil(() => !alive(login.pid), 10_000);
  assert.equal(jobs.busy, false);
  assert.equal(calls().length, 2); // what the user closed themselves is not looked into

  // Never approved: it is closed, so that the next press starts afresh. The job has a look all the same.
  jobs.signIn('j1');
  job = await waitUntil(() => jobs.list().find((item) => item.id === 'j1' && /not approved in time/.test(item.error)), 20_000);
  assert.deepEqual([job.status, job.signIn, job.signingIn], ['failed', 'kiritts', false]);
  assert.equal(
    job.error,
    "The sign-in to kiritts was not approved in time, so it was closed. Press Sign in to try again. If no page opened in your browser, open a terminal in this skill's folder and run: claude mcp login kiritts",
  );
  const second = calls()[2];
  if (second) await waitUntil(() => !alive(second.pid), 10_000);
  assert.equal(jobs.busy, false);

  // Asked to continue it, Claude is told what it waits for instead.
  assert.throws(() => jobs.answer('j1', 'Continue.'), /waiting for a sign-in: the user presses Sign in on its card/);

  // Closing the app ends a sign-in that is open, as it ends a job that is working.
  const before = calls().length;
  jobs.signIn('j1');
  const third = await waitUntil(() => calls()[before]);
  await jobs.dispose();
  assert.equal(jobs.busy, false);
  await waitUntil(() => !alive(third.pid), 10_000);
  assert.deepEqual([jobs.list()[0].error, jobs.list()[0].signIn], [job.error, 'kiritts']); // the card is as it was before that press
});

test('a job that had stopped for an answer and then met the sign-in is given that answer again afterwards', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const jobs = manager();
  plan([
    { servers: SIGNED_IN, result: { status: 'needs_reply', say: 'May I record it?' } },
    NEEDS_SIGN_IN, // the sign-in ran out while the job waited
    { login: {} },
    { servers: SIGNED_IN, result: { status: 'done', say: 'Recorded.' } },
  ]);
  jobs.start(skill, { request: 'one' });
  await ended(jobs, 'j1');
  jobs.answer('j1', 'Yes, record it with Sophon.');
  let job = await ended(jobs, 'j1');
  assert.deepEqual([job.status, job.signIn, job.canAnswer], ['failed', 'kiritts', true]);

  jobs.signIn('j1');
  job = await isDone(jobs, 'j1');
  assert.equal(job.say, 'Recorded.');
  const last = calls().at(-1);
  assert.equal(last.resume, '11111111-2222-4333-8444-555555555555'); // the same session
  assert.match(last.prompt, /Yes, record it with Sophon\./); // and the answer the sign-in had swallowed
});

test('a job that failed for a sign-in before the app could do one gets the button too', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const saved = (id, error) => ({
    id,
    skill: 'short-video',
    title: 'Short science video',
    request: 'Why can some insects stand on water?',
    language: 'Khmer',
    dir: box.work,
    model: '',
    uses: ['kiritts'],
    status: 'failed',
    sessionId: '',
    createdAt: 1,
    startedAt: 1,
    updatedAt: 2,
    endedAt: 2,
    error,
    files: [],
    news: { kind: 'failed', told: true, spoken: true },
  });
  mkdirSync(box.data, { recursive: true });
  writeFileSync(
    path.join(box.data, 'jobs.json'),
    JSON.stringify({
      version: 1,
      jobs: [
        saved('j1', "The kiritts connection is not signed in inside Claude Code, so the job did not start. Open Claude Code in this skill's folder, type /mcp and sign in, then ask again."),
        saved('j2', 'Claude Code stopped with exit code 1.'),
      ],
    }),
  );
  const jobs = manager();
  await jobs.load();
  const [other, job] = jobs.list();
  assert.equal(job.signIn, 'kiritts');
  assert.match(job.error, /Press Sign in on the job's card/); // what it says to do is what can be done now
  assert.deepEqual([other.signIn, other.error], ['', 'Claude Code stopped with exit code 1.']);
  assert.throws(() => jobs.signIn('j2'), /not waiting for a sign-in/);

  // It kept no copy of what it was told, so it is started again from its skill.
  assert.throws(() => jobs.signIn('j1', () => null), /no longer written down/);
  plan([{ login: {} }, { servers: SIGNED_IN, result: { status: 'done', say: 'Ready.' } }]);
  jobs.signIn('j1', (name) => (name === 'short-video' ? skill : null));
  assert.equal((await isDone(jobs, 'j1')).say, 'Ready.');
  const run = calls().at(-1);
  assert.match(run.prompt, /The skill: Short science video\nMake the video package\./);
  assert.match(run.prompt, /"""\nWhy can some insects stand on water\?\n"""/);
  assert.match(run.prompt, /in Khmer\./);
});

// ─────────────── the services the skills work with (Settings) ───────────────
// Settings shows how each one stands inside Claude Code, and can run its
// sign-in at any time, with no job waiting for it.

/** What the stand-in for Claude Code says about the services (see fake-claude.mjs). */
const stands = (value) => writeFileSync(`${box.plan}.status.json`, JSON.stringify(value));
const asked = () =>
  existsSync(`${box.plan}.status-calls.jsonl`)
    ? readFileSync(`${box.plan}.status-calls.jsonl`, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [];
const row = (jobs, skills, match) => waitUntil(() => jobs.knownServices(skills).find(match), 25_000);

test('how a service stands is read from what Claude Code itself prints about it', () => {
  const printed = (status) =>
    `kiritts:\n  Scope: Local config (private to you in this project)\n  Status: ${status}\n  Type: http\n  URL: https://mcp.kiritts.com/mcp\n\nTo remove this server, run: claude mcp remove kiritts -s local\n`;
  assert.equal(serviceStatus(printed('! Needs authentication')), 'needs-auth');
  assert.equal(serviceStatus(printed('✔ Connected')), 'ready');
  assert.equal(serviceStatus(printed('✘ Failed to connect — HTTP 410: Error POSTing to endpoint')), 'failed');
  assert.equal(serviceStatus(printed('Not connected')), 'failed');
  assert.equal(serviceStatus(printed('○ Disabled')), 'disabled');
  assert.equal(
    serviceStatus('', 'No MCP server named "kiritts". Configured servers: claude.ai Canva (and 20 more — run `claude mcp list` to see all)'),
    'missing',
  );
  // Where it cannot tell, it does not guess.
  assert.equal(serviceStatus(printed('… Starting')), 'unknown');
  assert.equal(serviceStatus('Connected to nothing in particular'), 'unknown');
  assert.equal(serviceStatus('', ''), 'unknown');
  assert.equal(serviceStatus(undefined, undefined), 'unknown');
});

test('Settings is told how each service stands that a skill works with: Claude Code is asked, in the folder of each skill that uses it', async () => {
  const books = path.join(box.dir, 'books');
  mkdirSync(books);
  const skills = [
    { ...box.skill, uses: ['kiritts'] },
    { ...box.skill, name: 'ebook', title: 'Ebook (book video)', folder: books, uses: ['kiritts'] },
    { ...box.skill, name: 'notes', title: 'Notes', uses: [] }, // works with no service
    { ...box.skill, name: 'gone', title: 'Gone', folder: path.join(box.dir, 'nowhere'), uses: ['other'], ready: false }, // its folder is not here
  ];
  const usedBy = ['Short science video', 'Ebook (book video)'];
  const jobs = manager();

  // Until Claude Code has been asked, nothing is known. Asking changes nothing there: it only looks.
  assert.deepEqual(jobs.knownServices(skills), [{ name: 'kiritts', usedBy, status: 'checking', note: '', ok: false }]);
  let [service] = await jobs.checkServices(skills);
  assert.deepEqual(service, { name: 'kiritts', usedBy, status: 'needs-auth', note: '', ok: false });
  assert.deepEqual(
    asked().map((call) => [call.args.slice(-3), call.cwd, call.passedOn]).sort((a, b) => a[1].localeCompare(b[1])),
    [
      [['mcp', 'get', 'kiritts'], books, []],
      [['mcp', 'get', 'kiritts'], box.work, []],
    ],
  );
  assert.equal(calls().length, 0); // no job, and no sign-in

  // What it said a moment ago is not asked for again...
  await jobs.checkServices(skills);
  assert.equal(jobs.knownServices(skills)[0].status, 'needs-auth');
  assert.equal(asked().length, 2);
  // ...unless that is what is wanted ("Check again").
  stands({ kiritts: 'connected', 'kiritts@books': 'needs-auth' });
  [service] = await jobs.checkServices(skills, { since: Date.now() });
  assert.equal(service.status, 'needs-auth'); // signed in for one skill only: not ready
  assert.equal(asked().length, 4);
  stands({ kiritts: 'connected' });
  [service] = await jobs.checkServices(skills, { since: Date.now() });
  assert.deepEqual(service, { name: 'kiritts', usedBy, status: 'ready', note: '', ok: false });

  // The other things Claude Code may say about it.
  for (const [said, status] of [['failed', 'failed'], ['disabled', 'disabled'], ['missing', 'missing'], ['something new', 'unknown']]) {
    stands({ kiritts: said });
    assert.equal((await jobs.checkServices(skills, { since: Date.now() }))[0].status, status);
  }
  // Skills that work with no service, or that are not on this computer: nothing to show.
  assert.deepEqual(await jobs.checkServices(skills.slice(2)), []);
  assert.throws(() => jobs.signInService('other', skills), /No skill on this computer works with a service of that name/);
});

test('Sign in in Settings runs Claude Code’s own sign-in with no job waiting, and then shows what Claude Code says', async () => {
  const skills = [{ ...box.skill, uses: ['kiritts'] }];
  const jobs = manager();
  let told = 0;
  jobs.on('services', () => told++);
  plan([{ login: { sleep: 600, signsIn: true } }, { servers: SIGNED_IN, result: { status: 'done', say: 'Ready.' } }]);
  assert.equal((await jobs.checkServices(skills))[0].status, 'needs-auth');

  jobs.signInService('kiritts', skills);
  // The row says what to do, also if no page opens: the one thing the app cannot see.
  const whatToDo = `The kiritts sign-in page opens in your browser: approve there. If no page opens, press Cancel sign-in, then open a terminal in the folder ${box.work} and run: claude mcp login kiritts`;
  assert.deepEqual(jobs.knownServices(skills), [{ name: 'kiritts', usedBy: ['Short science video'], status: 'signing-in', note: whatToDo, ok: false }]);
  assert.equal(jobs.busy, true); // the app waits for it before it closes
  assert.ok(told >= 1, 'whoever shows the services is told that one is being signed in');
  // While it is open there is no second one, and no job starts.
  assert.throws(() => jobs.signInService('kiritts', skills), /already open/);
  assert.throws(() => jobs.start(skills[0], { request: 'one' }), /A sign-in to kiritts is open: .* or cancelled in Settings\./);
  assert.equal(jobs.list().length, 0);

  // The user approves in the browser. Claude Code is asked how the service stands now, and that is shown.
  const before = asked().length;
  const service = await row(jobs, skills, (item) => item.status === 'ready');
  assert.deepEqual(service, { name: 'kiritts', usedBy: ['Short science video'], status: 'ready', note: 'Signed in to kiritts.', ok: true });
  assert.equal(asked().length, before + 1);
  assert.equal(jobs.busy, false);
  const [login] = calls();
  assert.deepEqual(login.args.slice(-3), ['mcp', 'login', 'kiritts']);
  assert.equal(login.cwd, box.work); // in the skill's folder, where that connection is set up
  assert.deepEqual(login.passedOn, []); // without the app's API keys, like a job
  if (process.platform === 'win32') assert.equal(login.terminal, true, 'the sign-in is given a terminal: without one Claude Code gives up');

  // No job was started by it. One that is asked for now simply works.
  assert.equal(jobs.list().length, 0);
  jobs.start(skills[0], { request: 'one' });
  assert.equal((await isDone(jobs, 'j1')).say, 'Ready.');
});

test('a sign-in from Settings that does not go through says so, with what to try; one that is cancelled says nothing', async () => {
  const skills = [{ ...box.skill, uses: ['kiritts'] }];
  const jobs = manager({ signInMs: 3000 });
  const says = (words) => row(jobs, skills, (item) => words.test(item.note));
  await jobs.checkServices(skills);
  plan([{ login: { exit: 1 } }, { login: {} }, { login: { hang: true } }]);

  // The user said no on the service's page, say.
  jobs.signInService('kiritts', skills);
  let service = await says(/did not go through/);
  assert.deepEqual([service.status, service.ok], ['needs-auth', false]);
  assert.equal(
    service.note,
    `The sign-in to kiritts did not go through. Press Sign in to try again. If it keeps failing, open a terminal in the folder ${box.work} and run: claude mcp login kiritts`,
  );

  // Claude Code says this one went through, and still the service is not signed in.
  jobs.signInService('kiritts', skills);
  assert.match(jobs.knownServices(skills)[0].note, /^The kiritts sign-in page opens in your browser/); // what the last one came to is no longer said
  service = await says(/The sign-in ended, but/);
  assert.equal(
    service.note,
    `The sign-in ended, but Claude Code still does not list kiritts as signed in. Press Sign in to try once more, or open a terminal in the folder ${box.work} and run: claude mcp login kiritts`,
  );

  // Cancelled: it ends, and Settings is as it was, with nothing to say.
  jobs.signInService('kiritts', skills);
  const login = await waitUntil(() => calls()[2]);
  assert.ok(alive(login.pid));
  assert.throws(() => jobs.cancelServiceSignIn('other'), /No sign-in to that service is open/);
  await jobs.cancelServiceSignIn('kiritts');
  await waitUntil(() => !alive(login.pid), 10_000);
  assert.equal(jobs.busy, false);
  [service] = await jobs.checkServices(skills);
  assert.deepEqual([service.status, service.note], ['needs-auth', '']);
  assert.throws(() => jobs.cancelServiceSignIn('kiritts'), /No sign-in to that service is open/);

  // Never approved: it is closed after a while, so that the next press starts afresh.
  jobs.signInService('kiritts', skills);
  service = await says(/not approved in time/);
  assert.equal(
    service.note,
    `The sign-in to kiritts was not approved in time, so it was closed. Press Sign in to try again. If no page opened in your browser, open a terminal in the folder ${box.work} and run: claude mcp login kiritts`,
  );
  assert.equal(jobs.busy, false);

  // Closing the app ends one that is open.
  const count = calls().length;
  jobs.signInService('kiritts', skills);
  const last = await waitUntil(() => calls()[count]);
  await jobs.dispose();
  assert.equal(jobs.busy, false);
  await waitUntil(() => !alive(last.pid), 10_000);
});

test('a service that two skills use in two folders is signed in where it is needed, and Settings says so if one is left', async () => {
  const books = path.join(box.dir, 'books');
  mkdirSync(books);
  const skills = [
    { ...box.skill, uses: ['kiritts'] },
    { ...box.skill, name: 'ebook', title: 'Ebook (book video)', folder: books, uses: ['kiritts'] },
  ];
  const jobs = manager();
  plan([{ login: { signsIn: 'here' } }]); // a sign-in that counts only in the folder it was done in

  // Signed in for the videos, not for the books: the sign-in runs in the books' folder.
  stands({ kiritts: 'connected', 'kiritts@books': 'needs-auth' });
  assert.equal((await jobs.checkServices(skills))[0].status, 'needs-auth');
  jobs.signInService('kiritts', skills);
  let service = await row(jobs, skills, (item) => item.status === 'ready');
  assert.deepEqual([service.note, service.ok], ['Signed in to kiritts.', true]);
  assert.equal(calls()[0].cwd, books);

  // Signed in nowhere: after the first sign-in one folder is left, and the next press is for that one.
  stands({ kiritts: 'needs-auth' });
  [service] = await jobs.checkServices(skills, { since: Date.now() });
  assert.deepEqual([service.status, service.note], ['needs-auth', '']); // "Signed in" is no longer said: it is not true any more
  jobs.signInService('kiritts', skills);
  service = await row(jobs, skills, (item) => /still needs it/.test(item.note));
  assert.deepEqual([service.status, service.ok], ['needs-auth', false]);
  assert.equal(service.note, 'Signed in to kiritts for Short science video. Ebook (book video) still needs it: press Sign in again.');
  jobs.signInService('kiritts', skills);
  service = await row(jobs, skills, (item) => item.status === 'ready');
  assert.equal(service.note, 'Signed in to kiritts.');
  assert.deepEqual(calls().map((call) => call.cwd), [books, box.work, books]);
});

test('a sign-in from Settings and the jobs keep out of each other’s way', async () => {
  const skill = { ...box.skill, uses: ['kiritts'] };
  const skills = [skill];
  const jobs = manager();
  plan([{ servers: SIGNED_IN, hang: true }, NEEDS_SIGN_IN, { login: { hang: true } }]);

  // While a job works with the service, signing in again has to wait.
  jobs.start(skill, { request: 'one' });
  await waitUntil(() => calls()[0]);
  assert.throws(() => jobs.signInService('kiritts', skills), /The job j1, Short science video, is working with kiritts right now/);
  await jobs.stop('j1');

  // A job that the sign-in stopped has the button on its card, and Settings has one too. One sign-in at a time.
  jobs.start(skill, { request: 'two' });
  const failed = await ended(jobs, 'j2');
  assert.equal(failed.signIn, 'kiritts');
  jobs.signInService('kiritts', skills);
  await waitUntil(() => calls()[2]);
  assert.throws(() => jobs.signIn('j2'), /A sign-in to kiritts is open/);
  await jobs.cancelServiceSignIn('kiritts');

  // Opened on the card instead, Settings shows it, and can close it: the card is then as it was.
  jobs.signIn('j2');
  assert.equal(jobs.knownServices(skills)[0].status, 'signing-in');
  assert.ok(jobs.knownServices(skills)[0].note.endsWith(`open a terminal in the folder ${box.work} and run: claude mcp login kiritts`));
  assert.throws(() => jobs.signInService('kiritts', skills), /already open/);
  await jobs.cancelServiceSignIn('kiritts');
  const job = jobs.list().find((item) => item.id === 'j2');
  assert.deepEqual([job.status, job.signIn, job.signingIn, job.error], ['failed', 'kiritts', false, failed.error]);
  assert.equal(jobs.busy, false);
});

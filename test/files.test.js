// Files the assistant makes: finding their ids in Claude's replies, and
// keeping the files on this computer.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { FileStore, FileTooLargeError, MAX_FILE_BYTES, fileUrl, isFileId, safeFileName } from '../server/files.js';
import Anthropic from '@anthropic-ai/sdk';
import { ClaudeConversation, buildSystemPrompt, describeFileError, isFileGone, outputFileIds } from '../server/claude.js';

/** Runs `body` with a store in a data folder of its own that doesn't exist yet. */
async function withStore(body) {
  const root = await mkdtemp(path.join(os.tmpdir(), 's2s-files-'));
  const dataDir = path.join(root, 'data');
  try {
    await body(new FileStore(dataDir), dataDir);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * What is in the store's folder. On Windows, antivirus now and then leaves a
 * short-lived "NAME.tmp" beside a file it is checking; that is not the store's.
 * (The store's own unfinished downloads end in ".part".)
 */
const kept = (dataDir) =>
  readdirSync(path.join(dataDir, 'files'))
    .filter((name) => !/\.tmp$/i.test(name))
    .sort();

const opens = (name, text, extra = {}) => {
  const open = async () => {
    open.calls++;
    return { name, type: 'text/plain', size: Buffer.byteLength(text), body: Readable.from([Buffer.from(text)]), ...extra };
  };
  open.calls = 0;
  return open;
};

test('file ids are read from the results of Claude’s code tools, and nowhere else', () => {
  // The blocks the real API returned when Claude made a Word file.
  const reply = [
    { type: 'thinking', thinking: '', signature: 'sig' },
    { type: 'server_tool_use', id: 'srvtoolu_01', name: 'code_execution', caller: { type: 'direct' }, input: { code: 'file_id = "file_fake"' } },
    {
      type: 'code_execution_tool_result',
      tool_use_id: 'srvtoolu_01',
      content: {
        type: 'code_execution_result',
        stdout: '',
        stderr: '',
        return_code: 0,
        content: [{ type: 'code_execution_output', file_id: 'file_015SFSz4kobtDjnmF6VxV2s3' }],
        abort_reason: null,
      },
    },
    { type: 'text', text: 'Done.' },
  ];
  assert.deepEqual(outputFileIds(reply), ['file_015SFSz4kobtDjnmF6VxV2s3']);

  // The shell tool reports files the same way; a file is listed once.
  const bash = {
    type: 'bash_code_execution_tool_result',
    tool_use_id: 'srvtoolu_02',
    content: {
      type: 'bash_code_execution_result',
      stdout: 'report.pdf',
      stderr: '',
      return_code: 0,
      content: [
        { type: 'bash_code_execution_output', file_id: 'file_b1' },
        { type: 'bash_code_execution_output', file_id: 'file_b2' },
        { type: 'bash_code_execution_output', file_id: 'file_b1' },
      ],
    },
  };
  assert.deepEqual(outputFileIds([...reply, bash]), ['file_015SFSz4kobtDjnmF6VxV2s3', 'file_b1', 'file_b2']);

  // Not a tool result: an uploaded file, a tool's input, plain text, a failed call.
  assert.deepEqual(
    outputFileIds([
      { type: 'container_upload', file_id: 'file_upload' },
      { type: 'document', source: { type: 'file', file_id: 'file_doc' } },
      { type: 'server_tool_use', id: 'x', name: 'code_execution', input: { file_id: 'file_input' } },
      { type: 'text', text: 'file_id: file_text' },
      { type: 'code_execution_tool_result', tool_use_id: 'x', content: { type: 'code_execution_tool_result_error', error_code: 'unavailable' } },
      { type: 'web_search_tool_result', tool_use_id: 'y', content: [] },
    ]),
    [],
  );
  assert.deepEqual(outputFileIds('just text'), []);
  assert.deepEqual(outputFileIds(undefined), []);
});

test('file names are made safe for any system, and stay readable', () => {
  assert.equal(safeFileName('rueng_khmoch.docx'), 'rueng_khmoch.docx');
  assert.equal(safeFileName('របាយការណ៍ ខែធ្នូ.docx'), 'របាយការណ៍ ខែធ្នូ.docx');
  assert.equal(safeFileName('  My  Report .pdf  '), 'My Report .pdf');
  // Nothing in a name can leave the folder.
  assert.equal(safeFileName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeFileName('..\\..\\windows\\system32\\x.dll'), '_.._windows_system32_x.dll');
  assert.equal(safeFileName('C:\\Users\\me\\x.txt'), 'C__Users_me_x.txt');
  assert.equal(safeFileName('..'), 'file');
  assert.equal(safeFileName('.hidden'), 'hidden');
  // Characters and names Windows refuses.
  assert.equal(safeFileName('a<b>c:d"e|f?g*h.txt'), 'a_b_c_d_e_f_g_h.txt');
  assert.equal(safeFileName('line\nbreak\u0000.txt'), 'line_break_.txt');
  assert.equal(safeFileName('CON.txt'), '_CON.txt');
  assert.equal(safeFileName('nul'), '_nul');
  assert.equal(safeFileName('con.tar.gz'), '_con.tar.gz');
  assert.equal(safeFileName('aux .txt'), '_aux .txt');
  assert.equal(safeFileName('console.txt'), 'console.txt');
  assert.equal(safeFileName('report.'), 'report');
  // Direction marks that would disguise the extension are dropped.
  assert.equal(safeFileName('invoice\u202Excod.exe'), 'invoicexcod.exe');
  // Empty, missing or huge names.
  assert.equal(safeFileName(''), 'file');
  assert.equal(safeFileName(undefined), 'file');
  assert.equal(safeFileName('   ', 'unnamed'), 'unnamed');
  const long = safeFileName(`${'ក'.repeat(400)}.docx`);
  assert.equal([...long].length, 120);
  assert.ok(long.endsWith('.docx'));

  for (const name of ['../x', 'a/b', 'a\\b', '..', '.', '']) {
    const safe = safeFileName(name);
    assert.equal(path.basename(safe), safe);
    assert.ok(!safe.startsWith('.'));
  }

  // A safe name stays as it is, whatever it was made from. (The store relies on
  // this when it reads its list back.)
  const awkward = [
    'rueng_khmoch.docx',
    '  .. ./a\\b:c*?.TXT. . ',
    'e\u200e\u0301.txt',
    'x'.repeat(119) + ' y',
    `${'a'.repeat(110)}.${'b'.repeat(40)}`,
    `con.${'b'.repeat(150)}`,
    `${'ក'.repeat(130)}.docx`,
    `${'word '.repeat(40)}.pptx`,
    'tab\tand\nnewline .pdf',
    'trailing dots... ',
    'COM1',
    'LPT¹.txt',
    '.',
    '',
  ];
  for (const name of awkward) {
    const safe = safeFileName(name);
    assert.equal(safeFileName(safe), safe, `${JSON.stringify(name)} settles in one step`);
    assert.ok([...safe].length <= 120 && safe.length > 0);
    assert.doesNotMatch(safe, /^[. ]|[. ]$|[\u0000-\u001f<>:"/\\|?*]|\s\s/);
  }

  assert.ok(isFileId('file_015SFSz4kobtDjnmF6VxV2s3'));
  for (const id of ['', '..', 'a/b', 'a b', 'file_1?x', undefined, 42]) assert.equal(isFileId(id), false);
  assert.equal(fileUrl({ id: 'file_1', name: 'របាយ ការណ៍.docx' }), `/files/file_1/${encodeURIComponent('របាយ ការណ៍.docx')}`);
});

test('a file is fetched once, kept under its own name, and found again after a restart', async () => {
  await withStore(async (store, dataDir) => {
    assert.equal(await store.get('file_1'), null);
    assert.deepEqual(await store.list(), []);

    const open = opens('story.txt', 'once upon a time');
    const [a, b] = await Promise.all([store.save('file_1', open), store.save('file_1', open)]);
    assert.equal(open.calls, 1, 'asked for at the same time, fetched once');
    assert.equal(a, b);
    assert.deepEqual({ ...a, at: 0 }, { id: 'file_1', name: 'story.txt', size: 16, type: 'text/plain', at: 0 });
    assert.equal(readFileSync(store.pathOf(a), 'utf8'), 'once upon a time');
    assert.equal(store.pathOf(a), path.join(dataDir, 'files', 'story.txt'));
    assert.deepEqual(kept(dataDir), ['story.txt'], 'no temporary file is left behind');

    await store.save('file_1', open);
    assert.equal(open.calls, 1, 'here already: not fetched again');

    // Another store on the same folder (the app restarted) knows the file.
    const later = new FileStore(dataDir);
    assert.deepEqual(await later.get('file_1'), a);
    assert.deepEqual(await later.list(), [a]);

    // Edited where it lies (opened from the folder and saved): its size is the real one.
    writeFileSync(store.pathOf(a), 'once upon a time, and then some');
    assert.deepEqual(await later.get('file_1'), { ...a, size: 31 });
    writeFileSync(store.pathOf(a), 'once upon a time');

    // If someone deleted the file itself, it is fetched again under the same name.
    await rm(store.pathOf(a));
    assert.equal(await later.get('file_1'), null);
    const again = opens('story.txt', 'once upon a time');
    assert.equal((await later.save('file_1', again)).name, 'story.txt');
    assert.equal(again.calls, 1);
  });
});

test('two files never share a name, and a file in the folder is never overwritten', async () => {
  await withStore(async (store, dataDir) => {
    mkdirSync(path.join(dataDir, 'files'), { recursive: true });
    writeFileSync(path.join(dataDir, 'files', 'notes.txt'), 'the user put this here');

    const saved = await Promise.all([
      store.save('file_a', opens('Report.docx', 'first')),
      store.save('file_b', opens('report.docx', 'second')), // the same name on Windows and macOS
      store.save('file_c', opens('notes.txt', 'third')),
      store.save('file_d', opens('../../outside.txt', 'fourth')),
    ]);
    const names = saved.map((entry) => entry.name);
    assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 4);
    assert.ok(names.includes('notes (2).txt'));
    assert.ok(names.some((name) => / \(2\)\.docx$/.test(name)));
    assert.equal(names[3], '_.._outside.txt');
    assert.equal(readFileSync(path.join(dataDir, 'files', 'notes.txt'), 'utf8'), 'the user put this here');
    assert.equal(existsSync(path.join(dataDir, '..', 'outside.txt')), false);
    for (const entry of saved) assert.equal(path.dirname(store.pathOf(entry)), path.join(dataDir, 'files'));

    // A name that is already as long as a name may be still gets its number,
    // and the store finds the file again after a restart.
    const long = `${'n'.repeat(140)}.docx`;
    const first = await store.save('file_long1', opens(long, 'one'));
    const second = await store.save('file_long2', opens(long, 'two'));
    assert.equal([...first.name].length, 120);
    assert.equal([...second.name].length, 120);
    assert.ok(second.name.endsWith(' (2).docx'));
    assert.equal(readFileSync(store.pathOf(second), 'utf8'), 'two');
    assert.deepEqual(await new FileStore(dataDir).get('file_long2'), second);
    await rm(store.pathOf(first));
    await rm(store.pathOf(second));

    // Clearing removes what the store kept, and leaves the user's own file.
    const { removed, left } = await store.clear();
    assert.deepEqual(left, []);
    assert.deepEqual(
      removed.map((entry) => entry.id).sort(),
      ['file_a', 'file_b', 'file_c', 'file_d', 'file_long1', 'file_long2'],
    );
    assert.deepEqual(kept(dataDir), ['notes.txt']);
    assert.equal(existsSync(path.join(dataDir, 'files.json')), false);
    assert.equal(await store.get('file_a'), null);
    assert.deepEqual(await store.list(), []);

    // A file that cannot be deleted is reported, not passed over in silence.
    // (Here: something that is not a file took its place.)
    const stuck = await store.save('file_stuck', opens('stuck.txt', 'x'));
    await store.save('file_fine', opens('fine.txt', 'y'));
    await rm(store.pathOf(stuck));
    mkdirSync(store.pathOf(stuck));
    const again = await store.clear();
    assert.deepEqual(again.removed.map((entry) => entry.id).sort(), ['file_fine', 'file_stuck']);
    assert.deepEqual(again.left.map((entry) => entry.name), ['stuck.txt']);
    assert.deepEqual(kept(dataDir), ['notes.txt', 'stuck.txt']);
  });
});

test('a failed or oversized download leaves nothing behind, and can be tried again', async () => {
  await withStore(async (store, dataDir) => {
    const broken = async () => ({
      name: 'half.bin',
      type: 'application/octet-stream',
      size: 10,
      body: Readable.from(
        (async function* () {
          yield Buffer.from('half');
          throw new Error('connection lost');
        })(),
      ),
    });
    await assert.rejects(store.save('file_1', broken), /connection lost/);
    assert.equal(await store.get('file_1'), null);
    assert.deepEqual(kept(dataDir), []);
    assert.equal((await store.save('file_1', opens('half.bin', 'whole'))).size, 5);

    // Too large by what the API says about it: not even started.
    const huge = opens('huge.bin', 'x', { size: MAX_FILE_BYTES + 1 });
    await assert.rejects(store.save('file_2', huge), FileTooLargeError);
    assert.equal(await store.get('file_2'), null);

    await assert.rejects(store.save('../escape', opens('x.txt', 'x')), /Not a file id/);
    await assert.rejects(
      store.save('file_3', async () => {
        throw new Error('not found');
      }),
      /not found/,
    );

    // A download that finishes after everything was cleared is dropped.
    let release;
    const slow = async () => {
      await new Promise((resolve) => (release = resolve));
      return { name: 'late.txt', type: 'text/plain', size: 4, body: Readable.from([Buffer.from('late')]) };
    };
    const pending = store.save('file_4', slow);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.clear();
    release();
    await assert.rejects(pending, /cleared/);
    assert.equal(await store.get('file_4'), null);
    assert.equal(existsSync(path.join(dataDir, 'files', 'late.txt')), false);
  });
});

test('a damaged or edited index cannot point outside the folder', async () => {
  await withStore(async (store, dataDir) => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, 'secret.txt'), 'not a stored file');
    writeFileSync(
      path.join(dataDir, 'files.json'),
      JSON.stringify([
        { id: 'file_up', name: '../secret.txt', size: 1, type: 'text/plain', at: 1 },
        { id: '../x', name: 'x.txt', size: 1, type: 'text/plain', at: 1 },
        null,
      ]),
    );
    assert.equal(await store.get('file_up'), null);
    assert.deepEqual(await store.list(), []);

    writeFileSync(path.join(dataDir, 'files.json'), '{ not json');
    const fresh = new FileStore(dataDir);
    assert.equal(await fresh.get('file_up'), null);
    assert.equal((await fresh.save('file_ok', opens('ok.txt', 'fine'))).name, 'ok.txt');
  });
});

test('Claude is told about files, and gets the code tool by name only without web search', () => {
  const now = new Date('2026-12-17T03:00:00Z');
  const withFiles = buildSystemPrompt({ name: 'Kiri', webSearch: true, files: true, now });
  assert.match(withFiles, /OUTPUT_DIR/);
  assert.match(withFiles, /download button/);
  assert.match(withFiles, /do not read its contents aloud/);
  assert.doesNotMatch(buildSystemPrompt({ name: 'Kiri', webSearch: true, now }), /OUTPUT_DIR/);

  const chat = (opts) => new ClaudeConversation({ apiKey: 'k', maxTokens: 10, system: '', model: 'claude-opus-5-5', ...opts });
  // The current web search brings the sandbox with it (and makes running code free).
  assert.deepEqual(
    chat({ webSearch: true, files: true }).tools.map((tool) => tool.type),
    ['web_search_20260318'],
  );
  assert.deepEqual(chat({ webSearch: false, files: true }).tools, [{ type: 'code_execution_20260521', name: 'code_execution' }]);
  assert.deepEqual(chat({ webSearch: false, files: false }).tools, []);
  assert.deepEqual(chat({ webSearch: false, files: true, model: 'claude-haiku-4-5' }).tools, []);
});

test('an interruption note says when a file had already reached the screen', () => {
  const chat = new ClaudeConversation({ apiKey: 'k', maxTokens: 10, system: '', model: 'claude-opus-5-5' });
  chat.noteInterruption('', { files: 1 });
  assert.equal(
    chat.pendingNote,
    "[Voice system note: the user interrupted before hearing your previous reply. The file you had just made is on the user's screen, ready to download.]",
  );
  chat.noteInterruption('One moment.', { files: 2 });
  assert.equal(
    chat.pendingNote,
    "[Voice system note: the user interrupted your previous reply. They heard it only up to: \"One moment.\" The 2 files you had just made are on the user's screen, ready to download.]",
  );
  chat.noteInterruption('One moment.');
  assert.equal(
    chat.pendingNote,
    '[Voice system note: the user interrupted your previous reply. They heard it only up to: "One moment."]',
  );

  // A reply that failed after making files: the same, in other words.
  chat.noteFailure({ files: 0 });
  assert.match(chat.pendingNote, /the user interrupted/, 'nothing to tell: the note stays as it was');
  chat.noteFailure({ files: 1 });
  assert.equal(
    chat.pendingNote,
    "[Voice system note: your previous reply stopped because of an error. The file you had just made is on the user's screen, ready to download.]",
  );
});

test('a file that could not be fetched is explained in plain words', () => {
  assert.equal(describeFileError(new FileTooLargeError('huge.bin')), '"huge.bin" is larger than 200 MB, so it was not fetched.');
  assert.equal(
    describeFileError(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', syscall: 'open' })),
    'The file could not be saved on this computer: EACCES: permission denied',
  );
  assert.equal(describeFileError(new DOMException('The operation timed out', 'TimeoutError')), 'The download took too long.');
  assert.equal(describeFileError(new TypeError('terminated')), 'The download failed: terminated');

  const apiError = (status, type, message) =>
    Anthropic.APIError.generate(status, { type: 'error', error: { type, message } }, message, new Headers());
  const missing = apiError(404, 'not_found_error', 'File not found');
  const notOurs = apiError(400, 'invalid_request_error', 'This file is not downloadable.');
  const busy = apiError(529, 'overloaded_error', 'Overloaded');
  const badKey = apiError(401, 'authentication_error', 'invalid x-api-key');
  assert.equal(describeFileError(missing), 'Anthropic no longer has that file.');
  assert.equal(describeFileError(notOurs), 'Anthropic would not hand the file over: This file is not downloadable.');
  assert.equal(describeFileError(busy), 'Claude is overloaded at the moment. Try again in a few seconds.');
  assert.match(describeFileError(badKey), /rejected the API key/);

  // Only when asking again cannot help does the app stop asking.
  assert.deepEqual(
    [missing, notOurs, new FileTooLargeError('huge.bin')].map(isFileGone),
    [true, true, true],
  );
  assert.deepEqual(
    [busy, badKey, apiError(403, 'permission_error', 'no'), new TypeError('terminated'), new Error('disk full')].map(isFileGone),
    [false, false, false, false, false],
  );
});

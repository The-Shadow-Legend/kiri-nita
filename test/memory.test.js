import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MAX_NOTES_CHARS, MemoryStore, RECORD_VERSION, keyFingerprint } from '../server/memory.js';
import { parseNotes, transcriptText } from '../server/notes.js';

/** Runs `body` with a store in a folder of its own that doesn't exist yet. */
async function withStore(body) {
  const root = await mkdtemp(path.join(os.tmpdir(), 's2s-memory-'));
  const dir = path.join(root, 'data');
  try {
    await body(new MemoryStore(dir), dir);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * What is in a folder. A virus scanner now and then leaves a short-lived
 * "NAME.tmp" beside a file it is checking, which is not the store's. The
 * store's own drafts end in ".<process id>.tmp", and those do count.
 */
const filesIn = (dir) => readdirSync(dir).filter((name) => !/\.tmp$/i.test(name) || /\.\d+\.tmp$/.test(name));

const record = (extra = {}) => ({
  version: RECORD_VERSION,
  id: 'conversation-1',
  model: 'claude-opus-5-5',
  keyId: 'abc',
  claude: { system: 'You are Kiri.', tools: [], messages: [{ role: 'user', content: 'សួស្តី' }] },
  transcript: [{ role: 'user', text: 'សួស្តី' }],
  ...extra,
});

test('a conversation is saved and read back, and the folder is created when needed', async () => {
  await withStore(async (store, dir) => {
    assert.equal(await store.loadConversation(), null);
    assert.equal(existsSync(dir), false, 'reading creates nothing');
    await store.saveConversation(record());
    assert.deepEqual(await store.loadConversation(), record());
    assert.deepEqual(filesIn(dir), ['conversation.json'], 'no temporary file is left behind');
    await store.clearConversation();
    assert.equal(await store.loadConversation(), null);
    await store.clearConversation(); // clearing nothing is fine
  });
});

test('saves are written in order, each as it was when it was requested', async () => {
  await withStore(async (store) => {
    const live = record({ transcript: [] });
    const saves = [];
    for (let i = 1; i <= 25; i++) {
      live.transcript.push({ role: 'user', text: `message ${i}` });
      saves.push(store.saveConversation(live)); // not awaited: turns can end faster than the disk
    }
    live.transcript.push({ role: 'user', text: 'said after the last save' });
    await Promise.all(saves);
    const saved = await store.loadConversation();
    assert.equal(saved.transcript.length, 25);
    assert.equal(saved.transcript.at(-1).text, 'message 25');
  });
});

test('a file that cannot be read is set aside, not overwritten', async () => {
  await withStore(async (store, dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'conversation.json'), '{"version": 1, "claude": {"messages": [');
    assert.equal(await store.loadConversation(), null);
    const [kept] = filesIn(dir);
    assert.match(kept, /^conversation\.json\.unreadable-\d+$/);
    assert.match(readFileSync(path.join(dir, kept), 'utf8'), /"messages": \[$/);

    // The same goes for a file from a format this version doesn't know.
    await store.saveConversation(record({ version: 99 }));
    assert.equal(await store.loadConversation(), null);
    assert.equal(readdirSync(dir).filter((name) => name.includes('unreadable')).length, 2);
  });
});

test('notes are trimmed, capped, and removed when emptied', async () => {
  await withStore(async (store, dir) => {
    assert.equal(await store.loadNotes(), '');
    await store.saveNotes('\n  - The user is called Dara.\n- Dara speaks Khmer.  \n\n');
    assert.equal(await store.loadNotes(), '- The user is called Dara.\n- Dara speaks Khmer.');
    assert.equal(readFileSync(path.join(dir, 'notes.md'), 'utf8'), '- The user is called Dara.\n- Dara speaks Khmer.\n');
    await store.saveNotes('x'.repeat(MAX_NOTES_CHARS + 500));
    assert.equal((await store.loadNotes()).length, MAX_NOTES_CHARS);
    await store.saveNotes('   ');
    assert.equal(existsSync(path.join(dir, 'notes.md')), false);
    assert.equal(await store.loadNotes(), '');
  });
});

test('notes updates run one at a time, each from the notes the one before left', async () => {
  await withStore(async (store) => {
    await store.saveNotes('- one');
    const seen = [];
    const slow = store.updateNotes(async (notes) => {
      seen.push(notes);
      await new Promise((resolve) => setTimeout(resolve, 40));
      return `${notes}\n- two`;
    });
    assert.ok(store.notesJob, 'others can wait for the update in progress');
    const second = store.updateNotes(async (notes) => {
      seen.push(notes);
      return `${notes}\n- three`;
    });
    const keep = store.updateNotes(async () => null); // null keeps the notes as they are
    await Promise.all([slow, second, keep]);
    await store.notesJob;
    assert.deepEqual(seen, ['- one', '- one\n- two']);
    assert.equal(await store.loadNotes(), '- one\n- two\n- three');
    assert.equal(store.notesJob, null);

    // A failed update reports its error, leaves the notes alone, and doesn't block the next one.
    await assert.rejects(
      store.updateNotes(async () => {
        throw new Error('Claude is overloaded');
      }),
      /overloaded/,
    );
    await store.notesJob;
    await store.updateNotes(async (notes) => `${notes}\n- four`);
    assert.equal(await store.loadNotes(), '- one\n- two\n- three\n- four');
  });
});

test('forgetting deletes everything, including work that was still in progress', async () => {
  await withStore(async (store, dir) => {
    await store.saveConversation(record());
    await store.saveNotes('- something private');

    let finish;
    const update = store.updateNotes(
      () =>
        new Promise((resolve) => {
          finish = () => resolve('- written after the user asked to forget');
        }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20)); // the update is now waiting for "Claude"
    const lateSave = store.saveConversation(record({ id: 'saved-while-forgetting' }));
    const forgot = store.forget();
    finish();
    await Promise.all([update, lateSave, forgot, store.notesJob]);

    assert.equal(await store.loadConversation(), null);
    assert.equal(await store.loadNotes(), '');
    assert.deepEqual(filesIn(dir), []);

    // Memory works again afterwards.
    await store.saveNotes('- a fresh start');
    assert.equal(await store.loadNotes(), '- a fresh start');
  });
});

test('a conversation as an older version of the app stored it is put aside, and goes when the conversation does', async () => {
  await withStore(async (store, dir) => {
    const old = record({ claude: { system: 'You are kiritalk.', tools: [], messages: [{ role: 'user', content: 'hello' }] } });
    await store.saveConversation(old);
    // The app carries it over: the stored one is put aside, then the new form is saved. Neither is awaited.
    const kept = store.keepBefore(old);
    old.transcript.push({ role: 'user', text: 'said after the copy was asked for' });
    const saved = store.saveConversation(record({ claude: { system: 'You are Kiri.', setup: 'abc', tools: [], messages: [] } }));
    await Promise.all([kept, saved]);
    assert.deepEqual(filesIn(dir).sort(), ['conversation.before-update.json', 'conversation.json']);
    const copy = JSON.parse(readFileSync(path.join(dir, 'conversation.before-update.json'), 'utf8'));
    assert.equal(copy.claude.system, 'You are kiritalk.');
    assert.equal(copy.transcript.length, 1, 'as it was when the copy was asked for');
    assert.equal((await store.loadConversation()).claude.setup, 'abc');

    // A new conversation: the copy goes with the conversation it belongs to.
    await store.clearConversation();
    assert.deepEqual(filesIn(dir), []);

    // "Forget everything" deletes it too, also a copy that was still on its way.
    await store.keepBefore(old);
    assert.deepEqual(filesIn(dir), ['conversation.before-update.json']);
    const late = store.keepBefore(old);
    await Promise.all([late, store.forget()]);
    assert.deepEqual(filesIn(dir), []);
  });
});

test('the tab that claimed last owns the saved conversation', async () => {
  await withStore(async (store) => {
    const taken = [];
    const first = { onMemoryTaken: () => taken.push('first') };
    const second = { onMemoryTaken: () => taken.push('second') };
    store.claim(first);
    store.claim(first); // claiming again tells nobody
    assert.equal(store.ownedBy(first), true);
    store.claim(second);
    assert.deepEqual(taken, ['first']);
    assert.equal(store.ownedBy(first), false);
    assert.equal(store.ownedBy(second), true);
    store.release(first); // a tab that lost it can't give it away
    assert.equal(store.ownedBy(second), true);
    store.release(second);
    assert.equal(store.ownedBy(second), false);
    store.claim(first);
    assert.deepEqual(taken, ['first'], 'nobody to tell after a release');
  });
});

test('a key fingerprint identifies the key without containing it', () => {
  const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
  const print = keyFingerprint(key);
  assert.match(print, /^[0-9a-f]{16}$/);
  assert.equal(print, keyFingerprint(key));
  assert.notEqual(print, keyFingerprint(`${key}0`));
  assert.ok(!print.includes('sk-ant') && !key.includes(print));
  assert.equal(keyFingerprint(''), 'default');
  assert.equal(keyFingerprint(undefined), 'default');
});

test('the notes writer reads the newest part of a transcript, in order', () => {
  const transcript = [
    { role: 'user', text: 'First question' },
    { role: 'assistant', text: 'First answer' },
    { role: 'recap' },
    { role: 'user', text: 'តើអ្នកចាំខ្ញុំទេ?' },
    { role: 'assistant', text: 'បាទ ខ្ញុំចាំ។', interrupted: true },
  ];
  assert.equal(
    transcriptText(transcript, 'Kiri'),
    'User: First question\nKiri: First answer\nUser: តើអ្នកចាំខ្ញុំទេ?\nKiri: បាទ ខ្ញុំចាំ។',
  );
  // When it is too long, the oldest lines go first.
  assert.equal(transcriptText(transcript, 'Kiri', 50), 'User: តើអ្នកចាំខ្ញុំទេ?\nKiri: បាទ ខ្ញុំចាំ។');
  assert.equal(transcriptText([], 'Kiri'), '');
  assert.equal(transcriptText([{ role: 'recap' }], 'Kiri'), '');
});

test('notes are taken from inside the tags Claude was asked to use', () => {
  assert.equal(parseNotes('Thinking…\n<notes>\n- Likes tea.\n- Lives in Kampot.\n</notes>\nDone.'), '- Likes tea.\n- Lives in Kampot.');
  assert.equal(parseNotes('<NOTES>- Likes tea.</NOTES>'), '- Likes tea.');
  assert.equal(parseNotes('<notes>\n- Cut off before the closing tag'), '- Cut off before the closing tag');
  assert.equal(parseNotes('  - No tags at all.  '), '- No tags at all.');
  assert.equal(parseNotes('<notes></notes>'), '');
  assert.equal(parseNotes(`<notes>${'x'.repeat(MAX_NOTES_CHARS * 2)}</notes>`).length, MAX_NOTES_CHARS);
});

// Memory on disk. Two files in the data folder:
//
//   conversation.json  the conversation in progress, exactly as it is sent to
//                      Claude, plus a plain transcript for the screen. Saved
//                      after every turn, so it survives reloads and restarts.
//   notes.md           what the assistant keeps about the user when a
//                      conversation ends; every new conversation starts with it.
//
// And, only after an update of the app changed how a conversation is stored:
//
//   conversation.before-update.json
//                      the conversation in progress as the older version left
//                      it, kept until that conversation ends.
//
// Everything stays on this computer. Nothing here knows about Claude or
// KiriTTS: this module only reads and writes.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const RECORD_VERSION = 1;
export const MAX_TRANSCRIPT = 2000; // transcript entries kept with a conversation
export const MAX_NOTES_CHARS = 8000;

/**
 * Identifies an API key without storing it. A stored conversation can only be
 * continued with the key that made it (Claude's thinking is tied to the account).
 */
export function keyFingerprint(apiKey) {
  if (!apiKey) return 'default';
  return createHash('sha256').update(`s2s-key:${apiKey}`).digest('hex').slice(0, 16);
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Replaces `file` in one step, so a crash never leaves half a file behind. */
async function writeAtomic(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, text, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file);
      return;
    } catch (err) {
      // On Windows, antivirus or the search indexer can hold the file for a moment.
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        await rm(temp, { force: true }).catch(() => {});
        throw err;
      }
      await pause(60 * (attempt + 1));
    }
  }
}

export class MemoryStore {
  constructor(dir) {
    this.dir = dir;
    this.conversationFile = path.join(dir, 'conversation.json');
    this.beforeFile = path.join(dir, 'conversation.before-update.json');
    this.notesFile = path.join(dir, 'notes.md');
    this.queue = Promise.resolve(); // disk work runs one step at a time, in order
    this.owner = null; // the browser tab whose conversation is the saved one
    this.notesJob = null; // settles when a running notes update is done; never rejects
    this.epoch = 0; // goes up on forget(), so late results of older work are dropped
  }

  #inOrder(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  // ── which tab owns the saved conversation ──

  /**
   * Makes `owner` the tab that saves. The previous one is told first, while it
   * still owns the conversation, so it can save what it was in the middle of.
   */
  claim(owner) {
    const previous = this.owner;
    if (previous && previous !== owner) previous.onMemoryTaken?.();
    this.owner = owner;
  }

  release(owner) {
    if (this.owner === owner) this.owner = null;
  }

  ownedBy(owner) {
    return this.owner === owner;
  }

  // ── the conversation in progress ──

  /** @returns {Promise<object|null>} the stored conversation, or null if there is none */
  loadConversation() {
    return this.#inOrder(async () => {
      let text;
      try {
        text = await readFile(this.conversationFile, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
      try {
        const record = JSON.parse(text);
        if (record?.version === RECORD_VERSION && record.claude && Array.isArray(record.claude.messages)) return record;
      } catch {
        // fall through
      }
      // Unreadable: set it aside rather than overwrite it, and start fresh.
      await rename(this.conversationFile, `${this.conversationFile}.unreadable-${Date.now()}`).catch(() => {});
      return null;
    });
  }

  saveConversation(record) {
    const text = JSON.stringify(record); // taken now: the record may change before the disk is free
    const epoch = this.epoch;
    return this.#inOrder(async () => {
      if (epoch === this.epoch) await writeAtomic(this.conversationFile, text);
    });
  }

  /**
   * Puts aside a conversation as it was stored, before the app saves it in the
   * form it has after an update. One copy, of the conversation in progress.
   */
  keepBefore(record) {
    const text = JSON.stringify(record);
    const epoch = this.epoch;
    return this.#inOrder(async () => {
      if (epoch === this.epoch) await writeAtomic(this.beforeFile, text);
    });
  }

  clearConversation() {
    return this.#inOrder(async () => {
      await rm(this.conversationFile, { force: true });
      await rm(this.beforeFile, { force: true });
    });
  }

  // ── notes ──

  loadNotes() {
    return this.#inOrder(async () => {
      try {
        return (await readFile(this.notesFile, 'utf8')).trim().slice(0, MAX_NOTES_CHARS);
      } catch (err) {
        if (err.code === 'ENOENT') return '';
        throw err;
      }
    });
  }

  saveNotes(notes) {
    const text = String(notes).trim().slice(0, MAX_NOTES_CHARS);
    const epoch = this.epoch;
    return this.#inOrder(async () => {
      if (epoch !== this.epoch) return;
      if (text) await writeAtomic(this.notesFile, `${text}\n`);
      else await rm(this.notesFile, { force: true });
    });
  }

  /**
   * Rewrites the notes with `write(currentNotes)`, one update at a time.
   * `write` may take a while (it asks Claude); returning null keeps the notes.
   * The returned promise rejects if the update failed.
   */
  updateNotes(write) {
    const epoch = this.epoch;
    const job = (this.notesJob ?? Promise.resolve()).then(async () => {
      if (epoch !== this.epoch) return;
      const next = await write(await this.loadNotes());
      if (typeof next === 'string' && epoch === this.epoch) await this.saveNotes(next);
    });
    const tracked = job
      .catch(() => {})
      .finally(() => {
        if (this.notesJob === tracked) this.notesJob = null;
      });
    this.notesJob = tracked;
    return job;
  }

  /** Deletes the saved conversation and the notes. */
  forget() {
    this.epoch++;
    return this.#inOrder(async () => {
      await rm(this.conversationFile, { force: true });
      await rm(this.beforeFile, { force: true });
      await rm(this.notesFile, { force: true });
    });
  }
}

// Files the assistant makes. When Claude saves a file in its code sandbox, the
// API only returns a file id. This module keeps the file itself on this
// computer, in the data folder:
//
//   files/         the files, under their own names
//   files.json     which file id is which file
//
// The browser downloads them from this server (/files/<id>/<name>), which only
// ever serves what is listed here. Nothing in this module knows about Claude:
// the caller says how to open a file, and this module stores it once.

import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_NAME_CHARS = 120;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Names Windows keeps for devices, whatever the extension.
const RESERVED_RE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

export class FileTooLargeError extends Error {
  constructor(name) {
    super(`"${name}" is larger than ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB, so it was not fetched.`);
    this.name = 'FileTooLargeError';
  }
}

export function isFileId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

/**
 * A name that is safe to use for a file on Windows, macOS and Linux, and
 * cannot leave its folder. The name comes from Claude, so nothing is assumed.
 * A safe name comes back unchanged.
 */
export function safeFileName(raw, fallback = 'file') {
  let name = String(raw ?? '')
    // Direction marks can make "exe.docx" read as "xcod.exe".
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '') // no hidden files, no "..": the name starts with a real character
    .replace(/[. ]+$/, ''); // Windows drops trailing dots and spaces
  if (!name) name = fallback;
  let ext = path.extname(name);
  if ([...ext].length > 16) ext = '';
  let stem = name.slice(0, name.length - ext.length) || fallback;
  // Windows looks at the part before the first dot: "con.tar.gz" is still the console.
  if (RESERVED_RE.test(stem.split('.')[0].trim())) stem = `_${stem}`;
  stem = [...stem].slice(0, MAX_NAME_CHARS - [...ext].length).join('');
  if (!ext) stem = stem.replace(/[. ]+$/, '') || fallback; // cutting it short may have bared a dot or a space
  return `${stem}${ext}`;
}

/** The URL the browser downloads a stored file from. */
export function fileUrl(entry) {
  return `/files/${entry.id}/${encodeURIComponent(entry.name)}`;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Renames a file. On Windows, antivirus or the search indexer can hold a new file for a moment. */
async function moveInto(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      await pause(60 * (attempt + 1));
    }
  }
}

/** Stops a download that turns out bigger than allowed. */
function limitBytes(max, name) {
  let seen = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      seen += chunk.length;
      done(seen > max ? new FileTooLargeError(name) : null, chunk);
    },
  });
}

export class FileStore {
  /** @param {string} dataDir the app's data folder */
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'files');
    this.indexFile = path.join(dataDir, 'files.json');
    this.entries = null; // id -> { id, name, size, type, at }; read from disk on first use
    this.fetching = new Map(); // id -> the save in progress, so a file is fetched once
    this.queue = Promise.resolve(); // naming and index writes, one at a time
    this.epoch = 0; // goes up on clear(), so a download that finishes later is dropped
  }

  #inOrder(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  async #load() {
    if (this.entries) return this.entries;
    const entries = new Map();
    try {
      const list = JSON.parse(await readFile(this.indexFile, 'utf8'));
      for (const entry of Array.isArray(list) ? list : []) {
        // The name is checked again: the index is a file anyone could have edited.
        if (isFileId(entry?.id) && entry.name === safeFileName(entry.name)) entries.set(entry.id, entry);
      }
    } catch {
      // No index yet, or an unreadable one: start empty. Files already in the folder stay there.
    }
    this.entries ??= entries;
    return this.entries;
  }

  async #writeIndex() {
    await mkdir(path.dirname(this.indexFile), { recursive: true });
    const temp = `${this.indexFile}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify([...this.entries.values()], null, 1), 'utf8');
    try {
      await moveInto(temp, this.indexFile);
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      throw err;
    }
  }

  pathOf(entry) {
    return path.join(this.dir, entry.name);
  }

  /**
   * @returns the stored file `{ id, name, size, type, at }`, or null if this
   * computer doesn't have it. `size` is what the file measures now: it may have
   * been edited where it lies.
   */
  async get(id) {
    if (!isFileId(id)) return null;
    const entry = (await this.#load()).get(id);
    if (!entry) return null;
    try {
      const now = await stat(this.pathOf(entry));
      if (!now.isFile()) return null;
      return now.size === entry.size ? entry : { ...entry, size: now.size };
    } catch {
      return null; // listed, but someone deleted the file
    }
  }

  async list() {
    return [...(await this.#load()).values()];
  }

  /**
   * Keeps the file with this id, fetching it with `open()` unless it is here
   * already. `open` resolves to `{ name, type, size, body }`, where `body` is a
   * web or Node stream of the file's bytes.
   */
  save(id, open) {
    if (!isFileId(id)) return Promise.reject(new Error('Not a file id'));
    let job = this.fetching.get(id);
    if (!job) {
      job = this.#save(id, open).finally(() => this.fetching.delete(id));
      this.fetching.set(id, job);
    }
    return job;
  }

  async #save(id, open) {
    const known = await this.get(id);
    if (known) return known;
    const epoch = this.epoch;
    const file = await open();
    const wanted = safeFileName(file.name);
    const body = typeof file.body?.getReader === 'function' ? Readable.fromWeb(file.body) : file.body;
    if (file.size > MAX_FILE_BYTES) {
      body?.destroy?.(); // don't leave the download open
      throw new FileTooLargeError(wanted);
    }

    await mkdir(this.dir, { recursive: true });
    // Starts with a dot, which a stored file's name never does.
    const temp = path.join(this.dir, `.${id}.${process.pid}.part`);
    try {
      if (!body) throw new Error('The file arrived empty.');
      await pipeline(body, limitBytes(MAX_FILE_BYTES, wanted), createWriteStream(temp));
      const { size } = await stat(temp);
      return await this.#inOrder(async () => {
        if (epoch !== this.epoch) throw new Error('The files were cleared while this one was on its way.');
        const entries = await this.#load();
        entries.delete(id); // listed before, but its file was gone: it takes its old name again
        const name = await this.#freeName(wanted, entries);
        await moveInto(temp, path.join(this.dir, name));
        const entry = { id, name, size, type: String(file.type || 'application/octet-stream'), at: Date.now() };
        entries.set(id, entry);
        await this.#writeIndex();
        return entry;
      });
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** `name`, or "name (2).ext" and so on if another file already has it. */
  async #freeName(name, entries) {
    const taken = new Set([...entries.values()].map((entry) => entry.name.toLowerCase()));
    const ext = path.extname(name);
    const stem = [...name.slice(0, name.length - ext.length)];
    for (let n = 1; ; n++) {
      const suffix = ` (${n})`;
      // Still a safe name, and no longer than one: the number takes room from the end of the name.
      const room = MAX_NAME_CHARS - [...ext].length - suffix.length;
      const candidate = n === 1 ? name : safeFileName(`${stem.slice(0, room).join('').trimEnd()}${suffix}${ext}`);
      if (taken.has(candidate.toLowerCase())) continue;
      try {
        await stat(path.join(this.dir, candidate)); // a file the index doesn't know is not overwritten
      } catch {
        return candidate;
      }
    }
  }

  /**
   * Deletes every stored file. Resolves to `{ removed, left }`: what was
   * stored, and which of those could not be deleted (on Windows, a file that is
   * open in another program) and so are still in the folder. Anything else that
   * someone put in the folder is left alone.
   */
  clear() {
    this.epoch++;
    return this.#inOrder(async () => {
      const removed = [...(await this.#load()).values()];
      const left = [];
      this.entries = new Map();
      for (const entry of removed) {
        await rm(this.pathOf(entry), { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => left.push(entry));
      }
      await rm(this.indexFile, { force: true });
      await rmdir(this.dir).catch(() => {}); // only if it is empty now
      return { removed, left };
    });
  }
}

// Tells when the app's own code has changed since it was started.
//
// The app is updated by replacing its files. A copy that is already running
// keeps the old code until it is started again, and a page that is already
// open keeps the old page until it is reloaded. Either one then behaves as if
// nothing had been updated, with no sign of why. With this, the server can say
// so (see checkBuild in session.js).

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const FOLDERS = ['server', 'public'];
const CODE = /\.(js|mjs|html|css)$/i;
const RECHECK_MS = 15_000;

/** One id for the app's code as it is on disk now. */
export function codeId(root = ROOT) {
  const hash = createHash('sha256');
  for (const folder of FOLDERS) {
    let names = [];
    try {
      names = readdirSync(path.join(root, folder), { recursive: true })
        .map((name) => String(name).replaceAll('\\', '/'))
        .filter((name) => CODE.test(name))
        .sort();
    } catch {
      // a folder that is not there counts as empty
    }
    for (const name of names) {
      try {
        const data = readFileSync(path.join(root, folder, name));
        hash.update(`${folder}/${name}\n`).update(data);
      } catch {
        // gone again, or being written at this moment: the next look sees it
      }
    }
  }
  return hash.digest('hex').slice(0, 16);
}

/** The code this process is running. The page it serves is told, and tells it back. */
export const STARTED_WITH = codeId();

let seen = { at: Date.now(), id: STARTED_WITH };

/** True if the code on disk is no longer what this process started with. Looks at most every few seconds. */
export function codeChanged(now = Date.now()) {
  if (now - seen.at >= RECHECK_MS) seen = { at: now, id: codeId() };
  return seen.id !== STARTED_WITH;
}

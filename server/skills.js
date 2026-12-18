// Skills: things the user can ask the assistant to make, which Claude Code
// then makes on this computer as a background job (see jobs.js).
//
// A skill is written down as one small file in the `skills` folder:
//
//   ---
//   name: short-video
//   title: Short science video
//   folder: ../market/stickvideo
//   when: The user asks you to create a short video ...
//   ask: The question the video should answer.
//   uses: kiritts
//   ---
//   What Claude Code is told to do. The steps themselves stay where they
//   already are: in the CLAUDE.md of that folder, which Claude Code reads.
//
// `folder` is where the work is done, written from this app's folder or in
// full. `when` and `ask` are for the voice assistant: when to use the skill,
// and what it needs to know first. `uses` (optional) names the services
// connected to Claude Code that the job works with, as /mcp lists them there:
// the job may use their tools without anyone approving each call (nobody is
// there to), and it ends at once if one of them is not signed in: its card
// then offers the sign-in.
// The files are read again each time they
// are needed, so a skill that is added or changed works from the next new
// conversation, without a restart.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_SKILLS = 12;
const MAX_BRIEF = 8000;
const LIMITS = { title: 80, when: 400, ask: 400, model: 60 };
const MAX_USES = 6;
const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

/** The connected services a skill names (`uses: kiritts`), each once. Anything that is not a plain name is left out. */
export function serviceList(value) {
  const names = Array.isArray(value) ? value : String(value ?? '').split(',');
  const clean = names.map((name) => (typeof name === 'string' ? name.trim() : '')).filter((name) => SERVICE_RE.test(name));
  return [...new Set(clean)].slice(0, MAX_USES);
}

/** A service's name as Claude Code spells it inside the names of its tools: "claude.ai kiriTTS" is claude_ai_kiriTTS. */
export const serviceKey = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, '_');

const oneLine = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function isFolder(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reads one skill file. Returns null if it is not a skill: no header, no
 * folder, or a name that is not plain lower-case words joined by hyphens.
 * @param {string} text the file's contents
 * @param {string} fileName used as the skill's name if the header gives none
 * @param {string} root the folder that a relative `folder:` is written from
 */
export function parseSkill(text, fileName, root) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) return null;

  const header = {};
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(line);
    if (match) header[match[1].toLowerCase()] = match[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  const name = (header.name || path.basename(fileName, path.extname(fileName))).toLowerCase();
  if (!NAME_RE.test(name) || !header.folder) return null;

  const folder = path.resolve(root, header.folder);
  return {
    name,
    title: oneLine(header.title, LIMITS.title) || name,
    folder,
    when: oneLine(header.when, LIMITS.when),
    ask: oneLine(header.ask, LIMITS.ask),
    model: /^[A-Za-z0-9._-]{1,60}$/.test(header.model ?? '') ? header.model : '',
    uses: serviceList(header.uses),
    brief: lines.slice(end + 1).join('\n').trim().slice(0, MAX_BRIEF),
    ready: isFolder(folder), // the folder is on this computer
  };
}

/**
 * The skills written down in `dir`, in file-name order. A file that is not a
 * skill is left out, and so is a second skill with a name already taken.
 */
export function loadSkills(dir, root) {
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md')).sort();
  } catch {
    return []; // no skills folder: the app simply has none
  }
  const skills = [];
  for (const fileName of names) {
    if (skills.length >= MAX_SKILLS) break;
    let skill = null;
    try {
      skill = parseSkill(readFileSync(path.join(dir, fileName), 'utf8'), fileName, root);
    } catch {
      // unreadable: not a skill
    }
    if (skill && !skills.some((other) => other.name === skill.name)) skills.push(skill);
  }
  return skills;
}

const sameWord = (a, b) =>
  String(a).normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/g, '-') ===
  String(b).normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/g, '-');

/** The skill someone means by `wanted`: its name, or its title. */
export function findSkill(skills, wanted) {
  if (typeof wanted !== 'string' || !wanted.trim()) return null;
  return skills.find((skill) => sameWord(skill.name, wanted)) ?? skills.find((skill) => sameWord(skill.title, wanted)) ?? null;
}

const sentence = (text) => (/[.!?…"”)]$/.test(text) ? text : `${text}.`);

/** One line per skill, as the assistant is told about them. */
export function skillLines(skills) {
  return skills.map((skill) => {
    const parts = [`${skill.name} (${skill.title}).`];
    if (skill.when) parts.push(`Use it when: ${sentence(skill.when)}`);
    if (skill.ask) parts.push(`It needs: ${sentence(skill.ask)}`);
    if (!skill.ready) parts.push('It cannot be used now: its folder is not on this computer.');
    return parts.join(' ');
  });
}

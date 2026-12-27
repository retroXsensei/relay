import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__', 'target']);
const MAX_DEPTH = 6;
const HOME_FOLDERS = ['.claude', '.agents', '.gemini'];
const CACHE_MS = 30_000;
const cache = new Map(); // dir -> { at, skills: Promise }

/** Reads `name` and `description` from YAML frontmatter, including quoted values and `>` / `|` blocks. */
export function frontmatter(text) {
  const block = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)(?:\r?\n---|$)/)?.[1];
  const out = {};
  if (!block) return out;
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const [, key, first] = lines[i].match(/^(name|description):\s*(.*)$/) ?? [];
    if (!key) continue;
    const parts = /^[>|][+-]?\d*$/.test(first) ? [] : [first];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
    const value = parts.join(' ').trim();
    const [, quote, inner] = value.match(/^(["'])([\s\S]*)\1$/) ?? [];
    out[key] = !quote ? value : quote === "'" ? inner.replaceAll("''", "'") : inner.replace(/\\(["\\])/g, '$1');
  }
  return out;
}

async function describe(file) {
  const handle = await fs.open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
    return frontmatter(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await handle.close();
  }
}

/**
 * Only folders inside a `.something/skills` folder count: that is where the CLIs load skills from. A SKILL.md in a
 * backup or a staging folder would show up here but fail to load in the agent.
 */
async function walk(dir, scope, found, seen, depth = 0, inSkills = false) {
  let entries;
  try {
    // Real paths make junction loops end, and a junction to a folder already scanned costs nothing.
    const real = await fs.realpath(dir);
    const key = `${inSkills}:${real}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return; // unreadable folder or dangling junction
  }
  if (inSkills && entries.some((e) => e.name === 'SKILL.md')) {
    const file = path.join(dir, 'SKILL.md');
    const meta = await describe(file).catch(() => null);
    if (meta) found.push({ name: meta.name || path.basename(dir), description: (meta.description ?? '').slice(0, 400), path: file, scope });
    return;
  }
  if (depth >= MAX_DEPTH) return;
  const holdsSkills = path.basename(dir).startsWith('.');
  await Promise.all(entries.map((entry) => {
    // A Windows junction reports as a symbolic link, not as a directory; readdir above settles what it points to.
    if (SKIP.has(entry.name) || !(entry.isDirectory() || entry.isSymbolicLink())) return null;
    return walk(path.join(dir, entry.name), scope, found, seen, depth + 1, inSkills || (holdsSkills && entry.name === 'skills'));
  }));
}

/** Skills under `dir`, then the user-level ones. The first skill with a given name wins, so the workspace copy does. */
export async function scanSkills(dir, home = os.homedir()) {
  const seen = new Set();
  const workspace = [];
  const user = [];
  await walk(dir, 'workspace', workspace, seen);
  for (const folder of HOME_FOLDERS) await walk(path.join(home, folder, 'skills'), 'user', user, seen, 0, true);
  const byName = new Map();
  const nearest = (a, b) => a.path.split(path.sep).length - b.path.split(path.sep).length || a.path.localeCompare(b.path);
  for (const skill of [...workspace.sort(nearest), ...user.sort(nearest)]) if (!byName.has(skill.name)) byName.set(skill.name, skill);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

export function cachedSkills(dir) {
  const hit = cache.get(dir);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.skills;
  const skills = scanSkills(dir);
  cache.set(dir, { at: Date.now(), skills });
  return skills;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { frontmatter, scanSkills } from '../server/skills.mjs';
import { tempDir } from './helpers.mjs';

const skill = (dir, name, description = 'About it') => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n# Body\n`);
};

test('skills are found through a Windows junction, once each, with loops and unrelated folders ignored', async (t) => {
  const dir = tempDir(t);
  const home = path.join(dir, 'home');
  const root = path.join(dir, 'ws');
  skill(path.join(root, '.agents', 'skills', 'alpha'), 'alpha');
  skill(path.join(root, '.agents', 'skills', 'group', 'nested'), 'nested');
  skill(path.join(root, '.gemini', 'skills', 'alpha'), 'alpha', 'A second copy');
  skill(path.join(root, 'node_modules', '.claude', 'skills', 'dep'), 'dep');
  skill(path.join(root, 'staged', 'draft'), 'draft');
  skill(path.join(dir, 'elsewhere', 'linked'), 'linked');
  skill(path.join(home, '.claude', 'skills', 'mine'), 'mine');
  skill(path.join(home, '.claude', 'skills', 'alpha'), 'alpha', 'User copy');
  fs.mkdirSync(path.join(root, '.claude'));
  fs.symlinkSync(path.join(root, '.agents', 'skills'), path.join(root, '.claude', 'skills'), 'junction');
  fs.symlinkSync(path.join(dir, 'elsewhere', 'linked'), path.join(root, '.agents', 'skills', 'linked'), 'junction');
  fs.symlinkSync(root, path.join(root, '.agents', 'loop'), 'junction');
  fs.symlinkSync(path.join(dir, 'gone'), path.join(root, '.agents', 'skills', 'dangling'), 'junction');

  const skills = await scanSkills(root, home);
  assert.deepEqual(skills.map((s) => [s.name, s.scope]), [['alpha', 'workspace'], ['linked', 'workspace'], ['mine', 'user'], ['nested', 'workspace']]);
});

test('frontmatter: folded blocks, quotes, BOM, CRLF and missing blocks', () => {
  assert.deepEqual(frontmatter('\uFEFF---\r\nname: "a-b"\r\ndescription: >\r\n  Two\r\n  lines: here\r\nother: x\r\n---\r\n'), { name: 'a-b', description: 'Two lines: here' });
  assert.deepEqual(frontmatter("---\nname: x\ndescription: 'it''s'\n---"), { name: 'x', description: "it's" });
  assert.deepEqual(frontmatter('# No frontmatter\nname: x'), {});
});

import fs from 'node:fs';
import path from 'node:path';

/** Titles and commit messages carried over from canon-queue/run-phases.ps1. */
const KNOWN = {
  7: { title: 'Phase 7 · Co-Op Matcher, AI Taste DNA & Galaxy Feed', commitMessage: 'Add Co-Op matcher, AI Taste DNA radar, and Galaxy API feed', tool: 'agy' },
  8: { title: 'Phase 8 · Canon Constellation Universe Graph', commitMessage: 'Add interactive Canon Constellation Canvas universe graph', tool: 'claude' },
  9: { title: 'Phase 9 · Web Audio SFX, View Transitions & Document PiP', commitMessage: 'Add Web Audio console soundscape, View Transitions morphing, and Document PiP widgets', tool: 'claude' },
};

export function listPhases(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^phase.*\.txt$/i.test(f)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** Adds each phase file once per workspace; files already imported there are skipped. Never writes to `dir`. */
export function importPhases(store, wsId, dir) {
  const ws = store.workspace(wsId);
  const have = new Set(ws.steps.map((s) => s.source));
  const result = { imported: 0, skipped: 0 };
  for (const file of listPhases(dir)) {
    if (have.has(file)) {
      result.skipped++;
      continue;
    }
    const number = file.match(/^phase(\d+)/i)?.[1];
    const name = file.replace(/\.txt$/i, '').replace(/^phase\d*[-_ ]*/i, '').replace(/[-_]+/g, ' ');
    const title = `Phase ${number ?? ''} · ${name}`.replace('  ', ' ');
    const prompt = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '');
    store.addStep(wsId, { tool: 'claude', title, commitMessage: title, ...KNOWN[number], prompt, check: 'npm run check', autoCommit: true }, { source: file });
    result.imported++;
  }
  return result;
}

export function seedCanon(root) {
  return (store) => {
    const repoDir = path.join(root, 'web-project');
    if (!fs.existsSync(repoDir)) return;
    const ws = store.addWorkspace({ name: 'Canon (web-project)', launchDir: root, repoDir, requireCleanGit: true });
    importPhases(store, ws.id, path.join(root, 'canon-queue'));
  };
}

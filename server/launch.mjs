/** Starts the daemon when it is not running yet, waits until it answers, then opens the app window. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const url = `http://127.0.0.1:${process.env.RELAY_PORT || 4321}`;
const healthy = () => fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) }).then(async (r) => (await r.json()).app === 'relay', () => false);

if (!(await healthy())) {
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  const out = fs.openSync(path.join(root, 'logs', 'daemon.log'), 'a');
  spawn(process.execPath, [path.join(root, 'server', 'index.mjs')], { cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, out] }).unref();
  const deadline = Date.now() + 15_000;
  while (!(await healthy())) {
    if (Date.now() > deadline) {
      console.error('Relay did not start within 15 seconds. See logs\\daemon.log.');
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

if (!process.argv.includes('--no-window')) {
  const { ProgramFiles, 'ProgramFiles(x86)': x86, LOCALAPPDATA } = process.env;
  const browser = ['BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']
    .flatMap((exe) => [ProgramFiles, x86, LOCALAPPDATA].filter(Boolean).map((dir) => path.join(dir, exe)))
    .find((file) => fs.existsSync(file));
  if (browser) spawn(browser, [`--app=${url}`], { detached: true, stdio: 'ignore' }).unref();
  else spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
}

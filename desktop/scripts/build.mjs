/** `dev` runs the app from source; `build` makes the release and copies Relay.exe to dist/. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const desktop = path.resolve(import.meta.dirname, '..');
const target = path.join(desktop, 'src-tauri', 'target', 'release');
const command = process.argv[2];
const env = { ...process.env };
const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
env[key] = `${env[key]};${path.join(os.homedir(), '.cargo', 'bin')}`; // a terminal opened before Rust was installed does not have it

const run = (file, args) => {
  const { status, error } = spawnSync(file, args, { cwd: desktop, env, stdio: 'inherit' });
  if (error) console.error(error.message);
  if (status) process.exit(status);
  if (status === null) process.exit(1);
};

const cli = path.join(desktop, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
if (!fs.existsSync(cli)) run(process.execPath, [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), 'ci']);
run(process.execPath, [cli, command]);

if (command === 'build') {
  const exe = path.resolve(desktop, '..', 'dist', 'Relay.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  try {
    fs.copyFileSync(path.join(target, 'Relay.exe'), exe);
  } catch (error) {
    if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error;
    console.error(`${exe} is in use. Quit Relay from its tray icon, then build again.`);
    process.exit(1);
  }
  const installers = path.join(target, 'bundle', 'nsis');
  const files = [exe, ...fs.readdirSync(installers).filter((f) => f.endsWith('.exe')).map((f) => path.join(installers, f))];
  for (const file of files) console.log(`${(fs.statSync(file).size / 1024 / 1024).toFixed(1)} MB  ${file}`);
}

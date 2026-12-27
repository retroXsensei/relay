import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ApiError } from './store.mjs';

/**
 * Finds the real program behind a command name. npm installs `.cmd` shims on Windows, and going through one means
 * going through cmd.exe and its quoting rules, so the shim is read and its target is spawned directly.
 * @returns {{ file: string, prefix: string[] }}
 */
export function resolveCommand(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const exe = path.join(dir, `${name}.exe`);
    if (fs.existsSync(exe)) return { file: exe, prefix: [] };
    const shim = path.join(dir, `${name}.cmd`);
    if (fs.existsSync(shim)) {
      const targets = [...fs.readFileSync(shim, 'utf8').matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|[cm]?js))"/gi)].map((m) => m[1]);
      const target = targets.find((t) => !/^node\.exe$/i.test(t));
      if (!target) continue;
      const file = path.join(dir, target);
      return /\.exe$/i.test(file) ? { file, prefix: [] } : { file: process.execPath, prefix: [file] };
    }
  }
  throw new ApiError(422, 'CLI_NOT_FOUND', `\`${name}\` was not found on PATH`);
}

/** Splits a flag string into argv. Double quotes group words; backslashes stay literal because they are Windows paths. */
export function splitArgs(value) {
  return [...value.matchAll(/(?:[^\s"]|"[^"]*")+/g)].map((m) => m[0].replaceAll('"', ''));
}

/** Non-empty lines run in order in one cmd session and stop at the first failure. */
export function shellInvocation(script) {
  const lines = script.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^(#|::|rem\s)/i.test(l));
  const command = lines.join('&&'); // no `chcp 65001` prefix: it does not change piped output, and Defender blocks the pattern
  if (!lines.length) throw new ApiError(422, 'VALIDATION_ERROR', 'The shell step has no commands');
  if (command.length > 8000) throw new ApiError(422, 'VALIDATION_ERROR', 'Shell steps are limited to about 8,000 characters by cmd.exe. Put longer scripts in a file.');
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
}

export async function cliVersions(resolve = resolveCommand) {
  const probe = (name) =>
    new Promise((done) => {
      try {
        const { file, prefix } = resolve(name);
        execFile(file, [...prefix, '--version'], { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
          const version = stdout?.match(/\d+\.\d+[\w.-]*/)?.[0] ?? null;
          done({ ok: !error, version, path: file, error: error ? 'did not respond to --version' : null });
        });
      } catch (error) {
        done({ ok: false, version: null, path: null, error: error.message });
      }
    });
  const [claude, agy] = await Promise.all([probe('claude'), probe('agy')]);
  return { claude, agy, checkedAt: Date.now() };
}

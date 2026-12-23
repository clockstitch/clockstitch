import { app } from 'electron';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Context } from './context';

export function recordFailure(ctx: Context, kind: string) {
  // Only internal process categories, never error messages, paths or tracker data.
  try {
    const file = join(ctx.dir, 'diagnostics.log');
    if (existsSync(file) && lstatSync(file).size > 65536) renameSync(file, file + '.old');
    appendFileSync(file, new Date().toISOString() + ' ' + kind + '\n', { mode: 0o600 });
  } catch {
    /* Diagnostics are best effort. */
  }
}

export function pruneStaleUpdates() {
  try {
    const temp = app.getPath('temp');
    const cutoff = Date.now() - 24 * 3600000;
    for (const name of readdirSync(temp)) {
      if (!/^clockstitch-update-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const path = join(temp, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.mtimeMs >= cutoff) continue;
        const files = readdirSync(path);
        if (files.length === 1 && ['Clockstitch-Setup.exe', 'Clockstitch.dmg'].includes(files[0])) {
          const installer = join(path, files[0]);
          if (lstatSync(installer).isFile()) unlinkSync(installer);
        }
        rmdirSync(path);
      } catch {
        /* Ignore files currently in use. */
      }
    }
  } catch {
    /* Temp directory cleanup is best-effort. */
  }
}

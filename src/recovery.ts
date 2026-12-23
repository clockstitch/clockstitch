import { databasePath } from './profile';
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, renameSync } from 'node:fs';
import { join, basename } from 'node:path';
import { restoreBackup, type Snapshot } from './backups';
import { Tracker } from './store';

export { isDamagedDatabase } from './failures';

export function recoverDatabase(
  dir: string,
  file: string,
  confirm: (source: Snapshot) => 'stop' | 'resume' | 'cancel',
  move = renameSync,
) {
  const database = databasePath(dir);
  let saved: string, staged: string, files: string[];
  const clean = new Tracker(':memory:');
  try {
    if (!restoreBackup(dir, file, clean, confirm)) return false;
    files = ['', '-journal', '-wal', '-shm'].filter((suffix) => {
      const stat = lstatSync(database + suffix, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw Error('Cannot safely set aside the damaged database.');
      return !!stat;
    });
    if (!files.includes('')) throw Error('The original database is missing. Reopen Clockstitch.');

    // Build a complete, self-contained replacement on the same filesystem
    // before moving anything. Never execute schema from the selected file.
    saved = mkdtempSync(join(dir, 'Recovery-'));
    staged = join(saved, 'recovered.sqlite');
    clean.writeSnapshot(staged);
  } finally {
    clean.close();
  }
  const fd = openSync(staged, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const moved: string[] = [];
  try {
    for (const suffix of files) {
      move(database + suffix, join(saved, basename(database) + suffix));
      moved.push(suffix);
    }
    move(staged, database);
  } catch {
    for (const suffix of moved.reverse()) {
      try {
        move(join(saved, basename(database) + suffix), database + suffix);
      } catch {
        throw Error('Recovery was interrupted. Keep all files in the data folder and in ' + saved);
      }
    }
    throw Error('Could not install the restored copy. The original database files are unchanged.');
  }
  return true;
}

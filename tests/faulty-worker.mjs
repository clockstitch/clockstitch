// The real worker with one operation that blocks in the system or crashes.
// fault.json in the profile selects it, so a replacement worker can be healthy.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';

const { dir, role } = workerData;
const marker = (name) => fs.writeFileSync(join(dir, name), '');
function fault() {
  try {
    return JSON.parse(fs.readFileSync(join(dir, 'fault.json'), 'utf8'));
  } catch {
    return {};
  }
}
// Opening a pipe without a writer waits in the system, like a dead network drive.
function block() {
  marker('blocked');
  const fd = fs.openSync(join(dir, 'pipe'), 'r');
  marker('resumed');
  fs.closeSync(fd);
}
if (role === 'copies') {
  // Starting a thread takes this much longer on a busy computer.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, fault().late ?? 0);
  const copy = fs.copyFileSync;
  fs.copyFileSync = (...args) => {
    if (fault().at === 'copy') block();
    return copy(...args);
  };
} else {
  const lstat = fs.lstatSync;
  fs.lstatSync = (path, ...args) => {
    if (String(path).endsWith('slow.csv')) block();
    return lstat(path, ...args);
  };
  const exec = DatabaseSync.prototype.exec;
  let writing = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE') writing = true;
    const { at } = sql === 'COMMIT' && writing ? fault() : {};
    if (at === 'before commit') process.exit(1);
    if (at === 'commit') block();
    const result = exec.call(this, sql);
    if (at === 'after commit') process.exit(1);
    if (sql === 'COMMIT') writing = false;
    return result;
  };
}
syncBuiltinESMExports();
await import('./backup-worker.mjs');

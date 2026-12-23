import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { folderResponds } from '../src/backup-client';
import { within, WorkerHost } from '../src/worker-host';

const pipes = process.platform !== 'win32';

async function until(ready: () => unknown, what: string) {
  const deadline = Date.now() + 8000;
  while (!ready()) {
    if (Date.now() > deadline) throw Error('Timed out waiting for ' + what);
    await delay(10);
  }
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-host-'));
  const pipe = join(dir, 'pipe');
  if (pipes) execFileSync('mkfifo', [pipe]);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  // Opening both ends never blocks and lets every waiting reader continue.
  const release = () => {
    const fd = openSync(pipe, 'r+');
    t.after(() => closeSync(fd));
  };
  return { dir, release };
}

test('no second worker starts while a commit could still land', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t);
  const path = join(f.dir, 'committing.cjs');
  writeFileSync(
    path,
    `const { parentPort, workerData } = require('node:worker_threads');
     const fs = require('node:fs');
     parentPort.on('message', ({ id, job }) => {
       if (job === 'commit') {
         parentPort.postMessage({ id, committing: true });
         fs.openSync(workerData + '/pipe', 'r');
         fs.writeFileSync(workerData + '/resumed', '');
       }
       parentPort.postMessage({ id, reply: { done: job } });
     });`,
  );
  const launched = t.mock.fn();
  process.on('worker', launched);
  t.after(() => process.off('worker', launched));
  type Reply = { done?: string; stopped?: string };
  const host = new WorkerHost<string, Reply>({
    path,
    data: f.dir,
    timeout: (job) => (job === 'warm up' ? 0 : 200),
    stopped: (_, reason) => ({ stopped: reason }),
  });
  t.after(() => host.stop(1000));
  // Starting a thread can take longer than the limit on a busy computer.
  await host.run('warm up');
  let settled = 0;
  const commit = host.run('commit').finally(() => settled++);
  const behind = host.run('next').finally(() => settled++);
  // Ten times the limit passes, and closing cannot give up on it early either.
  const stopped = Date.now() + 2300;
  await until(() => Date.now() > stopped, 'the limit for a commit');
  host.hurry(1);
  host.abandon();
  assert.equal(settled, 0);
  assert.equal(launched.mock.callCount(), 1);
  assert.equal(host.stuck, false);
  f.release();
  assert.deepEqual(await commit, { stopped: 'exited' });
  assert.deepEqual(await behind, { done: 'next' });
  assert.equal(launched.mock.callCount(), 2);
  assert.equal(existsSync(join(f.dir, 'resumed')), false);
});

test('a missing disk cannot use up every thread', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t);
  const path = join(f.dir, 'hanging.cjs');
  writeFileSync(
    path,
    `const { parentPort, workerData } = require('node:worker_threads');
     parentPort.on('message', () => require('node:fs').openSync(workerData + '/pipe', 'r'));`,
  );
  const launched = t.mock.fn();
  process.on('worker', launched);
  t.after(() => process.off('worker', launched));
  const host = new WorkerHost<string, { stopped: string }>({
    path,
    data: f.dir,
    timeout: () => 200,
    stopped: (_, reason) => ({ stopped: reason }),
  });
  const jobs = Array.from({ length: 6 }, () => host.run('hang'));
  for (const reply of await Promise.all(jobs)) assert.deepEqual(reply, { stopped: 'timeout' });
  assert.equal(launched.mock.callCount(), 3);
  await host.stop(50);
  assert.ok(host.stuck);
  f.release();
  await until(() => !host.stuck, 'the stopped workers to exit');
});

test('checking a folder that hangs gives up instead of blocking', async (t) => {
  const f = fixture(t);
  assert.equal(await folderResponds(undefined), false);
  assert.equal(await folderResponds(join(f.dir, 'missing')), false);
  assert.equal(await folderResponds(f.dir), true);
  assert.equal(await within(new Promise(() => {}), 1), undefined);
});

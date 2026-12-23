import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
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
  // Opening both ends never blocks and lets every waiting reader continue.
  let fd: number | undefined;
  const release = () => (fd ??= openSync(pipe, 'r+'));
  t.after(() => {
    // Node waits for every thread. After a failed assertion, one that is still
    // blocked would keep this process open for good and hide the failure.
    if (pipes) release();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    if (fd !== undefined) closeSync(fd);
  });
  return { dir, release };
}
// Workers add to this when they reach a point that the test waits for.
const counter = () => new Int32Array(new SharedArrayBuffer(4));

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
  const terminate = t.mock.method(Worker.prototype, 'terminate');
  type Reply = { done?: string; stopped?: string };
  // Starting a thread can take longer than any limit on a busy computer, so
  // only the commit has one.
  let limit = 0;
  const host = new WorkerHost<string, Reply>({
    path,
    data: f.dir,
    timeout: () => limit,
    stopped: (_, reason) => ({ stopped: reason }),
  });
  t.after(() => host.stop(1000));
  await host.run('warm up');
  let settled = 0;
  const commit = host.run('commit').finally(() => settled++);
  const behind = host.run('next').finally(() => settled++);
  limit = 100;
  // Ten times the limit passes, and closing cannot give up on it early either.
  await until(() => terminate.mock.callCount(), 'the limit for a commit');
  limit = 0;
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
     const { openSync } = require('node:fs');
     parentPort.on('message', () => {
       Atomics.add(workerData.count, 0, 1);
       openSync(workerData.dir + '/pipe', 'r');
     });`,
  );
  const count = counter();
  const launched = t.mock.fn();
  process.on('worker', launched);
  t.after(() => process.off('worker', launched));
  const host = new WorkerHost<string, { stopped: string }>({
    path,
    data: { dir: f.dir, count },
    timeout: () => 0,
    stopped: (_, reason) => ({ stopped: reason }),
  });
  const jobs = Array.from({ length: 6 }, () => host.run('hang'));
  // Start the limit once each thread is up. A worker that times out while it
  // is still starting exits at once instead of blocking.
  for (let blocked = 1; blocked <= 3; blocked++) {
    await until(() => Atomics.load(count, 0) === blocked, 'a worker to block');
    host.hurry(1);
  }
  for (const reply of await Promise.all(jobs)) assert.deepEqual(reply, { stopped: 'timeout' });
  assert.equal(launched.mock.callCount(), 3);
  await host.stop(50);
  assert.ok(host.stuck);
  f.release();
  await until(() => !host.stuck, 'the stopped workers to exit');
});

test('a reply that arrived while the computer was busy or asleep beats the limit', async (t) => {
  const f = fixture(t);
  const path = join(f.dir, 'prompt.cjs');
  writeFileSync(
    path,
    `const { parentPort, workerData } = require('node:worker_threads');
     parentPort.on('message', ({ id, job }) => {
       parentPort.postMessage(job === 'commit' ? { id, committing: true } : { id, reply: { done: job } });
       Atomics.add(workerData, 0, 1);
       Atomics.notify(workerData, 0);
     });`,
  );
  const count = counter();
  let limit = 0;
  const host = new WorkerHost<string, { done?: string; stopped?: string }>({
    path,
    data: count,
    timeout: () => limit,
    stopped: (_, reason) => ({ stopped: reason }),
  });
  t.after(() => host.stop(1000));
  await host.run('warm up');
  const terminate = t.mock.method(Worker.prototype, 'terminate');
  // Blocks this thread until the message is waiting and the limit has passed.
  async function late(job: string, posted: number) {
    // From here, timers run before messages.
    await turn();
    limit = 10;
    const reply = host.run(job);
    const began = performance.now();
    for (let n = 0; n < posted; n = Atomics.load(count, 0)) Atomics.wait(count, 0, n);
    while (performance.now() - began < 20);
    limit = 60_000;
    return { reply };
  }
  const { reply } = await late('quick', 2);
  assert.deepEqual(await reply, { done: 'quick' });
  // A commit that has begun gets its own, longer limit.
  const { reply: commit } = await late('commit', 3);
  const stopped = t.mock.fn();
  void commit.then(stopped);
  for (let i = 0; i < 5; i++) await turn();
  assert.equal(stopped.mock.callCount(), 0);
  assert.equal(terminate.mock.callCount(), 0);
});

test('a worker that finished its last job may end itself', async (t) => {
  const f = fixture(t);
  const path = join(f.dir, 'leaving.cjs');
  writeFileSync(
    path,
    `const { parentPort, workerData } = require('node:worker_threads');
     parentPort.on('message', ({ id }) => {
       parentPort.postMessage({ id, reply: {} });
       parentPort.close();
       // Still busy when the host is told to stop.
       Atomics.wait(workerData, 0, 0);
     });`,
  );
  const count = counter();
  const started = once(process, 'worker');
  const host = new WorkerHost<string, object>({
    path,
    data: count,
    timeout: () => 0,
    stopped: (_, reason) => ({ stopped: reason }),
  });
  const last = host.run('last');
  const [worker] = await started;
  const exited = once(worker, 'exit');
  assert.deepEqual(await last, {});
  const stopping = host.stop(60_000, true);
  Atomics.store(count, 0, 1);
  Atomics.notify(count, 0);
  await stopping;
  assert.deepEqual(await exited, [0]);
  assert.equal(host.stuck, false);
});

test('checking a folder that hangs gives up instead of blocking', async (t) => {
  const f = fixture(t);
  assert.equal(await folderResponds(undefined), false);
  assert.equal(await folderResponds(join(f.dir, 'missing')), false);
  assert.equal(await folderResponds(f.dir), true);
  assert.equal(await within(new Promise(() => {}), 1), undefined);
});

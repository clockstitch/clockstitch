import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BackupClient, type WorkerFailure } from '../src/backup-client';
import type { BackupStatus } from '../src/model';
import { databasePath } from '../src/profile';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const pipes = process.platform !== 'win32';

async function until(ready: () => unknown, what: string) {
  const deadline = Date.now() + 8000;
  while (!ready()) {
    if (Date.now() > deadline) throw Error('Timed out waiting for ' + what);
    await delay(10);
  }
}
function fixture(t: TestContext, limits = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-blocked-'));
  const drive = mkdtempSync(join(tmpdir(), 'clockstitch-drive-'));
  const service = new Service(new Tracker(databasePath(dir)), () => {});
  const statuses: BackupStatus[] = [];
  const failures: WorkerFailure[] = [];
  const connect = (ms = 30_000, copy = 30_000) => {
    const client = new BackupClient(dir, join(import.meta.dirname, 'faulty-worker.mjs'), ms, {
      copy,
      grace: 100,
      close: 6500,
      ...limits,
    });
    client.onStatus = (status) => statuses.push(status);
    client.onFailure = (failure) => failures.push(failure);
    t.after(() => client.terminate());
    return client;
  };
  const add = (name: string) =>
    service.dispatch(service.snapshot().revision, { kind: 'create', name, color: 0, icon: 0, start: false });
  const pipe = join(dir, 'pipe');
  const fault = (at?: string, late?: number) => {
    rmSync(join(dir, 'blocked'), { force: true });
    if (at && process.platform !== 'win32' && !existsSync(pipe)) execFileSync('mkfifo', [pipe]);
    writeFileSync(join(dir, 'fault.json'), JSON.stringify({ at, late }));
  };
  const blocked = () => until(() => existsSync(join(dir, 'blocked')), 'the worker to block');
  // Opening both ends never blocks and lets every waiting reader continue.
  let fd: number | undefined;
  const release = () => (fd ??= openSync(pipe, 'r+'));
  t.after(() => {
    // A thread that is still blocked after a failed assertion would keep this
    // process open for good and hide the failure.
    if (existsSync(pipe)) release();
    service.close();
    for (const path of [dir, drive]) rmSync(path, { recursive: true, force: true, maxRetries: 4 });
    if (fd !== undefined) closeSync(fd);
  });
  const pending = () => JSON.parse(readFileSync(join(dir, 'backup-destination.json'), 'utf8')).pending;
  const names = () => service.snapshot().projects.map((p) => p.name);
  return { dir, drive, service, statuses, failures, connect, add, fault, blocked, release, pending, names };
}
// The first worker loads the TypeScript sources, which is slower than a timeout in these tests.
const start = (client: BackupClient) => client.run({ kind: 'list' });

test('an unresponsive backup folder never holds up other work and catches up later', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t);
  const setup = f.connect();
  f.add('First');
  await start(setup);
  const chosen = await setup.run({ kind: 'destination', folder: f.drive, cleanup: false });
  assert.ifError(chosen.error);
  assert.equal(readdirSync(f.drive).length, 1);
  assert.equal(chosen.status!.destination!.warning, '');
  await setup.terminate();

  const client = f.connect(30_000, 3000);
  await start(client);
  f.fault('copy');
  f.add('Second');
  const automatic = client.run({ kind: 'automatic' });
  await f.blocked();
  const csv = join(f.dir, 'all.csv');
  const day = Date.now();
  const [report, meters, written] = await Promise.all([
    client.run({ kind: 'billing-report', query: { day, period: 'day' } }),
    client.run({ kind: 'meters', now: day }),
    client.run({ kind: 'csv-write', file: csv }),
  ]);
  assert.ok(report.report && meters.meters && written.transfer);
  const { items } = (await client.run({ kind: 'list' })).status!;
  const preview = await client.run({ kind: 'preview', file: items.at(-1)!.file, revision: 1 });
  const token = preview.preview!.token;
  assert.equal((await client.run({ kind: 'restore', token, revision: 1, resume: false })).restored, true);
  assert.equal(client.blocked, false, 'Database work must finish before the copy times out');
  await automatic;

  // The copy times out on its own. People see why, and the queue survives.
  await until(() => f.statuses.at(-1)?.destination?.warning, 'the folder warning');
  assert.match(f.statuses.at(-1)!.destination!.warning, /not responding.*saved on this computer/);
  assert.equal(client.blocked, true);
  await until(() => f.pending().length === 2, 'the queued copies');
  const waiting = readdirSync(f.drive).length;
  await client.run({ kind: 'automatic' });
  assert.equal(readdirSync(f.drive).length, waiting, 'A second worker must not use the folder yet');

  f.fault();
  f.release();
  await until(() => !client.blocked, 'the stopped worker to exit');
  assert.equal(existsSync(join(f.dir, 'resumed')), false, 'A stopped worker must not run any more code');
  let warning: string | undefined;
  for (let i = 0; i < 20 && warning !== ''; i++) {
    await client.run({ kind: 'automatic' });
    warning = (await client.run({ kind: 'list' })).status!.destination!.warning;
  }
  assert.equal(warning, '');
  assert.deepEqual(f.pending(), []);
  const local = readdirSync(client.folder);
  assert.deepEqual(
    readdirSync(f.drive).filter((name) => !local.includes(name)),
    [],
    'No partial copy may be left behind',
  );
});

test('closing while the folder is blocked keeps the final backup and its queue', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t, { close: 1000 });
  const client = f.connect();
  f.add('First');
  await start(client);
  await client.run({ kind: 'destination', folder: f.drive, cleanup: false });
  f.fault('copy');
  f.add('Final change');
  const began = Date.now();
  // On a busy computer the backup alone can use up the short limit, before the
  // copy has reached the folder. Stop the clock so that only the copy counts.
  const now = performance.now();
  const clock = t.mock.method(performance, 'now', () => now);
  assert.deepEqual(await client.run({ kind: 'close' }), {});
  clock.mock.restore();
  assert.ok(Date.now() - began < 8000, 'Main allows eight seconds');
  assert.equal(client.blocked, true, 'The app must end the process instead of waiting for this thread');
  const [record] = f.pending();
  assert.match(record.file, /-auto-/);
  assert.ok(existsSync(join(client.folder, record.file)));
  f.fault();
  f.release();
  await until(() => !client.blocked, 'the stopped worker to exit');
  const next = f.connect();
  await next.run({ kind: 'automatic' });
  await until(() => !f.pending().length, 'the queue to empty');
  assert.ok(readdirSync(f.drive).includes(record.file));
});

test('closing keeps the queue when a replacement worker is slow to start', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t, { close: 4000 });
  const client = f.connect();
  f.add('First');
  await start(client);
  await client.run({ kind: 'destination', folder: f.drive, cleanup: false });
  f.fault('copy', 1000);
  void client.run({ kind: 'create' });
  await f.blocked();
  f.add('Final change');
  // Loading the TypeScript sources again can use up the short limit on a busy
  // computer. Stop the clock, so the replacement gets the time kept for it.
  const now = performance.now();
  const clock = t.mock.method(performance, 'now', () => now);
  const waits = t.mock.method(globalThis, 'setTimeout');
  assert.deepEqual(await client.run({ kind: 'close' }), {});
  clock.mock.restore();
  waits.mock.restore();
  // The copy gets 60% of the limit. The rest is kept for the replacement.
  assert.ok(waits.mock.calls.some((call) => call.arguments[1] === 2400));
  const saved = readdirSync(client.folder).filter((name) => name.endsWith('.sqlite'));
  const queued = f.pending().map(({ file }: { file: string }) => file);
  assert.ok(queued.some((file: string) => file.includes('-auto-')));
  assert.ok(queued.every((file: string) => saved.includes(file)));
});

test('a new destination can be chosen while the old one is blocked', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t);
  const client = f.connect();
  await start(client);
  await client.run({ kind: 'destination', folder: f.drive, cleanup: true });
  f.fault('copy');
  void client.run({ kind: 'create' });
  await f.blocked();
  f.fault();
  const other = join(f.drive, 'other');
  mkdirSync(other);
  const { status, error } = await client.run({ kind: 'destination', folder: other, cleanup: true });
  assert.ifError(error);
  assert.ok(status!.destination!.folder.endsWith('other'));
  assert.equal(status!.destination!.warning, '');
  assert.ok(readdirSync(other).length);
  const stopped = await client.run({ kind: 'destination', folder: null, cleanup: false });
  assert.equal(stopped.status!.destination, undefined);
  f.release();
});

test('a job stuck on another drive times out alone and the jobs behind it continue', async (t) => {
  if (!pipes) return t.skip('Windows has no named pipe that blocks an ordinary open.');
  const f = fixture(t);
  f.fault('nothing');
  f.add('Kept');
  const warm = f.connect();
  await start(warm);
  await warm.terminate();
  const client = f.connect(2000);
  await start(client);
  const slow = client.run({ kind: 'csv-read', file: join(f.dir, 'slow.csv') });
  await f.blocked();
  // Only the stuck job gets the short limit. The replacement worker loads the
  // TypeScript sources again, which can take longer on a busy computer.
  client['timeoutMs'] = 30_000;
  const report = client.run({ kind: 'meters', now: Date.now() });
  assert.match((await slow).error!, /folder is not responding/);
  assert.deepEqual((await report).meters, []);
  assert.equal(client.blocked, true);
  f.release();
  await until(() => !client.blocked, 'the stopped worker to exit');
  assert.equal(existsSync(join(f.dir, 'resumed')), false);
  assert.deepEqual(f.names(), ['Kept']);
});

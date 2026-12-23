import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBackup } from '../src/backups';
import { databasePath } from '../src/profile';
import { Tracker } from '../src/store';
import { BackupClient } from '../src/backup-client';
import { initialTerms } from '../src/billing-model';

test('billing worker reads historical terms and enforces export privacy at write time', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-reports-'));
  const db = databasePath(dir);
  const store = new Tracker(db);
  const client = new BackupClient(dir, join(import.meta.dirname, 'backup-worker.mjs'));
  t.after(async () => {
    await client.terminate();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const start = new Date(2021, 11, 15, 9).getTime();
  store.commit({
    kind: 'create',
    name: 'Client',
    color: 0,
    icon: 0,
    pinned: false,
    start: false,
    billing: {
      effective: '2020-01-01',
      terms: {
        ...initialTerms,
        billable: true,
        rate: 135.5,
        budget: {
          minutes: 60,
          period: 'lifetime',
          overage: 'cap',
          thresholds: [],
          desktop: false,
          basis: 'billable',
        },
      },
    },
  });
  store.commit({ kind: 'save', projectId: 1, start, end: start + 7200000, note: 'Private note' });
  const query = { period: 'month', day: start } as const;
  const posted = await client.run({ kind: 'billing-report', query });
  assert.equal(posted.report!.totals.tracked, 7200000);
  assert.equal(posted.report!.totals.billable, 3600000);
  assert.equal(posted.report!.totals.earnings.USD, 13550);
  assert.equal((await client.run({ kind: 'meters', now: Date.now() })).meters![0].used, 7200000);
  const file = join(dir, 'hours.csv');
  const job = { kind: 'billing-csv', query, file, hidden: false } as const;
  assert.deepEqual(await client.run(job), {});
  assert.match(readFileSync(file, 'utf8'), /135.50/);
  assert.match((await client.run({ ...job, file: db })).error!, /Could not save the billing CSV/);
  // The save dialog opened in tracking-only mode. A newly effective policy
  // must not add any financial information, even when the new rate is visible.
  const timeJob = { ...job, trackingOnly: true };
  assert.deepEqual(await client.run(timeJob), {});
  assert.equal(
    readFileSync(file, 'utf8').trim(),
    '"Project","Local date","Tracked hours"\r\n"Client","2021-12-15",2',
  );
  // Notes are added only when this export asked for them.
  assert.deepEqual(await client.run({ ...timeJob, notes: true }), {});
  assert.match(readFileSync(file, 'utf8'), /"Client","2021-12-15",2,"Private note"/);
  assert.deepEqual(await client.run({ ...job, hidden: true, notes: true }), {});
  const hoursOnly = readFileSync(file, 'utf8');
  assert.match(hoursOnly, /"unbilled","Private note"/);
  assert.doesNotMatch(hoursOnly, /135|USD|rate|amount/i);
  assert.match((await client.run({ ...timeJob, file: db })).error!, /Could not save the time CSV/);
  store.commit({ kind: 'hideAmounts', value: true });
  assert.deepEqual(await client.run(job), {});
  assert.doesNotMatch(readFileSync(file, 'utf8'), /Private note|135|USD|rate|amount/i);
  store.commit({ kind: 'hideAmounts', value: false });
  assert.deepEqual(await client.run({ ...job, hidden: true }), {});
  assert.doesNotMatch(readFileSync(file, 'utf8'), /Private note|135|USD|rate|amount/i);
});

test('historical worker reports preserve the live window and refresh it after external edits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-window-'));
  const store = new Tracker(databasePath(dir));
  const client = new BackupClient(dir, join(import.meta.dirname, 'backup-worker.mjs'));
  t.after(async () => {
    await client.terminate();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.commit({ kind: 'create', name: 'Client', color: 0, icon: 0, pinned: false, start: false });
  const recent = new Date();
  recent.setDate(recent.getDate() - 1);
  recent.setHours(12, 0, 0, 0);
  const older = new Date(2020, 1, 5, 12).getTime();
  function save(start: number, minutes: number, id?: number) {
    store.commit({ kind: 'save', projectId: 1, id, start, end: start + minutes * 60000, note: '' });
  }
  save(older, 20);
  save(recent.getTime(), 10);
  async function minutes(day: number) {
    const reply = await client.run({ kind: 'billing-report', query: { day, period: 'day' } });
    return reply.report!.totals.tracked / 60000;
  }
  assert.equal(await minutes(recent.getTime()), 10);
  assert.equal(await minutes(older), 20);
  assert.equal(await minutes(recent.getTime()), 10);
  save(recent.getTime(), 15, 2);
  assert.equal(await minutes(recent.getTime()), 15);

  // PRAGMA data_version only changes for writes by other connections.
  // The worker itself commits imports and restores.
  const file = join(dir, 'import.csv');
  const iso = (offset: number) => new Date(recent.getTime() + offset * 60000).toISOString();
  writeFileSync(file, 'Project,Start,End\nClient,' + iso(60) + ',' + iso(65));
  assert.equal((await client.run({ kind: 'csv-read', file })).transfer?.sessions, 1);
  const imported = await client.run({ kind: 'csv-commit' });
  assert.equal(await minutes(recent.getTime()), 20);
  const before = imported.status!.items.find((i) => i.kind === 'import')!;
  const revision = 1;
  const { preview } = await client.run({ kind: 'preview', file: before.file, revision });
  const restored = await client.run({ kind: 'restore', token: preview!.token, revision, resume: false });
  assert.equal(restored.restored, true);
  assert.equal(await minutes(recent.getTime()), 15);
});

test(
  'Worker exit resolves every pending job and respawns on the next request',
  { timeout: 10000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-worker-'));
    const file = join(dir, 'fixture.cjs');
    const client = new BackupClient(dir, file);
    t.after(async () => {
      await client.terminate();
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(
      file,
      "const {parentPort}=require('node:worker_threads');parentPort.once('message',()=>{throw Error('simulated crash')})",
    );
    const logged = t.mock.method(console, 'error', () => {});
    const launched = once(process, 'worker');
    const pending = Promise.all([client.run({ kind: 'create' }), client.run({ kind: 'automatic' })]);
    const [worker] = await launched;
    const [onExit] = worker.listeners('exit');
    const replies = await pending;
    assert.deepEqual(logged.mock.calls[0].arguments, ['Backup worker', 'simulated crash']);
    for (const reply of replies) assert.match(reply.error!, /process stopped/);
    writeFileSync(
      file,
      "const {parentPort}=require('node:worker_threads');parentPort.on('message',({id})=>parentPort.postMessage({id,reply:{status:{items:[],warning:''}}}))",
    );
    const list = client.run({ kind: 'list' });
    // Replay a stale exit notification while the replacement worker owns the list job.
    onExit(1);
    assert.deepEqual((await list).status, { items: [], warning: '' });
    await assert.rejects(
      client.run({ kind: 'preview', file: (() => {}) as unknown as string, revision: 1 }),
      /cloned/,
    );
  },
);

test(
  'BackupClient terminates a hung worker after its timeout and respawns cleanly',
  { timeout: 10000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-timeout-'));
    const file = join(dir, 'hang.cjs');
    const client = new BackupClient(dir, file, 500);
    t.after(async () => {
      await client.terminate();
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(file, "const {parentPort}=require('node:worker_threads');parentPort.on('message',()=>{});");
    const timedOut = await client.run({ kind: 'list' });
    assert.match(timedOut.error!, /process stopped/);
    writeFileSync(
      file,
      "const {parentPort}=require('node:worker_threads');parentPort.on('message',({id})=>parentPort.postMessage({id,reply:{status:{items:[],warning:''}}}))",
    );
    assert.deepEqual((await client.run({ kind: 'list' })).status, { items: [], warning: '' });
  },
);

test(
  'the backup worker refreshes cached snapshots after imports, restores and external writes',
  { timeout: 15000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-jobs-'));
    const client = new BackupClient(dir, join(import.meta.dirname, 'backup-worker.mjs'));
    const store = new Tracker(databasePath(dir));
    t.after(async () => {
      await client.terminate();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(client.folder, 'blocked');
    const started = once(process, 'worker');
    const initial = await client.run({ kind: 'list' });
    const [worker] = await started;
    const exited = once(worker, 'exit');
    assert.match(initial.status!.warning, /Cannot open/);
    rmSync(client.folder);
    assert.deepEqual(await client.run({ kind: 'folder' }), {});
    assert.deepEqual(await client.run({ kind: 'automatic' }), {});
    store.apply({ kind: 'create', name: 'Original', color: 0, icon: 0, pinned: false, start: false });
    const seen = new Set<string>();
    const checkAutomatic = async () => {
      const { status, error } = await client.run({ kind: 'automatic' });
      assert.ifError(error);
      const files = status!.items.filter((item) => item.kind === 'auto' && !seen.has(item.file));
      assert.equal(files.length, 1);
      seen.add(files[0].file);
      assert.deepEqual(readBackup(join(client.folder, files[0].file)).data, store.snapshot());
      assert.deepEqual(await client.run({ kind: 'automatic' }), {});
    };
    await checkAutomatic();

    const csv = join(dir, 'data.csv');
    assert.equal((await client.run({ kind: 'csv-write', file: csv })).transfer?.projects, 1);
    assert.match(readFileSync(csv, 'utf8'), /Original/);
    writeFileSync(csv, 'Project\nNew project');
    const input = { kind: 'csv-read', file: csv } as const;
    assert.equal((await client.run(input)).transfer?.projects, 1);
    await client.run({ kind: 'csv-cancel' });
    assert.match((await client.run({ kind: 'csv-commit' })).error!, /Choose the CSV again/);
    assert.equal(store.snapshot().projects.length, 1);
    await client.run(input);
    const imported = await client.run({ kind: 'csv-commit' });
    assert.equal(imported.transfer?.projects, 1);
    assert.equal(store.snapshot().projects.length, 2);
    const before = imported.status!.items.find((item) => item.kind === 'import')!;
    await checkAutomatic();

    const revision = 7;
    const external = await client.run({ kind: 'external', file: join(client.folder, before.file), revision });
    assert.equal(external.preview?.projects, 1);
    const { preview } = await client.run({ kind: 'preview', file: before.file, revision });
    assert.equal(preview?.revision, revision);
    const restored = await client.run({ kind: 'restore', token: preview!.token, revision, resume: false });
    assert.equal(restored.restored, true);
    assert.deepEqual(
      store.snapshot().projects.map((p) => p.name),
      ['Original'],
    );
    await checkAutomatic();

    // The shared reporting window excludes notes. A note-only edit must
    // still change the automatic backup and its verified checksum.
    const end = Date.now();
    store.commit({ kind: 'save', projectId: 1, start: end - 60000, end, note: 'Original note' });
    await checkAutomatic();
    store.commit({ kind: 'save', ...store.snapshot().entries[0], note: 'Revised note' });
    await checkAutomatic();

    const manual = await client.run({ kind: 'create' });
    const file = manual.status!.items.find((item) => item.kind === 'manual')!.file;
    const deleted = await client.run({ kind: 'delete', file });
    assert.equal(
      deleted.status!.items.some((item) => item.file === file),
      false,
    );
    const disabled = await client.run({ kind: 'destination', folder: null, cleanup: false });
    assert.equal(disabled.status!.destination, undefined);
    assert.deepEqual(await client.run({ kind: 'close' }), {});
    assert.deepEqual(await exited, [0]);
  },
);

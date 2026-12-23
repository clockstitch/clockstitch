import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BackupClient, type WorkerFailure } from '../src/backup-client';
import type { State } from '../src/model';
import { databasePath } from '../src/profile';
import { restoreSelected } from '../src/restore';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-interrupted-'));
  let published: State | undefined;
  const service = new Service(new Tracker(databasePath(dir)), (state) => (published = state));
  const client = new BackupClient(dir, join(import.meta.dirname, 'faulty-worker.mjs'));
  const failures: WorkerFailure[] = [];
  client.onFailure = (failure) => failures.push(failure);
  t.after(async () => {
    await client.terminate();
    service.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const add = (name: string) =>
    service.dispatch(service.snapshot().revision, { kind: 'create', name, color: 0, icon: 0, start: false });
  const fault = (at?: string) => writeFileSync(join(dir, 'fault.json'), JSON.stringify({ at }));
  const names = (state?: State) => state?.projects.map((p) => p.name);
  return { dir, service, client, failures, add, fault, names, published: () => published };
}

for (const [at, applied] of [
  ['before commit', false],
  ['after commit', true],
] as const) {
  test(`a worker that stops ${at} of a restore is reported truthfully`, async (t) => {
    const { dir, service, client, add, fault, names, published } = fixture(t);
    add('Backed up');
    const saved = (await client.run({ kind: 'create' })).status!.items[0];
    add('Newer');
    const { revision } = service.snapshot();
    const { preview } = await client.run({ kind: 'preview', file: saved.file, revision });
    fault(at);
    const restore = restoreSelected(service, client, dir, { token: preview!.token, resume: false });
    if (applied) {
      const reply = await restore;
      assert.equal(reply.restored, true);
      assert.match(reply.notice!, /was restored, but the backup process stopped/);
    } else await assert.rejects(restore, /Your current data is unchanged/);
    fault();
    const expected = applied ? ['Backed up'] : ['Backed up', 'Newer'];
    assert.deepEqual(names(service.snapshot()), expected);
    assert.deepEqual(names(published()), expected);
    assert.equal(service.snapshot().revision, revision + Number(applied));
    // The app is unlocked and the next worker is healthy.
    add('Next');
    assert.equal((await client.run({ kind: 'automatic' })).status!.warning, '');
  });

  test(`a worker that stops ${at} of an import is reported truthfully`, async (t) => {
    const { dir, service, client, add, fault, names } = fixture(t);
    add('First');
    const csv = join(dir, 'import.csv');
    writeFileSync(csv, 'Project\nImported');
    await client.run({ kind: 'csv-read', file: csv });
    fault(at);
    const imported = service.restoreWith(async () => {
      const reply = await client.run({ kind: 'csv-commit' });
      if (!reply.transfer) throw Error(reply.error);
    });
    if (applied) assert.equal(await imported, false);
    else await assert.rejects(imported, /before the import finished. Nothing was imported/);
    fault();
    assert.deepEqual(names(service.snapshot()), applied ? ['First', 'Imported'] : ['First']);
    add('Next');
  });
}

test('a failed job without a commit keeps the revision, so open forms survive', async (t) => {
  const { service, add } = fixture(t);
  add('First');
  const { revision } = service.snapshot();
  await assert.rejects(
    service.restoreWith(async () => {
      throw Error('not found');
    }),
    /not found/,
  );
  assert.equal(service.snapshot().revision, revision);
  assert.equal(await service.restoreWith(async () => {}), true);
  service.refresh();
  assert.equal(service.snapshot().revision, revision + 2);
});

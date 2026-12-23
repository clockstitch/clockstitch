import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { Tracker } from '../src/store';
import { Service } from '../src/service';
import { Backups, readBackup } from '../src/backups';
import { addDays, weekStart, summary, receiveUpdate, type Action, type StateUpdate } from '../src/model';

const project = { kind: 'create', name: 'First', start: false, color: 2, icon: 1, pinned: true } as const;

test('committed timer updates match SQLite on parallel starts, switches and week changes', (t) => {
  let now = new Date(2026, 11, 10, 12).getTime();
  const db = new Tracker(':memory:', () => now);
  const updates: StateUpdate[] = [];
  const service = new Service(db, (state, patch) => {
    const { pending, revision, undo } = state;
    updates.push(patch ? { ...patch, pending, revision, undo } : state);
  });
  t.after(() => service.close());
  let view = service.snapshot();
  const apply = (action: Action, rows?: number) => {
    service.dispatch(view.revision, action);
    const message = updates.at(-1)!;
    assert.equal('changed' in message ? message.changed.length : undefined, rows);
    const next = receiveUpdate(view, message);
    const { undo } = service.snapshot();
    assert.deepEqual(next, {
      ...db.current(),
      revision: view.revision + 1,
      pending: null,
      ...(undo && { undo }),
    });
    view = next!;
  };
  for (const name of ['First', 'Second', 'Third']) apply({ ...project, name }, 0);
  const before = view;
  apply({ kind: 'start', id: 1 }, 1);
  apply({ kind: 'start', id: 2, mode: 'parallel' }, 1);
  assert.equal(receiveUpdate(before, updates.at(-1)!), undefined);
  assert.equal(receiveUpdate(view, updates.at(-2)!), view);
  apply({ kind: 'start', id: 3, mode: 'switch' }, 3);
  apply({ kind: 'stop', id: 3 }, 1);
  apply({ kind: 'stopAll' }, 0);
  apply({ kind: 'start', id: 3 }, 1);
  now = addDays(now, 21);
  apply({ kind: 'stopAll' });
  assert.equal(view.entries.length, 1);
  assert.deepEqual(receiveUpdate(before, updates.at(-1)!), view);
});

for (const phase of ['timer', 'backup', 'restore']) {
  test('forced shutdown during ' + phase + ' preserves the last commit and usable backups', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-crash-'));
    const connections: Tracker[] = [];
    t.after(() => {
      for (const db of connections) db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    });
    const file = join(dir, 'clockstitch.sqlite');
    const store = new Tracker(file);
    const b = new Backups(dir, store);
    store.apply(project);
    const saved = b.create('manual');
    const before = store.apply({ ...project, name: 'Second' });
    store.close();
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'tests/crash-child.mjs', dir, phase], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.ifError(child.error);
    assert.notEqual(child.status, 0, child.stderr);
    assert.equal(readFileSync(join(dir, 'boundary'), 'utf8'), phase);
    const db = new Tracker(file);
    connections.push(db);
    const backups = new Backups(dir, db);
    if (phase === 'timer') {
      assert.equal(db.snapshot().entries.length, 1);
      assert.equal(db.snapshot().entries[0].end, null);
      assert.equal(db.apply({ kind: 'stopAll' }).entries.length, 1);
    } else assert.deepEqual(db.snapshot(), before);
    if (phase === 'backup') assert.ok(readdirSync(b.folder).some((name) => name.endsWith('.partial')));
    if (phase === 'restore') assert.ok(readdirSync(dir).some((name) => name.endsWith('.partial')));
    writeFileSync(join(b.folder, 'other.partial'), 'unrelated');
    const unrelated = '.Clockstitch-restore-other.partial';
    writeFileSync(join(dir, unrelated), 'unrelated');
    backups.clearInterrupted();
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith('.partial')),
      [unrelated],
    );
    assert.deepEqual(
      readdirSync(b.folder).filter((f) => f.endsWith('.partial')),
      ['other.partial'],
    );
    assert.equal(readBackup(join(b.folder, saved.file)).data.projects.length, 1);
    if (phase === 'restore') {
      const safety = backups.status().items.find((i) => i.kind === 'safety');
      assert.ok(safety);
      assert.deepEqual(readBackup(join(b.folder, safety.file)).data, before);
    }
    assert.equal(backups.automatic(db.snapshot()), true);
    assert.equal(backups.status().warning, '');
  });
}
test('bounded snapshots retain long timers, cross-week entries and complete historical totals', (t) => {
  const now = new Date(2026, 11, 10, 12).getTime(),
    old = addDays(weekStart(now), -98);
  const db = new Tracker(':memory:', () => now);
  t.after(() => db.close());
  db.apply(project);
  db.apply({ ...project, name: 'Second' });
  db.apply({ kind: 'save', projectId: 1, start: old - 1000, end: old + 3000, note: 'crossing' });
  db.apply({ kind: 'save', projectId: 1, start: old + 6000, end: old + 7000, note: 'old' });
  db.apply({ kind: 'start', id: 2 });
  db.apply({ kind: 'save', id: 3, projectId: 2, start: old - 2000, end: null, note: 'long' });
  const service = new Service(db, () => {});
  const state = service.snapshot();
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].note, 'long');
  const history = service.history(old, state.revision);
  assert.deepEqual(
    history.map((e) => e.note),
    ['old', 'crossing'],
  );
  const report = (entries: typeof history) => summary(entries, old, addDays(old, 7), now);
  assert.deepEqual(report([...state.entries, ...history]), report(db.snapshot().entries));
  assert.throws(() => service.history(NaN, 0), /Invalid date/);
  service.dispatch(0, { kind: 'delete', id: 2 });
  assert.throws(() => service.history(old, 0), /changed/);
  assert.equal(service.history(old, 1).length, 1);
});
test('Sunday reports agree for the connector and older weeks without double-counting', async (t) => {
  const now = new Date(2026, 11, 13, 18).getTime();
  const db = new Tracker(':memory:', () => now);
  const service = new Service(
    db,
    () => {},
    45000,
    undefined,
    () => now,
  );
  t.after(() => service.close());
  const act = (a: Action) => service.dispatch(service.snapshot().revision, a);
  act(project);
  act({ kind: 'connect', name: 'Work' });
  for (const weeks of [0, -4]) {
    for (const days of [-1, 0, 6]) {
      const start = addDays(now, weeks * 7 + days) - 3600000;
      if (start > now) continue;
      act({ kind: 'save', projectId: 1, start, end: start + 3000, note: String(days) });
    }
  }
  const report = async () =>
    service.tool(
      'Local MCP',
      { op: 'report', period: 'week' },
      new AbortController().signal,
      service.connectionCode(1),
    );
  const older = () => service.history(addDays(now, -28), service.snapshot().revision).map((e) => e.note);
  assert.deepEqual(older(), ['0', '-1']);
  assert.equal(((await report()) as { elapsedMs: number }).elapsedMs, 6000);
  act({ kind: 'settings', key: 'sundayStart', value: true });
  assert.deepEqual(older(), ['6', '0']);
  const r = (await report()) as { elapsedMs: number; from: string };
  assert.equal(r.elapsedMs, 3000);
  assert.equal(Date.parse(r.from), new Date(2026, 11, 13).getTime());
});
test('backup restore serializes mutations and approvals and unlocks after failure', async (t) => {
  const db = new Tracker(':memory:');
  const svc = new Service(db, () => {});
  t.after(() => svc.close());
  svc.dispatch(0, project);
  let finish!: () => void;
  const delay = new Promise<void>((r) => {
    finish = r;
  });
  const job = svc.restoreWith(() => delay);
  assert.throws(() => svc.dispatch(1, { kind: 'start', id: 1 }), /Restore in progress/);
  await assert.rejects(
    svc.tool('Local MCP', { op: 'start', id: 1 }, new AbortController().signal),
    /Restore in progress/,
  );
  await assert.rejects(
    svc.restoreWith(async () => {}),
    /pending/,
  );
  finish();
  await job;
  assert.equal(svc.snapshot().revision, 2);
  await assert.rejects(
    svc.restoreWith(async () => {
      throw Error('read failed');
    }),
    /read failed/,
  );
  svc.dispatch(2, { kind: 'start', id: 1 });
  assert.equal(svc.snapshot().entries.length, 1);
});

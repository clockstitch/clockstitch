import test from 'node:test';
import assert from 'node:assert/strict';
import { Tracker } from '../src/store';
import { Service } from '../src/service';
import { initialTerms } from '../src/billing-model';
import { addDays, weekStart, receiveUpdate, type Action, type Entry, type State } from '../src/model';

const project = { kind: 'create', name: 'North', start: false, color: 2, icon: 1, pinned: true } as const;
const now = new Date(2026, 11, 10, 12).getTime();

test('each edit patch reconstructs the committed live window, retaining unaffected rows', (t) => {
  const db = new Tracker(':memory:', () => now);
  db.commit(project);
  db.commit({ ...project, name: 'West' });
  let view: State;
  const service = new Service(db, (state, patch) => {
    assert.ok(patch);
    const { revision, pending, undo } = state;
    const next = receiveUpdate(view, { ...patch, revision, pending, undo });
    assert.deepEqual(next, {
      ...db.current(),
      revision: view.revision + 1,
      pending: null,
      ...(undo && { undo }),
    });
    assert.deepEqual(next, state);
    view = next!;
  });
  t.after(() => service.close());
  view = service.snapshot();
  const act = (action: Action) => service.dispatch(view.revision, action);
  const since = db.currentSince();
  const save = (projectId: number, start: number, id?: number) =>
    act({ kind: 'save', id, projectId, start, end: start + 500, note: ' Edited ' });
  save(1, now - 5000);
  const first = view.entries[0];
  save(2, now - 5000);
  assert.deepEqual(
    view.entries.map((e) => e.id),
    [2, 1],
  );
  save(2, now - 7000, 2);
  assert.equal(view.entries[0], first);
  assert.equal(view.entries[1].note, 'Edited');
  const entries = view.entries;
  const other = view.projects[1];
  act({ kind: 'update', id: 1, name: 'South', icon: 2, color: 4 });
  assert.equal(view.projects[1], other);
  act({ kind: 'archive', id: 1, archived: true });
  act({ kind: 'settings', key: 'sundayStart', value: true });
  assert.equal(view.entries, entries);
  save(2, since - 501, 2);
  assert.deepEqual(view.entries, [first]);
  save(2, since - 2000, 2);
  save(2, since - 500, 2);
  assert.equal(view.entries.length, 2);
  save(2, since - 3000);
  act({ kind: 'delete', id: 3 });
  act({ kind: 'delete', id: 2 });
  act({ kind: 'start', id: 2 });
  act({ kind: 'save', id: 4, projectId: 2, start: now - 1000, end: 'now', note: 'Stopped' });
  assert.equal(view.entries[1], first);
  act({ kind: 'start', id: 2 });
  act({ ...project, name: 'Southwest', start: true, mode: 'switch' });
  assert.equal(view.projects[1], other);
  assert.deepEqual(
    view.entries.filter((e) => e.end === null).map((e) => e.projectId),
    [3],
  );
});

test('published edits include committed overrides and reload changed billing policies', (t) => {
  const db = new Tracker(':memory:', () => now);
  let view: State;
  const service = new Service(db, (state, patch) => {
    const { revision, pending, undo } = state;
    const update = patch ? { ...patch, revision, pending, undo } : state;
    view = receiveUpdate(view, update)!;
    assert.deepEqual(view, { ...db.current(), revision, pending: null, ...(undo && { undo }) });
    assert.deepEqual(view, state);
  });
  t.after(() => service.close());
  view = service.snapshot();
  const act = (action: Action) => service.dispatch(view.revision, action);
  const billing = { effective: '2026-12-01', terms: { ...initialTerms, billable: true, rate: 75 } };
  act({ ...project, billing });
  const save = { kind: 'save', projectId: 1, start: now - 60000, end: now, note: '' } as const;
  act({ ...save, billableMinutes: 15 });
  assert.equal(view.entries[0].billableMinutes, 15);
  act({ ...save, id: 1, billableMinutes: 0 });
  act({ ...save, id: 1, note: 'No charge' });
  assert.equal(view.entries[0].billableMinutes, 0);
  act({ ...save, id: 1, billableMinutes: null });
  assert.ok(!('billableMinutes' in view.entries[0]));
  act({ kind: 'hideAmounts', value: true });
  assert.equal(view.billing?.hideAmounts, true);
});

test('removing weeks away keeps the entry that ended before the live window out of it', (t) => {
  let at = now;
  const db = new Tracker(':memory:', () => at);
  let view: State;
  const service = new Service(
    db,
    (state, patch) => {
      const { revision, pending, undo } = state;
      view = receiveUpdate(view, patch ? { ...patch, revision, pending, undo } : state)!;
      assert.deepEqual(view, { ...db.current(), revision, pending: null, ...(undo && { undo }) });
      assert.deepEqual(view, state);
    },
    undefined,
    undefined,
    () => at,
  );
  t.after(() => service.close());
  view = service.snapshot();
  service.dispatch(view.revision, { ...project, start: true });
  const [{ id, projectId, start }] = view.entries;
  const from = addDays(now, 1);
  const until = addDays(now, 19);
  at = until + 60000;
  service.refresh();
  const timers = [{ id, projectId, start }];
  service.dispatch(view.revision, { kind: 'away', choice: 'remove', from, until, timers });
  assert.deepEqual(
    view.entries.map((e) => [e.start, e.end]),
    [[until, null]],
  );
  assert.equal(service.history(from, view.revision).length, 1);
});

test('indexed time queries agree with all rows at ties, gaps and week boundaries', (t) => {
  const db = new Tracker(':memory:', () => now);
  t.after(() => db.close());
  for (const name of ['North', 'West', 'South', 'East']) db.commit({ ...project, name });
  const first = addDays(weekStart(now), -49);
  const last = addDays(first, 7);
  const since = db.currentSince();
  const rows: Entry[] = [];
  const add = (projectId: number, start: number, end: number | null) =>
    rows.push({ id: rows.length + 1, projectId, start, end, note: '' });
  add(1, first - 5, first);
  add(1, first, first);
  add(1, first, first + 10);
  add(1, last - 1, last);
  add(1, last, last + 1);
  add(2, first - 10, first - 10);
  add(2, first - 10, first - 10);
  add(2, first - 10, last + 100);
  add(2, since - 100, since);
  add(3, first - 1, first - 1);
  add(3, first - 1, first - 1);
  add(3, first - 1, null);
  add(4, first - 100, since + 100);
  db.replace({ ...db.snapshot(), entries: rows }, now, true);
  const all = db.snapshot().entries;
  const edges = [
    0,
    first - 11,
    first - 10,
    first - 1,
    first,
    first + 1,
    first + 10,
    last - 1,
    last,
    last + 1,
    last + 100,
    since,
    now,
  ];
  for (const from of edges) {
    for (const sunday of [false, true]) {
      const start = weekStart(from, sunday);
      assert.deepEqual(
        db.history(from, since, sunday),
        all.filter((e) => e.end !== null && e.end >= start && e.end < since && e.start < addDays(start, 7)),
      );
    }
    for (const until of edges.filter((edge) => edge >= from)) {
      const expected = all.filter((e) => e.start < until && (e.end === null || e.end > from));
      const byId = (a: Entry, b: Entry) => a.id - b.id;
      assert.deepEqual(db.entriesBetween(from, until).sort(byId), expected.sort(byId));
      for (const p of [1, 2, 3, 4]) {
        const touching = all.filter(
          (e) => e.projectId === p && e.start <= until && (e.end === null || e.end >= from),
        );
        const matches = [...db.importEntries(p, from, until)];
        assert.deepEqual(
          matches.map((e) => e.start),
          matches.map((e) => e.start).sort((a, b) => a - b),
        );
        assert.deepEqual(
          matches.sort(byId),
          touching.sort(byId).map((e) => ({ ...e })),
        );
        for (const id of [0, ...rows.filter((e) => e.projectId === p).map((e) => e.id)]) {
          const neighbors = all.filter((e) => e.projectId === p && e.id !== id);
          const max = 8640000000000000;
          assert.deepEqual(db.editBounds(p, id, from, until), {
            earliest: Math.max(0, ...neighbors.filter((e) => e.start < until).map((e) => e.end ?? max)),
            latest: Math.min(
              max,
              ...neighbors.filter((e) => e.end === null || e.end > from).map((e) => e.start),
            ),
          });
          assert.equal(
            db.overlaps(p, from, until, id),
            expected.some((e) => e.id !== id && e.projectId === p),
          );
        }
      }
    }
  }
});

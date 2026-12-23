import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { initialTerms } from '../src/billing-model';
import type { Action } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const minute = 60000;
const noon = new Date(2026, 11, 10, 12).getTime();

function fixture(t: TestContext, names = ['North', 'South', 'West']) {
  let now = noon;
  const db = new Tracker(':memory:', () => now);
  names.forEach((name, i) =>
    db.commit({ kind: 'create', name, start: false, color: i, icon: i, pinned: false }),
  );
  const service = new Service(
    db,
    () => {},
    45000,
    undefined,
    () => now,
  );
  t.after(() => service.close());
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  const undo = () => act({ kind: 'undo', id: service.snapshot().undo!.id });
  const connect = () => {
    act({ kind: 'connect', name: 'Desk', access: 'routine' });
    const code = service.connectionCode(1);
    return (input: Parameters<Service['tool']>[1]) =>
      service.tool('Local MCP', input, new AbortController().signal, code);
  };
  return {
    db,
    service,
    act,
    undo,
    connect,
    offer: () => service.snapshot().undo,
    rows: () => db.snapshot().entries.map((e) => ({ ...e })),
    advance: (minutes: number) => (now += minutes * minute),
    time: () => now,
  };
}

test('undo reverses starting, switching, stopping and stopping all from the original starts', (t) => {
  const { act, undo, offer, rows, advance } = fixture(t);
  const started = act({ kind: 'start', id: 1 });
  assert.deepEqual(started, { id: 1, kind: 'start', projectId: 1, count: 1, resumes: [] });
  assert.deepEqual(offer(), started);
  undo();
  assert.deepEqual(rows(), []);
  assert.equal(offer(), undefined);

  act({ kind: 'start', id: 1 });
  advance(10);
  act({ kind: 'start', id: 2, mode: 'parallel' });
  const both = rows();
  advance(10);
  const switched = act({ kind: 'start', id: 3, mode: 'switch' });
  assert.equal(switched?.kind, 'switch');
  assert.equal(switched?.projectId, 3);
  assert.deepEqual(switched?.resumes.toSorted(), [noon, noon + 10 * minute]);
  advance(5);
  undo();
  assert.deepEqual(rows(), both);

  const stopped = act({ kind: 'stop', id: 1 });
  assert.deepEqual(stopped, { id: 5, kind: 'stop', projectId: 1, count: 1, resumes: [noon] });
  advance(30);
  undo();
  // The gap counts because the timer keeps its original start.
  assert.deepEqual(rows(), both);
  assert.equal(act({ kind: 'stopAll' })?.count, 2);
  undo();
  assert.deepEqual(rows(), both);
});

test('stopping timers saves the notes being typed for them in the same change', (t) => {
  const { act, undo, rows, advance } = fixture(t);
  act({ kind: 'start', id: 1, note: 'Before' });
  act({ kind: 'start', id: 2, mode: 'parallel' });
  const running = rows();
  const note = (id: number) => rows().find((e) => e.id === id)!.note;
  advance(5);
  // Only the timers that stop take their notes.
  act({
    kind: 'stop',
    id: 1,
    notes: [
      { id: 1, note: ' Typed ' },
      { id: 2, note: 'Still running' },
    ],
  });
  assert.deepEqual([note(1), note(2)], ['Typed', '']);
  undo();
  assert.deepEqual(rows(), running);
  act({ kind: 'stopAll', notes: [{ id: 2, note: 'Second' }] });
  assert.deepEqual([note(1), note(2)], ['Before', 'Second']);
  undo();
  act({ kind: 'start', id: 3, mode: 'switch', notes: [{ id: 1, note: 'Switched' }] });
  assert.deepEqual([note(1), note(2), note(3)], ['Switched', '', '']);
  undo();
  const project = { name: 'East', color: 3, icon: 3, pinned: false };
  act({ kind: 'create', ...project, start: true, mode: 'switch', notes: [{ id: 2, note: 'New work' }] });
  assert.deepEqual([note(1), note(2)], ['Before', 'New work']);
  assert.throws(() => act({ kind: 'stopAll', notes: [{ id: 3, note: 'x'.repeat(501) }] }));
});

test('undo restores edits, deletions and discarded timers with their notes, IDs and overrides', (t) => {
  const { act, undo, rows, advance, db } = fixture(t);
  const terms = { ...initialTerms, billable: true };
  act({
    kind: 'update',
    id: 1,
    name: 'North',
    color: 0,
    icon: 0,
    billing: { effective: '2026-01-01', terms },
  });
  const save = { kind: 'save', projectId: 1, start: noon - 60 * minute, end: noon, note: 'Call' } as const;
  assert.equal(act({ ...save, billableMinutes: 0 })?.kind, 'add');
  const original = rows();
  const edited = { ...save, id: 1, projectId: 2, end: noon - minute, note: '', billableMinutes: null };
  assert.equal(act(edited)?.kind, 'edit');
  undo();
  assert.deepEqual(rows(), original);
  // Archived projects keep their entries, so a deletion there can be undone too.
  act({ kind: 'archive', id: 1, archived: true });
  assert.equal(act({ kind: 'delete', id: 1 })?.kind, 'delete');
  assert.deepEqual(rows(), []);
  undo();
  assert.deepEqual(rows(), original);

  act({ kind: 'start', id: 2 });
  const [timer] = rows();
  act({ kind: 'save', ...timer, note: 'Keep this' });
  advance(45);
  const before = rows();
  assert.throws(() => act({ kind: 'discard', id: 1 }), /no longer running/);
  assert.equal(act({ kind: 'discard', id: timer.id })?.kind, 'discard');
  assert.deepEqual(rows(), original);
  undo();
  assert.deepEqual(rows(), before);
  assert.equal(db.entry(timer.id)?.note, 'Keep this');
  // Ending a timer in the past from its editor counts as a stop.
  const stopped = act({ kind: 'save', ...timer, end: timer.start + minute, note: 'Forgot' });
  assert.deepEqual([stopped?.kind, stopped?.resumes], ['stop', [timer.start]]);
  undo();
  assert.deepEqual(rows(), before);
});

test('undo survives unrelated changes and ends when a row or its project changes', (t) => {
  const { act, undo, offer, rows, advance } = fixture(t);
  act({ kind: 'start', id: 1 });
  const running = rows();
  advance(5);
  const stop = act({ kind: 'stop', id: 1 })!;
  act({ kind: 'settings', key: 'seconds', value: false });
  act({ kind: 'create', name: 'East', start: false, color: 1, icon: 1 });
  act({ kind: 'stop', id: 2 });
  assert.deepEqual(offer(), stop);
  act({ kind: 'archive', id: 1, archived: true });
  assert.equal(offer(), undefined);
  assert.throws(() => act({ kind: 'undo', id: stop.id }), /no longer be undone/);
  act({ kind: 'archive', id: 1, archived: false });
  assert.equal(offer(), undefined, 'An offer that ended must not come back');

  act({ kind: 'delete', id: running[0].id });
  // A later change of the user's own takes its place.
  const next = act({ kind: 'start', id: 2 })!;
  assert.deepEqual(offer(), next);
  assert.throws(() => act({ kind: 'undo', id: next.id - 1 }), /no longer be undone/);
  undo();
  act({ kind: 'start', id: 2 });
  assert.equal(
    act({ kind: 'create', name: 'New', start: true, mode: 'switch', color: 1, icon: 1 }),
    undefined,
  );
  assert.equal(offer(), undefined);
});

test('undo never reverses or runs beside a later assistant change', async (t) => {
  const { act, offer, connect, advance } = fixture(t);
  const tool = connect();
  act({ kind: 'start', id: 1 });
  advance(1);
  await tool({ op: 'stop', id: 1 });
  assert.equal(offer(), undefined, 'The assistant changed the started row');
  act({ kind: 'start', id: 1 });
  advance(1);
  const stop = act({ kind: 'stop', id: 1 });
  advance(1);
  assert.deepEqual(offer(), stop);
  await tool({ op: 'start', id: 2 });
  assert.equal(offer(), undefined, 'Resuming would run beside a timer the user did not combine');
});

test('an approved assistant request leaves no undo offer for the user', async (t) => {
  const { act, offer, service, advance } = fixture(t);
  act({ kind: 'connect', name: 'Desk' });
  const code = service.connectionCode(1);
  act({ kind: 'start', id: 1 });
  const mine = offer();
  advance(1);
  const reply = service.tool('Local MCP', { op: 'start', id: 2 }, new AbortController().signal, code);
  const { pending } = service.snapshot();
  assert.equal(act({ kind: 'answer', request: pending!.id, decision: 'parallel' }), undefined);
  await reply;
  assert.deepEqual(offer(), mine, 'The user can still undo their own start');
});

test('undo stops at later time on the same project and never outlives a restore', async (t) => {
  const { act, offer, db, service, advance, rows } = fixture(t);
  act({ kind: 'start', id: 1 });
  advance(5);
  act({ kind: 'stop', id: 1 });
  advance(5);
  // Another writer, such as a CSV import, can add time in the gap.
  db.append({
    skipped: 0,
    projects: [],
    entries: [{ project: 'North', start: noon + 6 * minute, end: noon + 7 * minute, note: '' }],
  });
  const { id } = offer()!;
  const before = rows();
  assert.throws(() => act({ kind: 'undo', id }), /no longer be undone/);
  assert.deepEqual(rows(), before);
  act({ kind: 'delete', id: 2 });
  assert.ok(offer());
  await service.restoreWith(async () => {
    assert.ok(service.replacing);
    assert.throws(() => act({ kind: 'stopAll' }), /Restore in progress/);
  });
  assert.equal(offer(), undefined);
});

test('a running timer can move to another project only when that time is free', (t) => {
  const { act, rows, advance, undo } = fixture(t);
  act({ kind: 'start', id: 1 });
  advance(30);
  act({ kind: 'start', id: 2, mode: 'parallel' });
  const [other, timer] = rows();
  const move = (projectId: number) => act({ kind: 'save', ...timer, projectId });
  assert.throws(() => move(2), /already has a running timer/);
  act({ kind: 'archive', id: 3, archived: true });
  assert.throws(() => move(3), /Restore that project/);
  act({ kind: 'archive', id: 3, archived: false });
  act({ kind: 'save', projectId: 3, start: noon + minute, end: noon + 2 * minute, note: '' });
  assert.throws(() => move(3), /already has a time entry/);
  assert.deepEqual(rows().slice(-1), [timer]);
  act({ kind: 'delete', id: 3 });
  assert.equal(move(3)?.kind, 'edit');
  assert.deepEqual(
    rows().map((e) => [e.projectId, e.start, e.end]),
    [
      [2, other.start, null],
      [3, noon, null],
    ],
  );
  undo();
  assert.deepEqual(rows(), [other, timer]);
  // Earlier time can go to a project whose timer started later.
  act({ kind: 'save', ...timer, projectId: 2, end: noon + 30 * minute });
  assert.equal(rows().filter((e) => e.projectId === 2).length, 2);
});

test('removing time away splits every affected timer and undo puts them back', (t) => {
  const { act, rows, advance, undo, time } = fixture(t);
  act({ kind: 'start', id: 1 });
  act({ kind: 'save', ...rows()[0], note: 'Draft' });
  advance(20);
  act({ kind: 'start', id: 2, mode: 'parallel' });
  const from = time();
  advance(5);
  act({ kind: 'start', id: 3, mode: 'parallel' });
  advance(55);
  const until = time();
  advance(3);
  const before = rows();
  const timers = before.map(({ id, projectId, start }) => ({ id, projectId, start }));
  const away = (choice: 'remove' | 'stop') => act({ kind: 'away', choice, from, until, timers });
  const removed = away('remove');
  assert.deepEqual([removed?.kind, removed?.count], ['removeAway', 2]);
  assert.deepEqual(
    rows()
      .map((e) => [e.projectId, e.start, e.end, e.note])
      .toSorted(),
    [
      [1, noon, from, 'Draft'],
      [1, until, null, 'Draft'],
      // Started as the user left, so nothing before it is worth keeping.
      [2, until, null, ''],
      // Started while the user was away.
      [3, from + 5 * minute, null, ''],
    ].toSorted(),
  );
  undo();
  assert.deepEqual(rows(), before);
  const stopped = away('stop');
  assert.deepEqual([stopped?.kind, stopped?.count, stopped?.resumes.length], ['stopAway', 2, 2]);
  assert.deepEqual(
    rows()
      .map((e) => [e.projectId, e.end])
      .toSorted(),
    [
      [1, from],
      [2, from],
      [3, null],
    ],
  );
  undo();
  assert.deepEqual(rows(), before);
});

test('answers about time away skip timers that stopped or changed and reject impossible times', (t) => {
  const { act, rows, advance, offer } = fixture(t);
  act({ kind: 'start', id: 1 });
  act({ kind: 'start', id: 2, mode: 'parallel' });
  advance(10);
  const from = noon + 5 * minute;
  const until = noon + 9 * minute;
  const timers = rows().map(({ id, projectId, start }) => ({ id, projectId, start }));
  const away = (range = { from, until }) => act({ kind: 'away', choice: 'remove', ...range, timers });
  assert.throws(() => away({ from, until: noon + 11 * minute }), /system clock/);
  assert.throws(() => away({ from: until, until: from }), /system clock/);
  act({ kind: 'stop', id: 1 });
  const stopped = rows().find((e) => e.projectId === 1);
  assert.equal(away()?.count, 1);
  assert.deepEqual(
    rows().find((e) => e.projectId === 1),
    stopped,
  );
  const last = offer();
  const before = rows();
  assert.throws(() => away(), /stopped or changed/);
  assert.deepEqual(rows(), before);
  assert.deepEqual(offer(), last);
});

// A request names what it would change. Only a change to that may cancel it.
test('discard, away time and undo cancel a pending request only when they affect it', async (t) => {
  const { act, undo, service, advance, rows } = fixture(t);
  act({ kind: 'connect', name: 'Desk' });
  const code = service.connectionCode(1);
  act({ kind: 'start', id: 1 });
  advance(1);
  act({ kind: 'start', id: 2, mode: 'parallel' });
  advance(60);
  // Observe a rejection at once. Each case checks the outcome later.
  const ask = () =>
    service.tool('Local MCP', { op: 'stop', id: 1 }, new AbortController().signal, code).then(
      () => 'done',
      (error: Error) => error.message,
    );
  const change = (name: string, projectId: number) => {
    const { id, start } = rows().find((e) => e.projectId === projectId && e.end === null)!;
    if (name === 'discard') return act({ kind: 'discard', id });
    const from = start + 5 * minute;
    return act({
      kind: 'away',
      choice: 'remove',
      from,
      until: from + 5 * minute,
      timers: [{ id, projectId, start }],
    });
  };
  for (const name of ['discard', 'away']) {
    const before = ask();
    const { id } = service.snapshot().pending!;
    change(name, 2);
    assert.equal(service.snapshot().pending?.id, id, name + ' elsewhere');
    undo();
    assert.equal(service.snapshot().pending?.id, id, 'undo elsewhere');
    change(name, 1);
    assert.equal(service.snapshot().pending, null, name);
    assert.match(await before, /Request again/);
    if (name === 'away') {
      // Undo puts another row in the place of the timer the request named.
      const after = ask();
      assert.ok(service.snapshot().pending);
      undo();
      assert.equal(service.snapshot().pending, null);
      assert.match(await after, /Request again/);
    } else undo();
  }
});

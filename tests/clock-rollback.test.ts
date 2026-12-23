import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Action, StateUpdate } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const minute = 60_000;
const hour = 60 * minute;
const noon = Date.UTC(2026, 5, 10, 12);

// The wall clock and the steady clock move separately, as in the app.
function fixture(t: TestContext) {
  let wall = noon;
  let steady = 5000;
  const store = new Tracker(
    ':memory:',
    () => wall,
    () => steady,
  );
  const updates: StateUpdate[] = [];
  const service = new Service(
    store,
    (state, patch) =>
      updates.push(patch ? { ...patch, revision: state.revision, pending: state.pending } : state),
    45000,
    undefined,
    () => wall,
  );
  t.after(() => service.close());
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  for (const name of ['One', 'Two']) act({ kind: 'create', name, color: 0, icon: 0, start: false });
  const work = (ms: number) => {
    wall += ms;
    steady += ms;
  };
  const setClock = (ms: number) => (wall += ms);
  const entries = () =>
    store
      .snapshot()
      .entries.map(({ projectId, start, end }) => ({ projectId, start, end }))
      .sort((a, b) => a.projectId - b.projectId);
  // No entry may ever end in the future or overlap another in its project.
  const check = () => {
    for (const a of entries()) {
      assert.ok(a.start <= wall && (a.end ?? wall) <= wall, JSON.stringify(a));
      for (const b of entries())
        if (a.projectId === b.projectId && a.start < b.start) assert.ok(a.end! <= b.start);
    }
  };
  return { store, service, updates, act, work, setClock, entries, check, now: () => wall };
}

const stops: Record<string, (f: ReturnType<typeof fixture>) => unknown> = {
  stop: ({ act }) => act({ kind: 'stop', id: 1 }),
  'stop all': ({ act }) => act({ kind: 'stopAll' }),
  switch: ({ act }) => act({ kind: 'start', id: 2, mode: 'switch' }),
  'save and stop': ({ act, store }) =>
    act({ kind: 'save', ...store.entry(1)!, end: 'now', note: 'Finished' }),
  'an assistant': async ({ act, service }) => {
    act({ kind: 'connect', name: 'Helper', access: 'routine' });
    const reply = await service.tool(
      'Local MCP',
      { op: 'stop', id: 1 },
      new AbortController().signal,
      service.connectionCode(1),
    );
    assert.match((reply as { warning: string }).warning, /clock moved back while “One”/);
  },
};

for (const [name, stop] of Object.entries(stops)) {
  test(`${name} keeps the counted time after the clock moved back past the start`, async (t) => {
    const f = fixture(t);
    f.act({ kind: 'start', id: 1 });
    f.work(4 * hour);
    f.setClock(-5 * hour);
    await stop(f);
    assert.deepEqual(f.entries()[0], { projectId: 1, start: f.now() - 4 * hour, end: f.now() });
    assert.match(f.updates.at(-1)!.notice!, /“One” was running. Clockstitch kept the 4h 00m/);
    f.check();
    // The next ordinary change must not repeat the warning.
    f.act({ kind: 'settings', key: 'seconds', value: false });
    assert.equal(f.updates.at(-1)!.notice, undefined);
  });
}

test('a clock that moved back but stays after the start does not shorten the entry', (t) => {
  const f = fixture(t);
  f.act({ kind: 'start', id: 1 });
  f.work(4 * hour);
  f.setClock(-3 * hour);
  f.act({ kind: 'stop', id: 1 });
  assert.deepEqual(f.entries(), [{ projectId: 1, start: noon - 3 * hour, end: noon + hour }]);
  f.check();
});

test('stop all adjusts only the timers that ran while the clock moved back', (t) => {
  const f = fixture(t);
  f.act({ kind: 'start', id: 1 });
  f.work(2 * hour);
  f.setClock(-hour);
  f.act({ kind: 'start', id: 2, mode: 'parallel' });
  const second = f.now();
  f.work(hour);
  f.act({ kind: 'stopAll' });
  assert.deepEqual(f.entries(), [
    { projectId: 1, start: f.now() - 3 * hour, end: f.now() },
    { projectId: 2, start: second, end: f.now() },
  ]);
  assert.doesNotMatch(f.updates.at(-1)!.notice!, /Two/);
  f.check();
});

test('ordinary synchronization, drift and sleep never change an entry', (t) => {
  const f = fixture(t);
  f.act({ kind: 'start', id: 1 });
  f.work(8 * hour);
  f.setClock(-4000);
  f.act({ kind: 'stop', id: 1 });
  assert.deepEqual(f.entries(), [{ projectId: 1, start: noon, end: noon + 8 * hour - 4000 }]);
  assert.equal(f.updates.at(-1)!.notice, undefined);
  // A steady clock that pauses during sleep counts less than really passed.
  f.act({ kind: 'start', id: 2 });
  const start = f.now();
  f.work(hour);
  f.setClock(6 * hour);
  f.act({ kind: 'stop', id: 2 });
  assert.deepEqual(f.entries()[1], { projectId: 2, start, end: start + 7 * hour });
  assert.equal(f.updates.at(-1)!.notice, undefined);
});

test('time that would overlap an earlier entry is refused until the user sets a start', (t) => {
  const f = fixture(t);
  f.act({ kind: 'save', projectId: 1, start: noon - 2 * hour, end: noon - minute, note: '' });
  f.act({ kind: 'start', id: 1 });
  f.act({ kind: 'start', id: 2, mode: 'parallel' });
  f.work(4 * hour);
  f.setClock(-3 * hour);
  const before = f.store.snapshot();
  assert.throws(() => f.act({ kind: 'stop', id: 1 }), /“One” was running, so its time can’t be saved yet/);
  assert.throws(() => f.act({ kind: 'stopAll' }), /“One”/);
  const running = f.store.entry(2)!;
  assert.throws(() => f.act({ kind: 'save', ...running, end: 'now' }), /can’t be saved yet/);
  assert.deepEqual(f.store.snapshot(), before, 'A refusal must leave every timer running');
  const start = running.start - 30_000;
  f.act({ kind: 'save', ...running, start, end: 'now' });
  assert.deepEqual(f.store.entry(2)!.start, start);
  assert.equal(f.store.entry(2)!.end, f.now());
  f.check();
});

test('a timer from an earlier session is never extended by a guess', (t) => {
  const f = fixture(t);
  f.act({ kind: 'start', id: 1 });
  f.work(10 * hour);
  // Reopening the app starts watching the timer again.
  let steady = 0;
  const reopen = () => {
    const store = new Tracker(
      ':memory:',
      () => f.now(),
      () => steady,
    );
    t.after(() => store.close());
    store.replace(f.store.snapshot(), f.now(), true);
    store.current();
    return store;
  };
  const past = reopen();
  steady = hour;
  f.setClock(-2 * hour);
  past.commit({ kind: 'stop', id: 1 });
  assert.equal(past.entry(1)!.start, noon);
  assert.equal(past.entry(1)!.end, f.now());
  assert.match(past.clockNotice!, /moved back about 3h 00m while “One”/);
  // With the clock before the start there is no honest duration to store.
  const before = reopen();
  f.setClock(-9 * hour);
  assert.throws(() => before.commit({ kind: 'stop', id: 1 }), /set an earlier start/);
  assert.equal(before.entry(1)!.end, null);
  before.commit({ kind: 'save', ...before.entry(1)!, start: f.now() - hour, end: 'now' });
  assert.equal(before.entry(1)!.end! - before.entry(1)!.start, hour);
});

test('without a steady clock a stop before the start is refused instead of saved as zero', (t) => {
  let now = noon;
  const store = new Tracker(':memory:', () => now);
  t.after(() => store.close());
  store.commit({ kind: 'create', name: 'A', color: 0, icon: 0, start: true });
  now -= hour;
  assert.throws(() => store.commit({ kind: 'stop', id: 1 }), /clock moved back/);
  assert.equal(store.entry(1)!.end, null);
  now = noon;
  store.commit({ kind: 'stop', id: 1 });
  assert.equal(store.entry(1)!.end, noon);
});

test('a reopened timer is watched from the moment it was resumed', async (t) => {
  const f = fixture(t);
  f.act({ kind: 'connect', name: 'Helper', access: 'routine' });
  f.act({ kind: 'start', id: 1 });
  f.work(hour);
  const signal = new AbortController().signal;
  await f.service.tool('Local MCP', { op: 'stop', id: 1 }, signal, f.service.connectionCode(1));
  f.act({ kind: 'undoAutomatic', id: f.service.snapshot().activity![0].id });
  f.work(hour);
  f.setClock(-90 * minute);
  f.act({ kind: 'stop', id: 1 });
  assert.match(f.updates.at(-1)!.notice!, /moved back about 1h 30m/);
  f.check();
});

test('an assistant that switches timers is told about the clock', async (t) => {
  const f = fixture(t);
  f.act({ kind: 'connect', name: 'Helper', access: 'ask' });
  f.act({ kind: 'start', id: 1 });
  f.work(2 * hour);
  f.setClock(-3 * hour);
  const reply = f.service.tool(
    'Local MCP',
    { op: 'start', id: 2 },
    new AbortController().signal,
    f.service.connectionCode(1),
  );
  const { id } = f.service.snapshot().pending!;
  f.act({ kind: 'answer', request: id, decision: 'switch' });
  const result = (await reply) as { warning: string; stopped: { start: string; end: string }[] };
  assert.match(result.warning, /clock moved back while “One”/);
  assert.equal(Date.parse(result.stopped[0].end) - Date.parse(result.stopped[0].start), 2 * hour);
  f.check();
});

test('undoing a stop restores the start that a clock change had moved', (t) => {
  const f = fixture(t);
  f.act({ kind: 'start', id: 1 });
  f.work(hour);
  f.setClock(-2 * hour);
  const offer = f.act({ kind: 'stop', id: 1 })!;
  assert.deepEqual(f.entries(), [{ projectId: 1, start: f.now() - hour, end: f.now() }]);
  f.act({ kind: 'undo', id: offer.id });
  assert.deepEqual(f.entries(), [{ projectId: 1, start: noon, end: null }]);
  // The time counted before the first stop is still known.
  f.work(hour);
  f.act({ kind: 'stop', id: 1 });
  assert.deepEqual(f.entries(), [{ projectId: 1, start: f.now() - 2 * hour, end: f.now() }]);
  assert.match(f.updates.at(-1)!.notice!, /kept the 2h 00m/);
  f.check();
});

test('removing time away is not mistaken for a clock that moved back', (t) => {
  for (const away of [0, hour]) {
    const f = fixture(t);
    f.act({ kind: 'start', id: 1 });
    // The user can leave at once or after working for a while.
    f.work(away);
    const from = f.now();
    f.work(hour);
    const until = f.now();
    f.work(5 * minute);
    const timers = [{ id: 1, projectId: 1, start: noon }];
    f.act({ kind: 'away', choice: 'remove', from, until, timers });
    assert.equal(f.updates.at(-1)!.notice, undefined);
    f.work(hour);
    f.act({ kind: 'stop', id: 1 });
    assert.equal(f.updates.at(-1)!.notice, undefined);
    assert.deepEqual(f.entries().at(away ? 0 : -1), {
      projectId: 1,
      start: until,
      end: until + hour + 5 * minute,
    });
    f.check();
  }
});

test('changing time away after the clock moved back keeps the start and says so', (t) => {
  for (const choice of ['remove', 'stop'] as const) {
    const f = fixture(t);
    f.act({ kind: 'start', id: 1 });
    f.work(3 * hour);
    f.setClock(-hour);
    const from = f.now();
    f.work(hour);
    const timers = [{ id: 1, projectId: 1, start: noon }];
    f.act({ kind: 'away', choice, from, until: f.now(), timers });
    assert.equal(f.store.entry(1)!.start, noon);
    assert.equal(f.store.entry(1)!.end, from);
    assert.match(f.updates.at(-1)!.notice!, /moved back about 1h 00m while “One”.*Check its time entry/);
    f.check();
  }
});

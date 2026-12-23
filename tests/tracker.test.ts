import test from 'node:test';
import { getEventListeners } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tracker } from '../src/store';
import { Service } from '../src/service';
import {
  type Action,
  type Entry,
  summary,
  nextMinuteDelay,
  dayStart,
  weekStart,
  addDays,
} from '../src/model';

function create(name: string, start = false): Action {
  return { kind: 'create', color: 0, icon: 0, pinned: false, name, start };
}
function fixture() {
  let now = 1000;
  const tracker = new Tracker(':memory:', () => now);
  for (const n of ['One', 'Two', 'Three', 'Four']) tracker.apply(create(n));
  return { tracker, advance: () => (now += 1000) };
}
function sample(projectId: number, start: number, end: number | null): Entry {
  return { projectId, start, end, note: '', id: 1 };
}
test('minute-only timers wake at wall, entry, project and parallel total boundaries', () => {
  const now = 600000;
  const active = sample(1, now - 10000, null);
  assert.equal(nextMinuteDelay([active], 0, now), 50000);
  assert.equal(nextMinuteDelay([sample(1, 0, 45000), active], 0, now), 5000);
  assert.equal(nextMinuteDelay([active, sample(2, now - 20000, null)], 0, now), 15000);
  // A completed overlap can make the extra project time roll over first.
  const prior = [sample(3, 0, 49000), sample(4, 0, 49000)];
  assert.equal(nextMinuteDelay([...prior, active, sample(2, now - 20000, null)], 0, now), 1000);
  const three = [active, sample(2, now - 20000, null), sample(3, now - 2000, null)];
  assert.equal(nextMinuteDelay(three, 0, now), 9334);
  assert.equal(nextMinuteDelay([sample(1, now - 121000, null)], now - 1000, now), 59000);
  assert.equal(nextMinuteDelay([sample(1, now, null)], 0, now), 1);
  assert.equal(nextMinuteDelay([sample(1, now + 900, null)], 0, now), 901);
  assert.equal(nextMinuteDelay([], 0, now + 59996), 4);
});
test('a minute-only timer refreshes twice a minute at most over a steady hour', () => {
  const entries = [sample(1, 17000, null)];
  let ticks = 0;
  for (let now = 60000; now < 3660000; now += nextMinuteDelay(entries, 0, now)) {
    assert.ok(now % 60000 === 0 || now % 60000 === 17000);
    assert.ok(++ticks <= 120);
  }
  assert.equal(ticks, 120);
});
test('starting a second project requires an explicit choice, including create and start', () => {
  const { tracker } = fixture();
  tracker.apply({ kind: 'start', id: 1 });
  const before = tracker.snapshot();
  assert.throws(() => tracker.apply({ kind: 'start', id: 2 }), /still running/);
  assert.throws(() => tracker.apply(create('Five', true)), /still running/);
  assert.deepEqual(tracker.snapshot(), before);
  assert.throws(
    () => tracker.apply({ kind: 'save', projectId: 2, start: 999, end: null, note: '' }),
    /Use Start/,
  );
  assert.throws(() => tracker.apply({ kind: 'archive', id: 1, archived: true }), /Stop/);
  assert.throws(() => tracker.apply({ kind: 'delete', id: before.entries[0].id }), /Stop the timer/);
  assert.deepEqual(tracker.snapshot(), before);
  tracker.close();
});
test('three concurrent timers are independent, repeated starts and stops are idempotent', () => {
  const { tracker, advance } = fixture();
  tracker.apply({ kind: 'start', id: 1 });
  advance();
  tracker.apply({ kind: 'start', id: 2, mode: 'parallel' });
  advance();
  tracker.apply({ kind: 'start', id: 3, mode: 'parallel' });
  advance();
  tracker.apply({ kind: 'start', id: 1, mode: 'switch' });
  assert.deepEqual(
    tracker.snapshot().entries.map((e) => e.end),
    [null, null, null],
  );
  tracker.apply({ kind: 'stop', id: 2 });
  advance();
  tracker.apply({ kind: 'stop', id: 2 });
  assert.deepEqual(
    tracker.snapshot().entries.map((e) => e.end),
    [null, 4000, null],
  );
  tracker.apply({ kind: 'stopAll' });
  assert.deepEqual(
    tracker.snapshot().entries.map((e) => e.end),
    [5000, 4000, 5000],
  );
  tracker.close();
});
test('a switch closes all active sessions at the exact instant of the new start', () => {
  const { tracker, advance } = fixture();
  tracker.apply({ kind: 'start', id: 1 });
  advance();
  tracker.apply({ kind: 'start', id: 2, mode: 'parallel' });
  advance();
  const snapshot = tracker.apply({ kind: 'start', id: 3, mode: 'switch' });
  assert.deepEqual(
    snapshot.entries.map((e) => [e.projectId, e.start, e.end]),
    [
      [3, 3000, null],
      [2, 2000, 3000],
      [1, 1000, 3000],
    ],
  );
  tracker.close();
});
test('switch rolls back if a clock adjustment makes the start invalid', () => {
  let t = 10000;
  const db = new Tracker(':memory:', () => t);
  db.apply(create('First'));
  db.apply(create('Other'));
  db.apply({ kind: 'save', projectId: 2, start: 500, end: 9000, note: '' });
  db.apply({ kind: 'start', id: 1 });
  t = 8000;
  assert.throws(() => db.apply({ kind: 'start', id: 2, mode: 'switch' }), /system clock/);
  assert.equal(db.snapshot().entries[0].end, null);
  db.close();
});
test('manual intervals can touch, cannot overlap in one project, and are preserved by archiving', () => {
  const { tracker } = fixture();
  const log = (projectId: number, start: number, end: number) =>
    tracker.apply({ kind: 'save', projectId, start, end, note: 'Draft' });
  log(1, 100, 300);
  log(1, 300, 500);
  log(2, 100, 500);
  assert.throws(() => log(1, 200, 400), /already/);
  assert.throws(() => log(1, 200, 100), /after/);
  assert.throws(() => log(1, 600, 1200), /future/);
  tracker.apply({ kind: 'archive', id: 1, archived: true });
  assert.throws(() => tracker.apply({ kind: 'start', id: 1 }), /Restore/);
  assert.throws(() => tracker.apply(create(' one ')), /already in use/);
  assert.equal(tracker.snapshot().entries.length, 3);
  tracker.close();
});
test('stale edits and invalid control actions leave stored data unchanged', (t) => {
  const { tracker } = fixture();
  t.after(() => tracker.close());
  const save = { kind: 'save', projectId: 1, start: 100, end: 200, note: 'Original' } as const;
  const { id } = tracker.apply(save).entries[0];
  tracker.apply({ kind: 'archive', id: 2, archived: true });
  const before = tracker.snapshot();
  assert.throws(() => tracker.apply({ ...save, id, projectId: 2 }), /Restore that project first/);
  assert.throws(() => tracker.apply({ kind: 'start', id: 99 }), /project no longer exists/);
  assert.throws(
    // @ts-expect-error Legacy settings cannot grant access.
    () => tracker.apply({ kind: 'settings', key: 'control', value: true }),
    { name: 'ZodError' },
  );
  assert.throws(
    () => tracker.apply({ kind: 'answer', request: 'stale', decision: 'allow' }),
    /no active request/,
  );
  assert.deepEqual(tracker.snapshot(), before);
  tracker.apply({ kind: 'delete', id });
  assert.throws(() => tracker.apply({ ...save, id, note: 'Edited' }), /entry no longer exists/);
  assert.deepEqual(tracker.snapshot().entries, []);
});

test('history includes long sessions saved or stopped after the first lookup', (t) => {
  const week = weekStart(new Date(2026, 1, 12).getTime());
  let now = week;
  const tracker = new Tracker(':memory:', () => now);
  t.after(() => tracker.close());
  tracker.apply(create('Timer', true));
  tracker.apply(create('Manual'));
  now = addDays(week, 28);
  const history = () => tracker.history(week, tracker.currentSince());
  assert.deepEqual(history(), []);
  const end = addDays(week, 10);
  tracker.apply({ kind: 'save', projectId: 2, start: week, end, note: 'Crosses weeks' });
  assert.deepEqual(
    history().map((e) => e.end),
    [end],
  );
  tracker.apply({ kind: 'stop', id: 1 });
  const stopped = now;
  // The live window owns the stopped timer until it ages into history.
  assert.deepEqual(
    tracker.current().entries.map((e) => e.end),
    [stopped],
  );
  now = addDays(now, 21);
  assert.deepEqual(
    history().map((e) => e.end),
    [end, stopped],
  );
});

test('instant stops and timers ahead of the clock do not add time or inflate counts', () => {
  const entries = [sample(1, 100, 200), sample(1, 250, 250), sample(2, 400, null)];
  const report = summary(entries, 0, 500, 300);
  assert.equal(report.elapsed, 100);
  assert.equal(report.total, 100);
  assert.deepEqual([...report.totals], [[1, 100]]);
  assert.deepEqual([...report.counts], [[1, 1]]);
});

test('project hours include nested intervals, elapsed time is the union, clipped at midnight', () => {
  const entries = [
    sample(1, 100, 400),
    sample(2, 170, 280),
    sample(4, 650, 700),
    sample(3, 210, null),
    sample(5, 800, 810),
  ];
  const s = summary(entries, 150, 675, 510);
  assert.equal(s.total, 250 + 110 + 25 + 300);
  assert.equal(s.elapsed, 360 + 25);
  assert.equal(s.totals.get(1), 250);
  assert.equal(s.totals.has(5), false);
  assert.equal(
    summary(
      [1, 2, 3].map((n) => sample(n, 0, 3600000)),
      0,
      3600000,
      3600000,
    ).elapsed,
    3600000,
  );
});
test('local day boundaries stay at midnight across both DST changes and weeks start Monday', () => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/Chicago';
  try {
    for (const [m, d, h] of [
      [2, 8, 23],
      [10, 1, 25],
    ]) {
      const t = new Date(2026, m, d, 16).getTime(),
        start = dayStart(t),
        end = addDays(start, 1);
      assert.equal(end - start, h * 3600000);
      assert.equal(new Date(weekStart(t)).getDay(), 1);
      const s = summary([sample(1, start - 1500, end + 5000)], start, end, end + 5000);
      assert.equal(s.elapsed, h * 3600000);
    }
  } finally {
    if (zone) process.env.TZ = zone;
    else delete process.env.TZ;
  }
});
test('restart preserves running timestamps, notes and opt-in preferences', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-store-'));
  try {
    const path = join(dir, 'db.sqlite');
    const db = new Tracker(path, () => 10000);
    db.apply(create('One', true));
    db.apply({ kind: 'save', id: 1, projectId: 1, start: 5000, end: null, note: 'Note' });
    const before = db.apply({ kind: 'settings', key: 'seconds', value: false });
    db.close();
    const future = new DatabaseSync(path);
    future.exec("INSERT INTO preferences(key,value) VALUES('future-setting',1)");
    future.close();
    const again = new Tracker(path);
    assert.deepEqual(again.snapshot(), before);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
function connection(timeout = 1500, clock = Date.now) {
  const { tracker } = fixture();
  const svc = new Service(tracker, () => {}, timeout, undefined, clock);
  const act = (a: Action) => svc.dispatch(svc.snapshot().revision, a);
  const enable = () => {
    act({ kind: 'connect', name: 'Work' });
    return svc.connectionCode(1);
  };
  return { svc, act, enable };
}
test('read is opt-in and isolated from notes, writes are separately controlled', async () => {
  const { svc, act } = connection(),
    signal = new AbortController().signal;
  await assert.rejects(svc.tool('Local MCP', { op: 'projects' }, signal), /Connect an assistant/);
  act({ kind: 'connect', name: 'Reader', access: 'read' });
  const code = svc.connectionCode(1);
  act({ kind: 'save', projectId: 1, start: 1, end: 100, note: 'private-note' });
  act({ kind: 'start', id: 1 });
  for (const op of ['status', 'projects', 'report'] as const) {
    const reply = await svc.tool(
      'Local MCP',
      op === 'report' ? { op, period: 'today' } : { op },
      signal,
      code,
    );
    assert(!JSON.stringify(reply).includes('private-note'));
  }
  await assert.rejects(svc.tool('Desktop helper', { op: 'stop', id: 1 }, signal, code), /disabled/);
  svc.close();
});
test('no client can provide its own overlap approval or replay a decision', async () => {
  const { svc, act, enable } = connection();
  const code = enable();
  act({ kind: 'start', id: 1 });
  const signal = new AbortController().signal;
  await assert.rejects(
    // @ts-expect-error Clients are never allowed to supply a mode.
    svc.tool('Local MCP', { op: 'start', id: 2, mode: 'switch' }, signal, code),
    /unrecognized_keys/,
  );
  const changed = svc.tool('Desktop helper', { op: 'start', id: 2 }, signal, code);
  const request = svc.snapshot().pending!.id;
  assert.throws(() => act({ kind: 'answer', request, decision: 'allow' }), /Choose/);
  await assert.rejects(svc.tool('Local MCP', { op: 'stop', id: 1 }, signal, code), /waiting/);
  assert.equal(svc.snapshot().entries.length, 1);
  act({ kind: 'answer', request, decision: 'parallel' });
  await changed;
  assert.equal(svc.snapshot().entries.length, 2);
  assert.throws(() => act({ kind: 'answer', request, decision: 'switch' }), /no longer/);
  const revision = svc.snapshot().revision;
  act({ kind: 'stop', id: 2 });
  assert.throws(() => svc.dispatch(revision, { kind: 'start', id: 3, mode: 'switch' }), /changed/);
  svc.close();
});
test('a disconnected client cannot open an approval or cancel a later request', async (t) => {
  const { svc, act, enable } = connection();
  t.after(() => svc.close());
  const code = enable();
  const before = svc.snapshot();
  const start = { op: 'start', id: 1 } as const;
  await assert.rejects(svc.tool('Local MCP', start, AbortSignal.abort(), code), /Client disconnected/);
  assert.deepEqual(svc.snapshot(), before);

  const first = new AbortController();
  const denied = svc.tool('Local MCP', start, first.signal, code);
  const [disconnect] = getEventListeners(first.signal, 'abort');
  act({ kind: 'answer', request: svc.snapshot().pending!.id, decision: 'deny' });
  await assert.rejects(denied, /denied/);
  assert.deepEqual(getEventListeners(first.signal, 'abort'), []);
  const second = svc.tool('Desktop helper', start, new AbortController().signal, code);
  const waiting = svc.snapshot();
  first.abort();
  // A disconnect callback already queued before cleanup belongs to the first request.
  disconnect.call(first.signal, new Event('abort'));
  assert.deepEqual(svc.snapshot(), waiting);
  act({ kind: 'answer', request: waiting.pending!.id, decision: 'allow' });
  const [started] = svc.snapshot().entries;
  assert.deepEqual(await second, {
    projectId: 1,
    running: true,
    switched: false,
    entryId: started.id,
    start: new Date(started.start).toISOString(),
  });
});

test('timeout, disconnect, denial, and revocation default to no change', async () => {
  for (const mode of ['timeout', 'abort', 'deny', 'disable', 'change', 'expiry']) {
    let now = 1000;
    const { svc, act, enable } = connection(mode === 'timeout' ? 30 : 60000, () => now);
    const code = enable();
    const controller = new AbortController();
    const result = svc.tool('Local MCP', { op: 'start', id: 1 }, controller.signal, code);
    if (mode === 'abort') controller.abort();
    if (mode === 'deny') act({ kind: 'answer', request: svc.snapshot().pending!.id, decision: 'deny' });
    if (mode === 'disable') act({ kind: 'disconnectAll' });
    if (mode === 'change') act({ kind: 'archive', id: 1, archived: true });
    if (mode === 'expiry') {
      now = 61000;
      act({ kind: 'answer', request: svc.snapshot().pending!.id, decision: 'allow' });
    }
    await assert.rejects(
      result,
      mode === 'disable' || mode === 'change'
        ? /changed while approval/
        : mode === 'deny' || mode === 'expiry'
          ? /denied or expired/
          : mode === 'abort'
            ? /Client disconnected/
            : /Request expired/,
    );
    assert.equal(svc.snapshot().pending, null);
    assert.equal(svc.snapshot().entries.length, 0);
    if (mode === 'disable') assert.equal(svc.snapshot().clients, undefined);
    svc.close();
  }
});

test('Updates and creation agree on ASCII case, Unicode names, future starts and zero duration notes', (t) => {
  const db = new Tracker(':memory:', () => 1000);
  t.after(() => db.close());
  db.apply(create('Ä', true));
  db.apply(create('ä'));
  const edit = { kind: 'save', id: 1, projectId: 1, start: 1000, end: null, note: 'test' } as const;
  assert.throws(() => db.apply({ ...edit, start: 1001 }), /future/);
  db.apply({ kind: 'stop', id: 1 });
  assert.equal(db.apply({ ...edit, end: 1000 }).entries[0].note, 'test');
  assert.throws(() => db.apply({ ...edit, id: undefined, end: 1000 }), /after/);
  const rename = { kind: 'update', id: 1, name: 'NEW', color: 3, icon: 4, pinned: true } as const;
  assert.equal(db.apply(rename).projects[0].name, 'NEW');
  assert.throws(() => db.apply({ ...rename, id: 2, name: 'new' }), /already in use/);
  assert.throws(() => db.apply(create('NeW')), /already in use/);
});

test('SQLite lock waiting is already configured when the schema version is read', (t) => {
  const prepare = DatabaseSync.prototype.prepare;
  let observed;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (sql === 'PRAGMA user_version') observed = prepare.call(this, 'PRAGMA busy_timeout').get()?.timeout;
    return prepare.call(this, sql);
  });
  const store = new Tracker(':memory:');
  store.close();
  assert.equal(observed, 2000);
});

test('timer requests reject missing projects and skip approval for unchanged state', async (t) => {
  const { svc, act, enable } = connection();
  t.after(() => svc.close());
  const code = enable();
  const signal = new AbortController().signal;
  const request = (op: 'start' | 'stop', id = 1) => svc.tool('Local MCP', { op, id }, signal, code);
  await assert.rejects(request('start', 999), /Unknown or archived project/);
  for (const running of [false, true]) {
    if (running) act({ kind: 'start', id: 1 });
    const before = svc.snapshot();
    assert.deepEqual(await request(running ? 'start' : 'stop'), {
      projectId: 1,
      running,
      unchanged: true,
      ...(running && {
        entryId: before.entries[0].id,
        start: new Date(before.entries[0].start).toISOString(),
      }),
    });
    assert.deepEqual(svc.snapshot(), before);
  }
  const stop = request('stop');
  act({ kind: 'answer', request: svc.snapshot().pending!.id, decision: 'allow' });
  const [closed] = svc.snapshot().entries;
  assert.deepEqual(await stop, {
    projectId: 1,
    running: false,
    switched: false,
    entryId: closed.id,
    start: new Date(closed.start).toISOString(),
    end: new Date(closed.end!).toISOString(),
    durationMs: closed.end! - closed.start,
  });
});

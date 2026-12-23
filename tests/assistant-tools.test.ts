import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pruneActivity, requestDigest } from '../src/connections';
import { parseCommand } from '../src/commands';
import { addDays, routineLimits, type Action, type ClientAccess, type Tool } from '../src/model';
import { schemaVersion } from '../src/migrations';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const minute = 60_000;
const noon = new Date(2026, 5, 10, 12).getTime();
const at = (day: number, hour: number, min = 0) => new Date(2026, 5, day, hour, min).getTime();
type Added = { entryId: number; start: string; end: string; durationMs: number; alreadyRecorded?: boolean };

function fixture(t: TestContext, access: ClientAccess = 'ask') {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-tools-'));
  const file = join(dir, 'clockstitch.sqlite');
  let now = noon;
  const clock = () => now;
  let store!: Tracker;
  const open = () => {
    store = new Tracker(file, clock);
    return new Service(
      store,
      () => {},
      undefined,
      async () => ({ canceled: true }),
      clock,
    );
  };
  let service = open();
  let closed = false;
  const close = () => {
    if (!closed) service.close();
    closed = true;
  };
  // Windows cannot delete a folder while a file in it is open.
  const files: DatabaseSync[] = [];
  t.after(() => {
    close();
    for (const db of files) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const state = () => service.snapshot();
  const act = (a: Action) => service.dispatch(state().revision, a);
  const project = (name: string) =>
    act({ kind: 'create', name, color: 0, icon: 0, pinned: false, start: false });
  for (const name of ['Studio', 'Review']) project(name);
  act({ kind: 'connect', name: 'Helper', access });
  const code = service.connectionCode(1);
  return {
    file,
    files,
    close,
    act,
    state,
    project,
    code,
    store: () => store,
    service: () => service,
    save: (projectId: number, start: number, end: number, note = '') => {
      act({ kind: 'save', projectId, start, end, note });
      return Math.max(...store.snapshot().entries.map((e) => e.id));
    },
    call: <T = Record<string, unknown>>(
      input: Tool,
      credential = code,
      signal = new AbortController().signal,
    ) => service.tool('Local MCP', input, signal, credential) as Promise<T>,
    answer: (decision: 'allow' | 'deny' | 'switch' | 'parallel') =>
      act({ kind: 'answer', request: state().pending!.id, decision }),
    tick: (ms: number) => (now += ms),
    restart() {
      service.close();
      service = open();
    },
  };
}
const add = { op: 'add', id: 1, date: '2026-06-09', minutes: 30, requestId: 'first' } as const;

test('list_entries finds recent, archived and running entries without returning a note', async (t) => {
  const { call, save, act, tick } = fixture(t, 'read');
  save(1, at(1, 9), at(1, 10), 'Private details');
  save(2, at(9, 9), at(9, 9, 30));
  save(1, at(9, 23, 30), at(10, 0, 30));
  act({ kind: 'archive', id: 2, archived: true });
  act({ kind: 'start', id: 1 });
  tick(5 * minute);
  type Row = { projectId: number; archived: boolean; date: string; running: boolean; end: string | null };
  type List = {
    entries: (Row & { hasNote: boolean; durationMs: number })[];
    truncated: boolean;
    omitted: number;
  };
  const list = (input: object) =>
    call<List>({ op: 'entries', from: '2026-06-01', to: '2026-06-10', ...input });
  const all = await list({});
  assert.deepEqual(
    all.entries.map((e) => [e.projectId, e.date, e.archived, e.running, e.hasNote, e.durationMs / minute]),
    [
      [1, '2026-06-10', false, true, false, 5],
      [1, '2026-06-09', false, false, false, 60],
      [2, '2026-06-09', true, false, false, 30],
      [1, '2026-06-01', false, false, true, 60],
    ],
  );
  assert.equal(all.entries[0].end, null);
  assert.doesNotMatch(JSON.stringify(all), /Private/);
  assert.equal(all.truncated, false);
  // An entry that crosses midnight belongs to both days.
  assert.equal((await list({ from: '2026-06-10' })).entries.length, 2);
  assert.equal((await list({ id: 2 })).entries.length, 1);
  const short = await list({ limit: 1 });
  assert.deepEqual([short.entries.length, short.truncated, short.omitted], [1, true, 3]);
  await assert.rejects(list({ id: 9 }), /Unknown project/);
  await assert.rejects(list({ from: '2026-05-10' }), /at most 31 days/);
  await assert.rejects(list({ from: '2026-06-11' }), /must not be before/);
  await assert.rejects(list({ from: '1960-01-01', to: '1960-01-02' }), /1970/);
  await assert.rejects(list({ limit: 201 }), /too_big/);
  assert.equal((await list({ from: '2026-05-11' })).entries.length, 4);
});

test('time_report totals an explicit range and rejects ambiguous arguments', async (t) => {
  const { call, save } = fixture(t, 'read');
  save(1, at(1, 9), at(1, 10));
  save(2, at(1, 9, 30), at(1, 10, 30));
  type Report = { period: string; elapsedMs: number; projectMs: number };
  const report = (input: object) => call<Report>({ op: 'report', ...input } as Tool);
  const range = await report({ from: '2026-06-01', to: '2026-06-01' });
  assert.deepEqual([range.period, range.elapsedMs, range.projectMs], ['custom', 90 * minute, 120 * minute]);
  assert.equal((await report({ period: 'today' })).projectMs, 0);
  await assert.rejects(report({ from: '2026-07-01', to: '2026-07-02' }), /through today/);
  for (const bad of [{}, { from: '2026-06-01' }])
    await assert.rejects(report(bad), /Choose today, week, month or both/);
  await assert.rejects(report({ period: 'week', from: '2026-06-01', to: '2026-06-02' }), /not both/);
  await assert.rejects(report({ from: '2025-01-01', to: '2026-06-01' }), /up to 366/);
});

test('helper arguments cover entries, ranges and notes, and keep strict syntax', async () => {
  const parsed = async (...args: string[]) => parseCommand(args);
  assert.deepEqual(await parsed('entries', '2026-06-01', '2026-06-02'), {
    op: 'entries',
    from: '2026-06-01',
    to: '2026-06-02',
  });
  assert.deepEqual(await parsed('entries', '2026-06-01', '2026-06-02', '3'), {
    op: 'entries',
    from: '2026-06-01',
    to: '2026-06-02',
    id: 3,
  });
  assert.deepEqual(await parsed('report', '2026-06-01', '2026-06-02'), {
    op: 'report',
    from: '2026-06-01',
    to: '2026-06-02',
  });
  assert.deepEqual(await parsed('start', '1', '--note', 'Plan'), { op: 'start', id: 1, note: 'Plan' });
  assert.deepEqual(await parsed('stop', '1', '--note', 'Plan'), { op: 'stop', id: 1, note: 'Plan' });
  assert.deepEqual(await parsed('edit', '4', '--note', 'Plan'), { op: 'edit', entryId: 4, note: 'Plan' });
  assert.deepEqual(await parsed('add', '1', '2026-06-01', '5', 'x', '--note', 'Plan'), {
    op: 'add',
    id: 1,
    date: '2026-06-01',
    minutes: 5,
    requestId: 'x',
    note: 'Plan',
  });
  for (const bad of [
    ['entries', '2026-06-01'],
    ['entries', '2026-06-01', '2026-06-02', '0'],
    ['report', '2026-06-01', 'x'],
    ['stop', '1', 'Plan'],
    ['edit', '4'],
    ['start', '1', '--note'],
  ])
    await assert.rejects(parsed(...bad));
});

test('notes from an assistant are plain, bounded, shown for approval and never echoed', async (t) => {
  const { call, state, answer, store, act } = fixture(t);
  const adding = call<Added>({ ...add, note: ' Draft\u202E\nplan\u0007 \uD800' });
  const pending = state().pending!;
  assert.ok(pending.op === 'add');
  assert.equal(pending.note, 'Draft plan');
  answer('allow');
  const result = await adding;
  assert.equal(result.durationMs, 30 * minute);
  assert.equal(store().entry(result.entryId)!.note, 'Draft plan');
  await assert.rejects(call({ ...add, requestId: 'long', note: 'x'.repeat(501) }), /too_big/);

  const change = async (note: string, replaces: boolean) => {
    const edit = call({ op: 'edit', entryId: result.entryId, note });
    const p = state().pending!;
    assert.ok(p.op === 'edit');
    assert.equal(p.replacesNote, replaces);
    assert.equal(p.end, p.previousEnd);
    // Only the fact that a note exists reaches the request.
    const old = store().entry(result.entryId)!.note;
    assert.ok(!old || old === note || !JSON.stringify(p).includes(old));
    answer('allow');
    const reply = JSON.stringify(await edit);
    assert.ok(!old || !reply.includes(old));
    assert.equal(store().entry(result.entryId)!.note, note);
  };
  await change('Final plan', true);
  // Whether a guess matches the current note must not reach the assistant.
  await change('Final plan', false);
  await change('', true);
  await change('New', false);
  await assert.rejects(call({ op: 'edit', entryId: result.entryId }), /minutes, a note or both/);

  const start = call({ op: 'start', id: 1, note: 'Kickoff' });
  answer('allow');
  const { entryId } = (await start) as Added;
  assert.equal(store().entry(entryId)!.note, 'Kickoff');
  const again = await call({ op: 'start', id: 1, note: 'Other' });
  assert.deepEqual([again.unchanged, again.noteSaved, again.entryId], [true, false, entryId]);
  assert.equal(store().entry(entryId)!.note, 'Kickoff');
  act({ kind: 'stop', id: 1 });
});

test('a switch reports every timer it closed', async (t) => {
  const { call, act, answer, tick, project } = fixture(t);
  project('Third');
  act({ kind: 'start', id: 1 });
  act({ kind: 'start', id: 2, mode: 'parallel' });
  tick(10 * minute);
  const switching = call<{ stopped: { project: string; durationMs: number }[]; entryId: number }>({
    op: 'start',
    id: 3,
  });
  answer('switch');
  const { stopped, entryId } = await switching;
  assert.deepEqual(stopped.map((s) => s.project).sort(), ['Review', 'Studio']);
  assert.ok(stopped.every((s) => s.durationMs === 10 * minute));
  tick(minute);
  const stopping = call<Added>({ op: 'stop', id: 3 });
  answer('allow');
  const closed = await stopping;
  assert.equal(closed.entryId, entryId);
  assert.equal(closed.durationMs, minute);
});

test('a retry returns the first result, and every other use of the ID adds nothing', async (t) => {
  const { call, act, state, store, restart, file } = fixture(t, 'routine');
  const first = await call<Added>(add);
  restart();
  assert.deepEqual(await call(add), { ...first, alreadyRecorded: true });
  for (const changed of [{ minutes: 31 }, { id: 2 }, { date: '2026-06-08' }, { note: 'Extra' }])
    await assert.rejects(call({ ...add, ...changed }), /different details/);
  // The user may have corrected the entry. Report it as it is.
  const entry = store().entry(first.entryId)!;
  act({ kind: 'save', ...entry, end: entry.end! - 10 * minute });
  assert.equal((await call<Added>(add)).durationMs, 20 * minute);
  act({ kind: 'delete', id: first.entryId });
  await assert.rejects(call(add), /deleted or undone/);
  await call({ ...add, requestId: 'second' });
  act({ kind: 'undoAutomatic', id: state().activity![0].id });
  await assert.rejects(call({ ...add, requestId: 'second' }), /deleted or undone/);
  // A receipt from an older version has no entry to return.
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO time_requests(digest) VALUES(?)').run(requestDigest('1/old'));
  db.close();
  await assert.rejects(call({ ...add, requestId: 'old' }), {
    message: 'This request already added time. No additional time was recorded.',
  });
  assert.equal(store().snapshot().entries.length, 0);
});

test('schema 8 upgrades a schema 6 profile and keeps its receipts and activity', (t) => {
  const { file, close } = fixture(t);
  close();
  const db = new DatabaseSync(file);
  db.exec(`DROP TABLE time_requests; CREATE TABLE time_requests(digest BLOB PRIMARY KEY) WITHOUT ROWID;
    DROP INDEX activity_by_client; ALTER TABLE activity DROP COLUMN clientId;
    INSERT INTO activity(at,source,op,projectId,project,automatic) VALUES(1,'Helper','add',1,'Studio',1);
    UPDATE clients SET assistant='future'; PRAGMA user_version=6;`);
  db.prepare('INSERT INTO time_requests VALUES(?)').run(requestDigest('1/old'));
  db.close();
  const upgraded = new Tracker(file);
  try {
    assert.equal(schemaVersion, 8);
    assert.throws(() => upgraded.connections.checkRequest('1/old'), /already added time\. No/);
    assert.equal(upgraded.connections.recent()[0].clientId, null);
    // An assistant kind this version does not know still has working instructions.
    assert.equal(upgraded.connections.list()[0].assistant, 'other');
  } finally {
    upgraded.close();
  }
});

// The user keeps working while a request waits. Only a change to what the
// dialog shows, or to what the answer would do, may cancel it.
const requests = {
  start: { op: 'start', id: 1 },
  stop: { op: 'stop', id: 2 },
  add: { ...add },
  edit: { op: 'edit', entryId: 1, minutes: 45 },
  delete: { op: 'delete', entryId: 1 },
  create: { op: 'create', name: 'Fresh' },
  export: { op: 'export' },
} as const;
const everyRequest = Object.keys(requests) as (keyof typeof requests)[];
const changes: [string, (f: ReturnType<typeof fixture>) => void, (keyof typeof requests)[]][] = [
  ['a display setting', ({ act }) => act({ kind: 'settings', key: 'seconds', value: false }), []],
  ['an entry on another day', ({ save }) => void save(1, at(3, 9), at(3, 10)), []],
  ['a new project', ({ project }) => project('Another'), []],
  ['another connection', ({ act }) => act({ kind: 'connect', name: 'Other' }), []],
  ['wider access', ({ act }) => act({ kind: 'permission', id: 1, access: 'routine' }), []],
  ['read-only access', ({ act }) => act({ kind: 'permission', id: 1, access: 'read' }), everyRequest],
  ['disconnection', ({ act }) => act({ kind: 'disconnect', id: 1 }), everyRequest],
  ['the running timer stopping', ({ act }) => act({ kind: 'stop', id: 2 }), ['start', 'stop']],
  [
    'the running timer restarting',
    ({ act, tick }) => {
      act({ kind: 'stop', id: 2 });
      tick(minute);
      act({ kind: 'start', id: 2 });
    },
    ['start', 'stop'],
  ],
  [
    'a note on the entry',
    ({ act, store }) => act({ kind: 'save', ...store().entry(1)!, note: 'Changed' }),
    ['edit', 'delete'],
  ],
  ['the entry being deleted', ({ act }) => act({ kind: 'delete', id: 1 }), ['edit', 'delete']],
  ['its interval being taken', ({ save }) => void save(1, at(9, 9), at(9, 9, 10)), ['add']],
  ['a new overlap', ({ save }) => void save(2, at(9, 9), at(9, 9, 10)), ['add']],
  ['an overlap with the new end', ({ save }) => void save(2, at(8, 9, 30), at(8, 9, 40)), ['edit']],
  [
    'a project rename',
    ({ act }) => act({ kind: 'update', id: 1, name: 'Renamed', color: 0, icon: 0 }),
    ['start', 'add', 'edit', 'delete'],
  ],
  [
    'an archived project',
    ({ act }) => act({ kind: 'archive', id: 1, archived: true }),
    ['start', 'add', 'edit', 'delete'],
  ],
  ['the name being taken', ({ project }) => project('fresh'), ['create']],
];
for (const [name, change, cancels] of changes) {
  test('a waiting request and ' + name, async (t) => {
    for (const op of everyRequest) {
      await t.test(op, async (t) => {
        const f = fixture(t);
        f.save(1, at(8, 9), at(8, 9, 20));
        f.act({ kind: 'start', id: 2 });
        f.tick(5 * minute);
        const result = f.call(requests[op]);
        const shown = f.state().pending!;
        const settled = Promise.allSettled([result]);
        change(f);
        if (cancels.includes(op)) {
          assert.equal(f.state().pending, null);
          await assert.rejects(result, /changed while approval was pending/);
          return;
        }
        assert.deepEqual(f.state().pending, shown);
        f.answer(op === 'start' ? 'parallel' : 'allow');
        assert.equal((await settled)[0].status, 'fulfilled');
        if (shown.op === 'add' || shown.op === 'edit') {
          const saved = f.store().entry(((await result) as Added).entryId)!;
          assert.deepEqual([saved.start, saved.end], [shown.start, shown.end]);
        }
      });
    }
  });
}

test('an answer cannot apply after another process changed the entry', async (t) => {
  const { file, save, call, answer, state, store } = fixture(t);
  const id = save(1, at(8, 9), at(8, 9, 20));
  for (const input of [requests.edit, requests.delete]) {
    const result = call({ ...input, entryId: id });
    const other = new DatabaseSync(file);
    other.prepare('UPDATE sessions SET note=note || ? WHERE id=?').run('!', id);
    other.close();
    const rejected = assert.rejects(result, /changed while approval was pending/);
    assert.throws(() => answer('allow'), /out of date/);
    await rejected;
    assert.equal(state().pending, null);
    assert.equal(store().entry(id)!.end, at(8, 9, 20));
  }
});

test('an edit warns when its new end reaches into another project', async (t) => {
  const { save, call, state, answer } = fixture(t);
  const id = save(1, at(8, 9), at(8, 9, 20));
  save(2, at(8, 9, 30), at(8, 10));
  for (const [minutes, overlap] of [
    [30, false],
    [31, true],
  ] as const) {
    const edit = call({ op: 'edit', entryId: id, minutes });
    const p = state().pending!;
    assert.ok(p.op === 'edit');
    assert.equal(p.overlap, overlap);
    answer('deny');
    await assert.rejects(edit, /denied/);
  }
});

test('requests the assistant abandons count towards the cooldown', async (t) => {
  const { call, state, answer, tick, code } = fixture(t);
  for (let i = 0; i < 5; i++) {
    const controller = new AbortController();
    const request = call(requests.create, code, controller.signal);
    controller.abort();
    await assert.rejects(request, /Client disconnected/);
  }
  await assert.rejects(call(requests.create), /denied or abandoned/);
  assert.equal(state().pending, null);
  tick(minute);
  const allowed = call(requests.create);
  answer('allow');
  await allowed;
  const next = call({ op: 'create', name: 'Next' });
  answer('deny');
  await assert.rejects(next, /denied/);
});

test('automatic changes stop at the hourly and daily limits, even after a restart', async (t) => {
  const { call, state, answer, tick, restart, code } = fixture(t, 'routine');
  let made = 0;
  const change = () => call({ op: made++ % 2 ? 'stop' : 'start', id: 1 });
  const fill = async (count: number) => {
    for (let i = 0; i < count; i++) {
      if (i % 50 === 0) tick(minute + 1);
      await change();
    }
  };
  await fill(routineLimits.hour);
  restart();
  tick(minute + 1);
  const asked = change();
  const pending = state().pending!;
  assert.equal(pending.limited, true);
  answer('allow');
  await asked;
  assert.equal(state().activity![0].automatic, false);
  assert.equal(((await call({ op: 'check' }, code)) as { access: string }).access, 'routine');
  for (let used: number = routineLimits.hour; used < routineLimits.day; used += routineLimits.hour) {
    tick(60 * minute);
    await fill(routineLimits.hour);
  }
  tick(61 * minute);
  const daily = change();
  assert.equal(state().pending?.limited, true);
  answer('deny');
  await assert.rejects(daily, /denied/);
  tick(24 * 60 * minute);
  made--;
  await change();
  assert.equal(state().pending, null);
});

test('a week of automatic changes stays available and one undo covers all of them', async (t) => {
  const { call, state, act, service, store, tick, save, restart } = fixture(t, 'routine');
  const manual = save(2, at(8, 9), at(8, 10));
  for (let i = 0; i < 43; i++)
    await call({ op: 'add', id: 1, date: '2026-06-0' + ((i % 7) + 1), minutes: 10, requestId: 'r' + i });
  await call({ op: 'create', name: 'Generated' });
  const generated = state().projects.at(-1)!.id;
  await call({ op: 'start', id: generated });
  tick(minute);
  await call({ op: 'stop', id: generated });
  // The user started this one. Bulk undo must not restart it behind their back.
  act({ kind: 'start', id: 2 });
  tick(minute);
  await call({ op: 'stop', id: 2 });
  await call({ op: 'start', id: 1 });
  const touched = store()
    .snapshot()
    .entries.find((e) => e.projectId === 1 && e.end !== null)!;
  act({ kind: 'save', ...touched, note: 'Checked' });

  assert.equal(state().activity!.length, 30);
  const page = service().activityPage(40);
  assert.deepEqual([page.rows.length, page.more], [40, true]);
  const all = service().activityPage(200);
  assert.equal(all.more, false);
  assert.equal(all.rows.filter((r) => r.canUndo && r.op === 'add').length, 42);
  for (const limit of [0, 1.5, 1e9]) assert.throws(() => service().activityPage(limit), /Invalid limit/);

  const scope = { source: 'Helper', client: 1, since: noon };
  const before = store().snapshot();
  const expected = { add: 42, timers: 1, running: 1, create: 1, stopped: 1, changed: 1 };
  assert.deepEqual(service().previewUndo(scope, state().revision), expected);
  assert.deepEqual(store().snapshot(), before);
  assert.throws(() => service().previewUndo(scope, state().revision - 1), /Activity changed/);
  assert.throws(() => act({ kind: 'undoSince', ...scope, client: 2 }), /nothing left/);
  restart();
  act({ kind: 'undoSince', ...scope });
  const { projects, entries } = store().snapshot();
  assert.deepEqual(
    projects.map((p) => p.name),
    ['Studio', 'Review'],
  );
  assert.deepEqual(
    entries.map((e) => [e.projectId, e.end !== null]),
    [
      [2, true],
      [2, true],
      [1, true],
    ],
  );
  assert.ok(entries.some((e) => e.id === manual) && entries.some((e) => e.note === 'Checked'));
  assert.throws(() => act({ kind: 'undoSince', ...scope }), /nothing left/);
});

test('bulk undo recognizes a timer that its stop added a note to', async (t) => {
  const { call, state, act, service, store, tick } = fixture(t, 'routine');
  await call({ op: 'start', id: 1, note: 'Plan' });
  tick(minute);
  await call({ op: 'stop', id: 1, note: 'Done' });
  assert.equal(store().snapshot().entries[0].note, 'Plan\nDone');
  const repeated = await call({ op: 'stop', id: 1, note: 'Again' });
  assert.deepEqual([repeated.unchanged, repeated.noteSaved], [true, false]);

  act({ kind: 'start', id: 2 });
  tick(minute);
  await call({ op: 'stop', id: 2, note: 'Stopped' });
  const scope = { source: 'Helper', client: 1, since: noon };
  const { timers, stopped, changed } = service().previewUndo(scope, state().revision);
  assert.deepEqual([timers, stopped, changed], [1, 1, 0]);
  act({ kind: 'undoSince', ...scope });
  assert.deepEqual(
    store()
      .snapshot()
      .entries.map((e) => [e.projectId, e.note]),
    [[2, 'Stopped']],
  );
});

test('a note added to a timer cancels a stop that was approved for different text', async (t) => {
  const { call, state, act, answer, store, tick } = fixture(t);
  act({ kind: 'start', id: 1 });
  tick(minute);
  const timer = store().snapshot().entries[0];
  const stop = call({ op: 'stop', id: 1, note: 'Done' });
  // Unrelated work leaves the request alone.
  act({ kind: 'start', id: 2, mode: 'parallel' });
  assert.equal(state().pending?.op, 'stop');
  act({ kind: 'save', ...timer, note: 'x'.repeat(498) });
  await assert.rejects(stop, /changed while approval was pending/);
  assert.equal(store().entry(timer.id)!.end, null);

  act({ kind: 'save', ...timer, note: 'Plan' });
  const again = call({ op: 'stop', id: 1, note: 'Done' });
  answer('allow');
  await again;
  assert.equal(store().entry(timer.id)!.note, 'Plan\nDone');
});

test('bulk undo leaves out assistant projects that the user already deleted', async (t) => {
  const { call, state, act, service } = fixture(t, 'routine');
  await call({ op: 'create', name: 'Deleted' });
  const deleted = state().projects.at(-1)!.id;
  await call({ op: 'add', id: deleted, date: '2026-06-01', minutes: 10, requestId: 'gone' });
  await call({ op: 'create', name: 'Undone' });
  const undone = state().projects.at(-1)!.id;
  await call({ op: 'add', id: undone, date: '2026-06-02', minutes: 10, requestId: 'kept' });
  // Deletion waits for the time to go first, the same as undoing the creation.
  assert.throws(() => act({ kind: 'deleteProject', id: deleted }), /has time entries/);
  act({ kind: 'delete', id: state().entries.find((e) => e.projectId === deleted)!.id });
  act({ kind: 'deleteProject', id: deleted });
  const scope = { source: 'Helper', client: 1, since: noon };
  assert.deepEqual(service().previewUndo(scope, state().revision), {
    add: 1,
    timers: 0,
    running: 0,
    create: 1,
    stopped: 0,
    changed: 0,
  });
  act({ kind: 'undoSince', ...scope });
  assert.ok(!state().projects.some((p) => p.id === deleted || p.id === undone));
  assert.throws(() => act({ kind: 'undoSince', ...scope }), /nothing left/);
});

test('deleting a project cancels an assistant request for it', async (t) => {
  const { call, state, act } = fixture(t, 'ask');
  act({ kind: 'create', name: 'Mistake', color: 0, icon: 0, start: false });
  const id = state().projects.at(-1)!.id;
  const request = call({ op: 'start', id });
  assert.equal(state().pending?.op, 'start');
  act({ kind: 'deleteProject', id });
  await assert.rejects(request, /changed while approval was pending/);
  assert.equal(state().pending, null);
});

test('bulk undo starts at the chosen time and rolls back completely on failure', async (t) => {
  const { call, act, store, tick, file } = fixture(t, 'routine');
  await call(add);
  tick(minute);
  await call({ ...add, requestId: 'later' });
  const db = new DatabaseSync(file);
  db.exec(
    `CREATE TRIGGER fail BEFORE UPDATE ON activity WHEN OLD.id=1 BEGIN SELECT RAISE(ABORT,'injected'); END`,
  );
  const all = { kind: 'undoSince', source: 'Helper', client: 1, since: noon } as const;
  assert.throws(() => act(all), /injected/);
  assert.equal(store().snapshot().entries.length, 2);
  db.close();
  act({ ...all, since: noon + 1 });
  assert.equal(store().snapshot().entries.length, 1);
});

test('activity stays bounded and keeps a week of automatic changes', (t) => {
  const { file, files, close } = fixture(t);
  close();
  const db = new DatabaseSync(file);
  files.push(db);
  const insert = db.prepare(
    "INSERT INTO activity(at,source,op,projectId,project,automatic) VALUES(?,?,'add',1,'Studio',?)",
  );
  db.exec('BEGIN');
  for (let i = 0; i < 100; i++) insert.run(addDays(noon, -8), 'Old', 1);
  for (let i = 0; i < 100; i++) insert.run(noon, 'Asked', 0);
  for (let i = 0; i < 400; i++) insert.run(addDays(noon, -6), 'Busy', 1);
  db.exec('COMMIT');
  pruneActivity(db, noon);
  const count = (source: string) =>
    db.prepare('SELECT COUNT(*) AS n FROM activity WHERE source=?').get(source)!.n;
  assert.deepEqual(['Old', 'Asked', 'Busy'].map(count), [60, 60, 400]);
  db.exec('BEGIN');
  for (let i = 0; i < 6000; i++) insert.run(noon, 'Busy', 1);
  db.exec('COMMIT');
  pruneActivity(db, noon);
  assert.equal(count('Busy'), 5000);
});

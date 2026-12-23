import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from '../src/service';
import { Tracker } from '../src/store';
import { Backups, readBackup } from '../src/backups';
import { parseCommand } from '../src/commands';
import { receiveUpdate, type Action, type Tool } from '../src/model';
import { Connections } from '../src/connections';
import { migrate, schemaVersion } from '../src/migrations';
import { billedDuring } from '../src/billing';
import { initialTerms, type Budget } from '../src/billing-model';

function fixture(t: test.TestContext, path = ':memory:') {
  let now = new Date(2026, 11, 14, 14).getTime();
  const db = new Tracker(path, () => now);
  const svc = new Service(
    db,
    () => {},
    2000,
    async (op, _signal, id) => ({ op, id }),
    () => now,
  );
  t.after(() => svc.close());
  const state = () => svc.snapshot();
  const act = (action: Action) => svc.dispatch(state().revision, action);
  const call = (code: unknown, input: Tool) =>
    svc.tool('Local MCP', input, new AbortController().signal, code);
  const answer = (decision: 'allow' | 'parallel' | 'deny') =>
    act({ kind: 'answer', request: state().pending!.id, decision });
  const connect = (name: string) => {
    act({ kind: 'connect', name });
    const id = state().clients!.at(-1)!.id;
    return { code: svc.connectionCode(id), id };
  };
  const routine = () => {
    const { id, code } = connect('Work');
    act({ kind: 'permission', id, access: 'routine' });
    return code;
  };
  return {
    db,
    svc,
    state,
    act,
    call,
    answer,
    connect,
    routine,
    tick: (minutes = 1) => {
      now += minutes * 60000;
    },
  };
}
const add = { op: 'add', id: 1, date: '2026-12-04', minutes: 120, requestId: 'retro-1' } as const;
test('a named connection is required even on an upgrade with both legacy switches enabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-opt-in-'));
  const path = join(dir, 'profile.sqlite');
  // Schema 3 still allowed global access without a named assistant.
  new Tracker(path).close();
  const old = new DatabaseSync(path);
  old.exec(`PRAGMA user_version=3;
    INSERT INTO preferences VALUES ('connector',1),('control',1)`);
  old.close();
  const { svc, act, state, call } = fixture(t, path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(state().clients, undefined);
  const unnamed = async () => {
    for (const input of [
      { op: 'check' },
      { op: 'ping' },
      { op: 'projects' },
      { op: 'status' },
      { op: 'report', period: 'today' },
      { op: 'create', name: 'Unexpected' },
      { op: 'export' },
    ] as const) {
      await assert.rejects(call(undefined, input), /Connect an assistant/);
    }
    assert.equal(state().pending, null);
    assert.equal(state().projects.length, 0);
  };
  await unnamed();
  assert.throws(() => act({ kind: 'connect', name: '  ' }));
  assert.equal(state().clients, undefined);
  act({ kind: 'connect', name: 'First', access: 'read' });
  const code = svc.connectionCode(1);
  assert.equal(state().clients![0].access, 'read');
  await assert.rejects(call(code, { op: 'create', name: 'Unexpected' }), /disabled/);
  await unnamed();
  act({ kind: 'connect', name: 'Second', access: 'routine' });
  const second = svc.connectionCode(2);
  assert.equal(state().clients![1].access, 'routine');
  act({ kind: 'disconnectAll' });
  assert.equal(state().clients, undefined);
  await unnamed();
  for (const id of [code, second]) await assert.rejects(call(id, { op: 'projects' }), /revoked/);
});

test('local check returns calendar context and access without project data', async (t) => {
  const { act, call, svc, state } = fixture(t);
  act({ kind: 'connect', name: 'My timer', assistant: 'grok' });
  const code = svc.connectionCode(1);
  const check = await parseCommand(['check']);
  assert.notEqual(check, 'mcp');
  if (typeof check === 'string') throw Error();
  await assert.rejects(parseCommand(['check', 'extra']));
  const result = {
    connected: true,
    today: '2026-12-14',
    yesterday: '2026-12-13',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    weekStart: 'monday',
  };
  await assert.rejects(call(undefined, check), /Connect an assistant/);
  assert.equal(state().clients![0].connected, false);
  assert.deepEqual(await call(code, { op: 'ping' }), { ok: true });
  assert.equal(state().clients![0].connected, false);
  assert.deepEqual(await call(code, check), { ...result, access: 'ask' });
  assert.equal(state().clients![0].assistant, 'grok');
  assert.equal(state().clients![0].connected, true);
  assert.equal(state().pending, null);
  assert.equal(state().activity?.length ?? 0, 0);
  act({ kind: 'permission', id: 1, access: 'routine' });
  assert.deepEqual(await call(code, check), { ...result, access: 'routine' });
  act({ kind: 'disconnect', id: 1 });
  await assert.rejects(call(code, check), /revoked/);
});
test('helper syntax checks dates, whole minutes, request IDs and completed entry IDs', async () => {
  assert.deepEqual(await parseCommand(['add', '1', add.date, '120', 'retro-1']), add);
  assert.deepEqual(await parseCommand(['edit', '21', '30']), { op: 'edit', entryId: 21, minutes: 30 });
  assert.deepEqual(await parseCommand(['delete', '21']), { op: 'delete', entryId: 21 });
  for (const args of [
    ['add', '1', '2025-02-29', '30', 'x'],
    ['add', '1', add.date, '-1', 'x'],
    ['add', '1', add.date, '5', 'bad key'],
    ['add', '1', add.date, '30'],
    ['edit', '1', '0'],
    ['delete', '1', 'now'],
    ['delete', '01'],
  ])
    await assert.rejects(parseCommand(args));
});
test('no implicit trust, per-client verification, read-only, request, automatic and single revocation', async (t) => {
  const { svc, call, connect, routine, state, act, answer } = fixture(t);
  assert.equal(state().clients, undefined);
  assert.throws(() => svc.connectionCode(1), /no longer/);
  const code = routine();
  const other = connect('Review');
  assert.throws(() => connect('review'), /different name/);
  assert.notEqual(code, other.code);
  assert.equal(state().clients![1].access, 'ask');
  assert.equal(state().clients![0].connected, false);
  assert(!JSON.stringify(state()).includes(code));
  for (const bad of ['Work', true, '0'.repeat(64), null])
    await assert.rejects(call(bad, { op: 'status' }), /revoked/);
  await call(code, { op: 'status' });
  assert.equal(state().clients![0].connected, true);
  assert.equal(state().clients![1].connected, false);
  const create = { op: 'create', name: 'Studio' } as const;
  await assert.rejects(call(undefined, create), /Connect an assistant/);
  const pending = call(other.code, create);
  assert.equal(state().pending?.source, 'Review');
  await assert.rejects(call(code, create), /waiting/);
  answer('deny');
  await assert.rejects(pending, /denied/);
  act({ kind: 'permission', id: other.id, access: 'read' });
  await assert.rejects(call(other.code, create), /disabled/);
  await call(code, create);
  assert.equal(state().projects[0].name, 'Studio');
  await assert.rejects(call(undefined, { op: 'start', id: 1 }), /Connect an assistant/);
  assert.equal(state().pending, null);
  act({ kind: 'disconnect', id: 1 });
  assert.throws(() => svc.connectionCode(1), /no longer/);
  assert.throws(() => act({ kind: 'permission', id: 1, access: 'routine' }), /no longer/);
  await assert.rejects(call(code, { op: 'status' }), /revoked/);
  assert.deepEqual(await call(other.code, { op: 'status' }), { running: [] });
  act({ kind: 'disconnectAll' });
  assert.equal(state().clients, undefined);
  await assert.rejects(call(other.code, { op: 'status' }), /revoked/);
});
test('automatic changes are logged atomically and undo cannot overwrite new data', async (t) => {
  const { call, act, routine, tick, state, db, svc } = fixture(t);
  const code = routine();
  const undo = (id: number) => act({ kind: 'undoAutomatic', id });
  await call(code, { op: 'create', name: 'Research' });
  await call(code, { op: 'start', id: 1 });
  assert.equal(state().activity![0].source, 'Work');
  assert.equal(state().activity![0].automatic, true);
  assert.throws(() => undo(1), /no longer/);
  tick();
  await call(code, { op: 'stop', id: 1 });
  undo(3);
  assert.equal(state().entries[0].end, null);
  assert.throws(() => undo(3), /no longer/);
  undo(2);
  assert.equal(state().entries.length, 0);
  undo(1);
  assert.equal(state().projects.length, 0);
  await call(code, { op: 'create', name: 'New project' });
  await call(code, { op: 'start', id: 2 });
  tick();
  await call(code, { op: 'stop', id: 2 });
  await call(code, { op: 'start', id: 2 });
  assert.throws(() => undo(6), /no longer/);
  const e = db.snapshot().entries[0];
  act({ kind: 'save', ...e, note: 'Private note' });
  assert.throws(() => undo(7), /no longer/);
  assert(!JSON.stringify(state().activity).includes('Private note'));
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(svc.tool('Local MCP', { op: 'stop', id: 2 }, ctl.signal, code), /disconnected/);
});
test('duration placement checks historical records, duplicate requests, invalid times and cross-project approval', async (t) => {
  const { call, act, routine, state, db, answer } = fixture(t);
  const code = routine();
  await call(code, { op: 'create', name: 'Studio' });
  await call(code, { op: 'create', name: 'Review' });
  const reply = (await call(code, add)) as { entryId: number; start: string; end: string };
  assert.equal(Date.parse(reply.end) - Date.parse(reply.start), 7200000);
  assert.equal(new Date(reply.start).getHours(), 9);
  assert.equal(state().entries.length, 0);
  assert.equal(db.snapshot().entries.length, 1);
  assert.deepEqual(await call(code, add), { ...reply, alreadyRecorded: true });
  await assert.rejects(call(code, { ...add, requestId: 'other', date: '2026-12-15' }), /date/);
  await assert.rejects(call(code, { ...add, requestId: 'other', minutes: 1440 }), /free interval/);
  const other = call(code, { ...add, id: 2, requestId: 'other-project' });
  assert.equal(state().pending!.op, 'add');
  assert.ok('overlap' in state().pending! && (state().pending as { overlap: boolean }).overlap);
  answer('allow');
  await other;
  assert.equal(state().activity![0].automatic, false);
  assert.throws(() => act({ kind: 'undoAutomatic', id: 4 }), /no longer/);
  act({ kind: 'undoAutomatic', id: 3 });
  assert.equal(db.snapshot().entries.length, 1);
  await assert.rejects(call(code, add), /already added/);
  const ask = call(code, { ...add, requestId: 'new' });
  act({ kind: 'permission', id: 1, access: 'read' });
  await assert.rejects(ask, /changed/);
  assert.equal(db.snapshot().entries.length, 1);
});
test('concurrent timers, edits, deletes and file transfers require a separate decision even for routine access', async (t) => {
  const { routine, call, state, act, db, answer } = fixture(t);
  const code = routine();
  for (const name of ['A', 'B']) await call(code, { op: 'create', name });
  await call(code, { op: 'start', id: 1 });
  const next = call(code, { op: 'start', id: 2 });
  assert.equal(state().pending?.op, 'start');
  answer('parallel');
  await next;
  for (const op of ['import', 'export'] as const) {
    const p = call(code, { op });
    assert.equal(state().pending!.op, op);
    answer('allow');
    assert.deepEqual(await p, { op, id: 1 });
  }
  await assert.rejects(call(code, { op: 'delete', entryId: 1 }), /completed/);
  const { entryId } = (await call(code, add)) as { entryId: number };
  const e = db.entry(entryId)!;
  act({ kind: 'save', ...e, note: 'Do not expose this' });
  const edit = call(code, { op: 'edit', entryId, minutes: 30 });
  assert.equal(state().pending?.op, 'edit');
  assert(!JSON.stringify(state().pending).includes('Do not expose'));
  answer('allow');
  assert(!JSON.stringify(await edit).includes('Do not expose'));
  assert.equal(db.entry(entryId)!.end, e.start + 1800000);
  assert.equal(db.entry(entryId)!.note, 'Do not expose this');
  const denied = call(code, { op: 'delete', entryId });
  answer('deny');
  await assert.rejects(denied, /denied/);
  assert.ok(db.entry(entryId));
  const remove = call(code, { op: 'delete', entryId });
  answer('allow');
  await remove;
  assert.equal(db.entry(entryId), undefined);
});
test('connections and history survive restart, stay out of backups and clear on restore', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-connect-'));
  const path = join(dir, 'test.sqlite');
  const { svc, routine, call, db } = fixture(t, path);
  const code = routine();
  await call(code, { op: 'create', name: 'Studio' });
  await call(code, add);
  const backups = new Backups(dir, db);
  const file = join(backups.folder, backups.create('manual').file);
  const bytes = readFileSync(file);
  assert(!bytes.includes(code));
  assert(!bytes.includes(add.requestId));
  assert(
    !bytes.includes(
      createHash('sha256')
        .update('1/' + add.requestId)
        .digest(),
    ),
  );
  const backup = readBackup(file);
  // A previous build kept global switches alongside named grants.
  const legacy = new DatabaseSync(path);
  legacy.exec("PRAGMA user_version=3; INSERT INTO preferences VALUES ('connector',1),('control',1)");
  legacy.close();
  const next = new Tracker(path);
  try {
    assert.equal(next.connections.identify(code).access, 'routine');
    assert.equal(next.connections.recent().length, 2);
    assert.throws(() => next.connections.checkRequest('1/' + add.requestId), /already added/);
    await svc.restoreWith(async () => {
      next.replace(backup.data, backup.created, false);
    });
    assert.equal(svc.snapshot().clients, undefined);
    assert.equal(svc.snapshot().activity, undefined);
    assert.doesNotThrow(() => next.connections.checkRequest('1/' + add.requestId));
    assert.throws(() => next.connections.identify(code), /revoked/);
  } finally {
    next.close();
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
});

test('a recent activity refresh shares a start and stop fingerprint but undo checks it again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-recent-'));
  const path = join(dir, 'clockstitch.sqlite');
  const { call, act, routine, tick, db } = fixture(t, path);
  const reader = new DatabaseSync(path);
  t.after(() => {
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const code = routine();
  await call(code, { op: 'create', name: 'Research' });
  await call(code, { op: 'start', id: 1 });
  tick();
  await call(code, { op: 'stop', id: 1 });
  let reads = 0;
  const history = new Connections(reader, (sql) => {
    if (sql.includes('FROM sessions WHERE id=')) reads++;
    return reader.prepare(sql);
  });
  const [stop, start] = history.recent();
  assert.equal(reads, 1);
  assert.equal(stop.canUndo, true);
  assert.equal(start.canUndo, false);
  const entry = db.snapshot().entries[0];
  act({ kind: 'save', ...entry, note: 'New note' });
  assert.equal(history.recent()[0].canUndo, false);
  assert.throws(() => act({ kind: 'undoAutomatic', id: stop.id }), /no longer/);
  assert.equal(db.snapshot().entries[0].note, 'New note');
});

test('undoing a stop respects newer timers and old activity is pruned without forgetting requests', async (t) => {
  const { call, act, routine, tick, state, db } = fixture(t);
  const code = routine();
  const undo = (id: number) => act({ kind: 'undoAutomatic', id });
  await call(code, { op: 'create', name: 'Research' });
  await call(code, { op: 'create', name: 'Review' });
  const added = (await call(code, add)) as { entryId: number };
  const retry = async () => assert.deepEqual(await call(code, add), { ...added, alreadyRecorded: true });
  await retry();
  await call(code, { op: 'start', id: 1 });
  tick();
  await call(code, { op: 'stop', id: 1 });
  tick();
  act({ kind: 'start', id: 2 });
  assert.equal(state().activity![0].canUndo, false);
  assert.throws(() => undo(5), /no longer/);
  assert.throws(() => act({ kind: 'undoAutomatic', id: 5, overlap: 'running' }), /no longer/);
  act({ kind: 'stop', id: 2 });
  for (let i = 0; i < 40; i++) await call(code, { op: i % 2 ? 'stop' : 'start', id: 2 });
  assert.equal(state().activity!.length, 30);
  const rows = db.connections.recent();
  assert.equal(rows.length, 30);
  await retry();
  tick(31 * 24 * 60);
  await call(code, { op: 'start', id: 2 });
  const beforeRetry = db.snapshot().entries;
  await retry();
  assert.deepEqual(db.snapshot().entries, beforeRetry);
});

test('old requests survive migration, pruning, undo and restart with only 30 activity rows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-requests-'));
  const path = join(dir, 'data.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE activity(
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL,
    op TEXT NOT NULL, projectId INTEGER NOT NULL, project TEXT NOT NULL,
    entryId INTEGER, start INTEGER, end INTEGER, automatic INTEGER NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0, request TEXT UNIQUE, fingerprint TEXT
  )`);
  const insert = old.prepare(
    "INSERT INTO activity(at,source,op,projectId,project,automatic,request) VALUES(1,'Work','add',1,'Studio',0,?)",
  );
  for (let n = 0; n < 35; n++) insert.run('1/previous-' + n);
  old.close();
  const { call, act, routine, connect, state } = fixture(t, path);
  const code = routine();
  await call(code, { op: 'create', name: 'Studio' });
  await assert.rejects(call(code, { ...add, requestId: 'previous-0' }), /already added/);
  await call(code, add);
  act({ kind: 'undoAutomatic', id: state().activity![0].id });
  for (let n = 0; n < 32; n++) await call(code, { op: n % 2 ? 'stop' : 'start', id: 1 });
  const second = connect('Second');
  act({ kind: 'permission', id: second.id, access: 'routine' });
  await call(second.code, add);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM activity WHERE source='Work'").get()!.total, 60);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM activity WHERE source='Second'").get()!.total, 1);
  } finally {
    db.close();
  }
  const restarted = fixture(t, path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(restarted.call(code, add), /already added/);
  assert.equal(
    ((await restarted.call(second.code, add)) as { alreadyRecorded: boolean }).alreadyRecorded,
    true,
  );
  await assert.rejects(restarted.call(code, { ...add, requestId: 'previous-0' }), /already added/);
});

test('undoing sequential stops requires a separate decision for recorded and running overlaps', async (t) => {
  const { call, act, routine, state, tick } = fixture(t);
  const code = routine();
  const stops: number[] = [];
  for (const name of ['Studio', 'Review']) {
    const { projectId: id } = (await call(code, { op: 'create', name })) as { projectId: number };
    await call(code, { op: 'start', id });
    tick(30);
    await call(code, { op: 'stop', id });
    stops.push(state().activity![0].id);
    tick();
  }
  const [first, second] = stops;
  const item = (id: number) => state().activity!.find((row) => row.id === id)!;
  assert.throws(() => act({ kind: 'undoAutomatic', id: first }), /overlap/);
  assert.equal(item(first).overlap, 'recorded');
  assert.equal(state().entries.filter((e) => e.end === null).length, 0);
  act({ kind: 'undoAutomatic', id: first, overlap: 'recorded' });
  assert.equal(item(second).overlap, 'running');
  assert.throws(() => act({ kind: 'undoAutomatic', id: second }), /overlap/);
  assert.throws(() => act({ kind: 'undoAutomatic', id: second, overlap: 'recorded' }), /overlap/);
  assert.equal(state().entries.filter((e) => e.end === null).length, 1);
  act({ kind: 'undoAutomatic', id: second, overlap: 'running' });
  assert.equal(state().entries.filter((e) => e.end === null).length, 2);
});

test('migrating client defaults and request digests preserves failed migrations for retry', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE clients(id INTEGER PRIMARY KEY, name TEXT, code TEXT, access TEXT);
      INSERT INTO clients VALUES(1, 'Home', 'fixture', 'read');
      CREATE TABLE activity(id INTEGER PRIMARY KEY, request TEXT);
      INSERT INTO activity VALUES(1, 'original');
      CREATE TRIGGER blocked BEFORE UPDATE ON activity BEGIN SELECT RAISE(ABORT,'migration blocked'); END;`);
    assert.throws(() => migrate(db, ':memory:'), /migration blocked/);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 0);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='time_requests'").get(), undefined);
    assert.equal(
      db.prepare("SELECT 1 FROM pragma_table_info('clients') WHERE name='assistant'").get(),
      undefined,
    );
    assert.equal(db.prepare('SELECT request FROM activity').get()!.request, 'original');
    db.exec('DROP TRIGGER blocked');
    migrate(db, ':memory:');
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, schemaVersion);
    const migrated = new Connections(db);
    assert.equal(migrated.list()[0].assistant, 'other');
    assert.throws(() => migrated.checkRequest('original'), /already added/);
  } finally {
    db.close();
  }
});

test('the first timer request publishes its client and refuses activity for a no-op', async (t) => {
  const { routine, act, call, state, db } = fixture(t);
  const code = routine();
  act({ kind: 'create', name: 'Studio', color: 0, icon: 0, pinned: false, start: false });
  await call(code, { op: 'start', id: 1 });
  assert.equal(state().clients![0].connected, true);
  assert.equal(state().activity![0].op, 'start');
  assert.throws(
    () => db.commit({ kind: 'start', id: 1 }, { op: 'start', source: 'Work', automatic: true }),
    /Nothing changed/,
  );
  assert.equal(db.connections.recent().length, 1);
  const current = state();
  assert.deepEqual(
    receiveUpdate(current, { revision: current.revision + 1, pending: null, changed: [], activity: [] })
      ?.activity,
    [],
  );
});

test('named assistants require approval for concurrent time and cannot make invalid edits', async (t) => {
  const { call, act, state, answer, tick, connect } = fixture(t);
  const { code } = connect('Other assistant');
  assert.equal(((await call(code, { op: 'check' })) as { access: string }).access, 'ask');
  for (const name of ['Studio', 'Notes'])
    act({ kind: 'create', name, color: 0, icon: 0, pinned: false, start: name === 'Studio' });
  tick(60);
  const attempt = call(code, { ...add, id: 2, date: '2026-12-14', minutes: 30 });
  const pending = state().pending;
  assert.ok(pending?.op === 'add' && pending.overlap);
  answer('allow');
  const { entryId } = (await attempt) as { entryId: number };
  await assert.rejects(call(code, { op: 'edit', entryId, minutes: 31 }), /future/);
  tick(60);
  const start = new Date(2026, 11, 14, 15, 10).getTime();
  act({ kind: 'save', projectId: 2, start, end: start + 60000, note: 'Adjacent' });
  await assert.rejects(call(code, { op: 'edit', entryId, minutes: 45 }), /already has a time entry/);
  assert.equal(state().pending, null);
  assert.equal(state().entries.find((e) => e.id === entryId)!.end, new Date(2026, 11, 14, 15).getTime());
});

test('routine add escalates on dates older than 14 days, closed budget periods, or reviewed periods', async (t) => {
  const { call, act, routine, state, answer } = fixture(t);
  const code = routine();
  act({
    kind: 'create',
    name: 'Client',
    color: 0,
    icon: 0,
    pinned: false,
    start: false,
    billing: {
      effective: '2026-01-01',
      terms: {
        ...initialTerms,
        billable: true,
        rate: 100,
        budget: {
          minutes: 600,
          period: 'month',
          basis: 'billable',
          overage: 'review',
          thresholds: [],
          desktop: false,
        },
      },
    },
  });
  // Recent date inside the current open billing period stays automatic.
  await call(code, { op: 'add', id: 1, date: '2026-12-11', minutes: 60, requestId: 'recent-open' });
  assert.equal(state().pending, null);
  // Date older than 14 days requires approval.
  const older = call(code, { op: 'add', id: 1, date: '2025-06-05', minutes: 60, requestId: 'too-old' });
  assert.equal(state().pending?.op, 'add');
  answer('deny');
  await assert.rejects(older, /denied/);
  // Date within 14 days (2026-11-30 is 14 days before 2026-12-14) in a closed monthly budget period requires approval.
  const closed = call(code, { op: 'add', id: 1, date: '2026-11-30', minutes: 60, requestId: 'closed-month' });
  assert.equal(state().pending?.op, 'add');
  answer('allow');
  await closed;
  // Once a billing review decision exists for the current period, routine add escalates to approval.
  act({
    kind: 'reviewBilling',
    projectId: 1,
    key: '2026-12-01|2027-01-01|billable|600|test',
    decision: 'bill',
  });
  const reviewed = call(code, {
    op: 'add',
    id: 1,
    date: '2026-12-10',
    minutes: 60,
    requestId: 'after-review',
  });
  assert.equal(state().pending?.op, 'add');
  answer('allow');
  await reviewed;
});

test('adding, changing or deleting time in a billed period always asks and never answers an older question', async (t) => {
  const { call, act, routine, state, answer } = fixture(t);
  const code = routine();
  act({
    kind: 'create',
    name: 'Client',
    color: 0,
    icon: 0,
    start: false,
    billing: { effective: '2026-01-01', terms: { ...initialTerms, billable: true, rate: 100 } },
  });
  const add = (requestId: string, date = '2026-12-11') =>
    call(code, { op: 'add', id: 1, date, minutes: 60, requestId });
  await add('before-billing');
  assert.equal(state().pending, null);
  // Marking the period while a request waits changes what the dialog says.
  const [entry] = state().entries;
  const edit = call(code, { op: 'edit', entryId: entry.id, minutes: 30 });
  act({ kind: 'markBilled', projectIds: [1], from: '2026-12-11', to: '2026-12-11' });
  await assert.rejects(edit, /changed/i);
  assert.equal(state().pending, null);
  assert.equal(billedDuring(state().billing, 1, entry.start, entry.end!), 'time');
  const billed = add('after-billing');
  assert.equal(state().pending?.op, 'add');
  answer('allow');
  await billed;
  await add('another-day', '2026-12-10');
  assert.equal(state().pending, null);
  assert.equal(state().entries.length, 3);
});

test('pending check runs before data lookups, routine bursts rate-limit, and denials trigger cooldown or disconnect', async (t) => {
  const { call, act, routine, connect, state, tick } = fixture(t);
  const code = routine();
  const ask = connect('AskHelper');
  act({ kind: 'create', name: 'Alpha', color: 0, icon: 0, pinned: false, start: false });
  // While a request is pending, another assistant gets the waiting error before probing entry IDs.
  const first = call(ask.code, { op: 'create', name: 'Beta' });
  await assert.rejects(call(code, { op: 'edit', entryId: 999999, minutes: 10 }), /waiting for approval/);
  act({ kind: 'answer', request: state().pending!.id, decision: 'deny' });
  await assert.rejects(first, /denied/);
  // Five consecutive denials trigger a cooldown that clears after time advances.
  for (let i = 0; i < 4; i++) {
    const req = call(ask.code, { op: 'create', name: 'Beta' });
    act({ kind: 'answer', request: state().pending!.id, decision: 'deny' });
    await assert.rejects(req, /denied/);
  }
  await assert.rejects(call(ask.code, { op: 'create', name: 'Beta' }), /Wait a moment/);
  tick(1);
  // Deny & disconnect atomically rejects and revokes the assistant.
  const third = call(ask.code, { op: 'create', name: 'Beta' });
  act({ kind: 'answer', request: state().pending!.id, decision: 'disconnect' });
  await assert.rejects(third, /disconnected/);
  await assert.rejects(call(ask.code, { op: 'status' }), /revoked/);
  // Routine mutations rate-limit at 60 per minute and recover after 60 seconds.
  for (let i = 0; i < 60; i++) await call(code, { op: i % 2 ? 'stop' : 'start', id: 1 });
  await assert.rejects(call(code, { op: 'start', id: 1 }), /Too many automatic requests/);
  tick(1);
  await call(code, { op: 'start', id: 1 });
});

test('assistant notes are shown before saving, kept out of replies and removed by undo', async (t) => {
  const { call, act, connect, routine, answer, tick, state, db } = fixture(t);
  const code = routine();
  const asking = connect('Asks').code;
  await call(code, { op: 'create', name: 'Studio' });

  // Invisible and direction-changing characters cannot disguise the text being approved.
  const request = call(asking, { ...add, note: ' Fixed\u202Elogin\nand tests ' });
  assert.equal((state().pending as { note?: string }).note, 'Fixed login and tests');
  answer('allow');
  const added = (await request) as { entryId: number };
  assert.equal(db.entry(added.entryId)!.note, 'Fixed login and tests');
  assert.doesNotMatch(JSON.stringify([added, state().activity]), /login/);

  // A blank note is the same as no note.
  await call(code, { op: 'start', id: 1 });
  tick();
  await call(code, { op: 'stop', id: 1, note: '\u200B' });
  assert.equal(db.snapshot().entries[0].note, '');
  tick();

  await call(code, { op: 'start', id: 1 });
  const timer = db.snapshot().entries[0];
  act({ kind: 'save', ...timer, note: 'My plan 🧵' });
  tick();
  const stopped = await call(code, { op: 'stop', id: 1, note: 'Shipped it 🚀' });
  assert.doesNotMatch(JSON.stringify([stopped, state().activity]), /plan|Shipped/);
  assert.equal(db.entry(timer.id)!.note, 'My plan 🧵\nShipped it 🚀');
  // Undo resumes the timer with only the note the user wrote.
  act({ kind: 'undoAutomatic', id: state().activity![0].id });
  assert.deepEqual({ ...db.entry(timer.id) }, { ...timer, note: 'My plan 🧵' });

  await assert.rejects(call(code, { op: 'stop', id: 1, note: 'a'.repeat(495) }), /no room/);
  assert.equal(db.entry(timer.id)!.end, null);
  assert.equal(state().pending, null);
  // An edit after the stop still blocks undo, so newer text is never cut.
  await call(code, { op: 'stop', id: 1, note: 'Done' });
  act({ kind: 'save', ...db.entry(timer.id)!, note: 'My plan 🧵\nDone and reviewed' });
  assert.equal(state().activity![0].canUndo, false);
});

test('reports cover a month or any local dates, including history outside the live window', async (t) => {
  const { call, act, routine, state } = fixture(t);
  const code = routine();
  await call(code, { op: 'create', name: 'Studio' });
  await call(code, { op: 'create', name: 'Research' });
  const at = (month: number, day: number, hour: number) => new Date(2026, month - 1, day, hour).getTime();
  const save = (projectId: number, start: number, end: number) =>
    act({ kind: 'save', projectId, start, end, note: 'Private note' });
  save(1, at(3, 1, 9), at(3, 1, 11));
  save(2, at(3, 1, 10), at(3, 1, 12));
  save(1, at(3, 31, 23), at(4, 1, 1));
  save(1, at(12, 1, 9), at(12, 1, 10));
  save(1, at(12, 14, 9), at(12, 14, 10));
  assert.ok(state().entries.length < 5, 'March is outside the live window');
  type Report = {
    period: string;
    from: string;
    to: string;
    elapsedMs: number;
    projectMs: number;
    projects: { id: number; ms: number }[];
  };
  const report = async (input: { period?: 'today' | 'week' | 'month'; from?: string; to?: string }) =>
    (await call(code, { op: 'report', ...input })) as Report;
  const hours = (n: number) => n * 3600000;

  const march = await report({ from: '2026-03-01', to: '2026-03-31' });
  assert.equal(march.period, 'custom');
  assert.equal(march.from, new Date(2026, 2, 1).toISOString());
  assert.equal(march.to, new Date(2026, 3, 1).toISOString());
  assert.equal(march.projectMs, hours(5));
  assert.equal(march.elapsedMs, hours(4));
  assert.deepEqual(
    march.projects.map(({ id, ms }) => [id, ms]),
    [
      [1, hours(3)],
      [2, hours(2)],
    ],
  );
  assert.doesNotMatch(JSON.stringify(march), /Private/);
  assert.equal((await report({ from: '2026-04-01', to: '2026-04-01' })).projectMs, hours(1));
  assert.equal((await report({ period: 'month' })).projectMs, hours(2));
  assert.equal((await report({ period: 'today' })).projectMs, hours(1));
  // A month in progress ends now rather than in the future.
  const december = await report({ from: '2026-12-01', to: '2026-12-31' });
  assert.equal(december.to, new Date(2026, 11, 14, 14).toISOString());
  assert.equal(december.projectMs, hours(2));

  for (const [input, error] of [
    [{}, /Choose today/],
    [{ from: '2026-03-01' }, /both a from and a to date/],
    [{ period: 'week', from: '2026-03-01', to: '2026-03-02' }, /not both/],
    [{ from: '2026-03-02', to: '2026-03-01' }, /on or after/],
    [{ from: '2026-12-15', to: '2026-12-16' }, /through today/],
    [{ from: '2025-01-01', to: '2026-01-02' }, /366 days/],
    [{ from: '2026-02-30', to: '2026-03-01' }, /Invalid/],
  ] as const)
    await assert.rejects(report(input), error);
});

test('budget hours include a running timer without rates, and stop when access is revoked', async (t) => {
  const { call, act, connect, tick, state } = fixture(t);
  const { code, id } = connect('Reader');
  act({ kind: 'permission', id, access: 'read' });
  assert.deepEqual(await call(code, { op: 'budgets' }), { budgets: [] });
  assert.equal(state().clients![0].connected, true);
  const budget: Omit<Budget, 'period'> = {
    minutes: 120,
    basis: 'tracked',
    overage: 'warn',
    thresholds: [80],
    desktop: false,
  };
  const create = (name: string, period: 'month' | 'lifetime') =>
    act({
      kind: 'create',
      name,
      color: 0,
      icon: 0,
      start: false,
      billing: {
        effective: '2020-01-01',
        terms: { ...initialTerms, rate: 12345, currency: 'USD', budget: { ...budget, period } },
      },
    });
  create('Studio', 'month');
  create('Research', 'lifetime');
  act({ kind: 'start', id: 1 });
  tick(90);
  const reply = (await call(code, { op: 'budgets' })) as { budgets: Record<string, unknown>[] };
  assert.deepEqual(reply.budgets[0], {
    projectId: 1,
    name: 'Studio',
    period: 'month',
    from: new Date(2026, 11, 1).toISOString(),
    until: new Date(2027, 0, 1).toISOString(),
    basis: 'tracked',
    limitMs: 120 * 60000,
    usedMs: 90 * 60000,
    remainingMs: 30 * 60000,
    percent: 75,
  });
  assert.equal(reply.budgets[1].from, null);
  assert.equal(reply.budgets[1].until, null);
  assert.doesNotMatch(JSON.stringify(reply), /rate|USD|123|rounding|earning/i);

  const revoked = call(code, { op: 'budgets' });
  act({ kind: 'disconnect', id });
  await assert.rejects(revoked, /revoked/);
});

test('budget hours report an unavailable worker instead of an empty list', async (t) => {
  const store = new Tracker(':memory:');
  const svc = new Service(
    store,
    () => {},
    2000,
    undefined,
    Date.now,
    async () => undefined,
  );
  t.after(() => svc.close());
  svc.dispatch(0, { kind: 'connect', name: 'Reader' });
  await assert.rejects(
    svc.tool('Local MCP', { op: 'budgets' }, new AbortController().signal, svc.connectionCode(1)),
    /unavailable/,
  );
});

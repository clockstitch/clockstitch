import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  mkdirSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recoverDatabase, isDamagedDatabase } from '../src/recovery';
import { planImport } from '../src/transfers';
import { profileDir, databasePath } from '../src/profile';
import { Tracker } from '../src/store';
import { schemaVersion } from '../src/migrations';
import { Backups, expiredAutos, readBackup } from '../src/backups';
import { Service } from '../src/service';
import { dayStart, type Action, type BackupItem } from '../src/model';

const restore = (svc: Service, b: Backups, token: string, resume: boolean) =>
  svc.restoreWith(async (revision) => {
    b.restore(token, resume, { revision, pending: null });
  });
const startTime = Date.parse('2026-12-13T13:00:00Z');
const hour = 3600000;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-backup-'));
  const external = mkdtempSync(join(tmpdir(), 'clockstitch-drive-'));
  const file = join(dir, 'clockstitch.sqlite');
  let now = startTime;
  const clock = () => now;
  const store = new Tracker(file, clock);
  const svc = new Service(store, () => {});
  const b = new Backups(dir, store, clock);
  const state = () => svc.snapshot();
  const act = (a: Action) => svc.dispatch(state().revision, a);
  const project = (name: string, start = false) =>
    act({ kind: 'create', name, start, icon: 2, color: 1, pinned: true, mode: 'parallel' });
  const auto = () => b.automatic(state());
  const advance = (ms: number) => (now += ms);
  t.after(() => {
    svc.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  });
  return { b, store, svc, state, dir, external, file, auto, act, project, clock, advance };
}

test('a backup failure returns the current list and only exposes messages from errors', (t) => {
  const { b } = fixture(t);
  b.create('manual');
  const status = b.status();
  assert.deepEqual(b.failure(Error('disk full')), { error: 'disk full', status });
  assert.deepEqual(b.failure({ message: 'unexpected details' }), { error: 'Backup failed.', status });
});

test('backup checksums match format 1 across empty, exact and partial batches', async (t) => {
  const { b, store, project } = fixture(t);
  const { createHash } = await import('node:crypto');
  project('Résumé 🕐');
  const check = () => {
    const { projects, entries, settings } = store.snapshot();
    const saved = b.create('manual');
    const original = JSON.stringify([
      1,
      saved.created,
      'manual',
      projects,
      entries,
      settings.seconds,
      settings.shortcuts,
      settings.sundayStart,
    ]);
    assert.equal(saved.checksum, createHash('sha256').update(original).digest('hex'));
    assert.deepEqual(readBackup(join(b.folder, saved.file)).data.entries, entries);
  };
  check();
  for (const count of [1024, 1025]) {
    const first = store.snapshot().entries.length;
    store.append({
      projects: [],
      skipped: 0,
      entries: Array.from({ length: count }, (_, i) => ({
        project: 'Résumé 🕐',
        start: (first + i) * 2,
        end: (first + i) * 2 + 1,
        note: 'Comma, "quotes", newline\n and brackets ] [ 中文 ' + i,
      })),
    });
    check();
  }
});

test('a CSV instant stop can share the start of a timer in either insertion order', (t) => {
  const { store, b, project, clock, advance, state } = fixture(t);
  project('Studio');
  const start = new Date(clock()).toISOString();
  function instant(note: string) {
    const csv = 'Project,Start,End,Note,Running\nStudio,' + start + ',' + start + ',' + note + ',0';
    const plan = planImport(
      csv,
      { projects: store.projects(), entries: store.importEntries.bind(store) },
      clock(),
    );
    assert.equal(plan.entries.length, 1);
    store.append(plan);
  }
  instant('Before');
  store.commit({ kind: 'start', id: 1 });
  instant('After');
  for (const running of [true, false]) {
    advance(hour);
    if (!running) store.commit({ kind: 'stop', id: 1 });
    const before = store.snapshot().entries;
    assert.equal(before.length, 3);
    const saved = b.create('manual');
    assert.deepEqual(readBackup(join(b.folder, saved.file)).data.entries, before);
    const preview = b.select(saved.file, state());
    assert.deepEqual(preview.running, running ? ['Studio'] : []);
    b.restore(preview.token, true, state());
    assert.deepEqual(store.snapshot().entries, before);
  }
});

test('post-write verification rejects a valid SQLite file whose rows changed after hashing', (t) => {
  const { b, project, store } = fixture(t);
  project('Original');
  // Change the copy between hashing its rows and inserting the checksum.
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (sql.startsWith('INSERT INTO clockstitch_backup'))
      this.exec("UPDATE projects SET name='Unexpected change'");
    return prepare.call(this, sql);
  });
  assert.throws(() => b.create('manual'), /intact/);
  assert.deepEqual(readdirSync(b.folder), []);
  assert.equal(store.snapshot().projects[0].name, 'Original');
});

test('a different intact backup swapped in before verification is never published', (t) => {
  const { b, project } = fixture(t);
  const previous = b.create('manual');
  project('New project');
  const close = DatabaseSync.prototype.close;
  t.mock.method(
    DatabaseSync.prototype,
    'close',
    function (this: DatabaseSync) {
      const file = this.location()!;
      close.call(this);
      copyFileSync(join(b.folder, previous.file), file);
    },
    { times: 1 },
  );
  assert.throws(() => b.create('manual'), /Backup verification failed/);
  assert.deepEqual(readdirSync(b.folder), [previous.file]);
});

test('failed retention is retried without duplicating the verified automatic snapshot', (t) => {
  const { b, store, project } = fixture(t);
  project('Original', true);
  const data = store.snapshot();
  b.ensure();
  // A folder check fails only after the new file has been published.
  const check = t.mock.method(b, 'ensure', () => {
    if (readdirSync(b.folder).length) throw Error('temporarily unavailable');
  });
  assert.equal(b.automatic(data), true);
  check.mock.restore();
  const saved = b.status();
  assert.match(saved.warning, /Backup saved.*could not be removed/);
  assert.equal(saved.items.length, 1);
  assert.deepEqual(readBackup(join(b.folder, saved.items[0].file)).data, data);
  assert.equal(b.automatic(data), true);
  assert.equal(b.status().warning, '');
  assert.equal(b.automatic(data), false);
  assert.equal(b.automatic(store.snapshot()), false);
  assert.deepEqual(b.status().items, saved.items);
});

test('automatic snapshots include committed WAL data and suppress idle duplicates across launches', (t) => {
  const { b, auto, state, project, advance, act, dir, store, clock } = fixture(t);
  assert.equal(auto(), false);
  project('Project A');
  act({ kind: 'archive', id: 1, archived: true });
  project('Project B', true);
  act({ kind: 'save', id: 1, projectId: 2, start: clock(), end: null, note: 'A private note' });
  act({ kind: 'settings', key: 'seconds', value: false });
  assert.equal(auto(), true);
  const first = b.status().items[0];
  const path = join(b.folder, first.file);
  assert.deepEqual(readdirSync(b.folder), [first.file]);
  const backup = readBackup(path);
  assert.deepEqual(backup.data, store.snapshot());
  assert.equal(backup.data.entries[0].note, 'A private note');
  assert.equal(backup.data.projects[0].archived, true);
  assert.equal(backup.data.settings.seconds, false);
  act({ kind: 'connect', name: 'Work' });
  advance(hour - 1);
  assert.equal(auto(), false);
  assert.equal(new Backups(dir, store, clock).automatic(state()), false);
  advance(1);
  assert.equal(auto(), true);
  const second = join(b.folder, b.status().items[0].file);
  const db = new DatabaseSync(second, { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM preferences WHERE key IN ('connector','control')").get()?.n,
      0,
    );
  } finally {
    db.close();
  }
  advance(5);
  act({ kind: 'stopAll' });
  assert.equal(auto(), true);
  advance(36 * hour);
  assert.equal(auto(), false);
  assert.equal(b.status().items.length, 3);
  rmSync(join(b.folder, b.status().items[0].file));
  assert.equal(auto(), true);
  assert.equal(b.status().items.length, 3);
});

test('the reminder limit belongs to this computer, not to a backup', async (t) => {
  const { b, project, svc, state, act, auto } = fixture(t);
  project('Studio', true);
  act({ kind: 'reminder', minutes: 240 });
  assert.equal(auto(), true);
  act({ kind: 'reminder', minutes: 60 });
  assert.equal(auto(), false, 'changing the limit needs no new backup');
  const { file } = b.create('manual');
  assert.equal(readBackup(join(b.folder, file)).data.reminder, undefined);
  // An older build copies preferences it doesn't know.
  const copy = new DatabaseSync(join(b.folder, file));
  copy.exec("INSERT INTO preferences(key,value) VALUES('reminder',30)");
  copy.close();
  await restore(svc, b, b.select(file, state()).token, false);
  assert.equal(state().projects[0].name, 'Studio');
  assert.equal(state().reminder, 60);
});

test('restore stops captured timers at copy time, revokes access, and leaves a reversible safety copy', async (t) => {
  const { b, project, svc, state, advance, act, file, store } = fixture(t);
  project('First', true);
  act({ kind: 'settings', key: 'sundayStart', value: true });
  act({ kind: 'settings', key: 'shortcuts', value: false });
  act({ kind: 'connect', name: 'Work' });
  advance(45000);
  const saved = b.create('manual');
  advance(2 * hour);
  project('Second', true);
  act({ kind: 'settings', key: 'shortcuts', value: true });
  act({ kind: 'settings', key: 'sundayStart', value: false });
  const before = store.snapshot();
  const preview = b.select(saved.file, state());
  assert.deepEqual(preview.running, ['First']);
  assert.equal(preview.projects, 1);
  assert.equal(preview.sessions, 1);
  await restore(svc, b, preview.token, false);
  assert.equal(state().entries[0].end, saved.created);
  assert.equal(state().projects.length, 1);
  assert.deepEqual(state().settings, {
    seconds: true,
    sundayStart: true,
    shortcuts: false,
  });
  assert.equal(state().clients, undefined);
  await assert.rejects(restore(svc, b, preview.token, false), /Review/);
  const safety = b.status().items[0];
  assert.equal(safety.kind, 'safety');
  advance(30000);
  const undo = b.select(safety.file, state());
  assert.deepEqual(undo.running, ['First', 'Second']);
  await restore(svc, b, undo.token, true);
  assert.deepEqual(state().entries, before.entries);
  assert.deepEqual(state().projects, before.projects);
  assert.equal(state().settings.shortcuts, true);
  assert.equal(state().settings.sundayStart, false);
  assert.equal(state().clients, undefined);
  const connection = new Tracker(file);
  try {
    assert.deepEqual(connection.snapshot(), store.snapshot());
  } finally {
    connection.close();
  }
});

test('a locked temporary file cannot hide a committed restore from the desktop', async (t) => {
  const { b, dir, project, store, state, svc } = fixture(t);
  project('Original');
  const saved = b.create('manual');
  project('Later');
  const { token } = b.select(saved.file, state());
  const remove = fs.rmSync;
  const lock: typeof remove = (path, options) => {
    if (String(path).includes('.Clockstitch-restore-')) throw Error('file busy');
    remove(path, options);
  };
  const locked = t.mock.method(fs, 'rmSync', lock);
  syncBuiltinESMExports();
  try {
    await restore(svc, b, token, false);
  } finally {
    locked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(store.snapshot().projects.length, 1);
  assert.deepEqual(state().projects, store.snapshot().projects);
  const partials = () => readdirSync(dir).filter((file) => file.endsWith('.partial'));
  assert.equal(partials().length, 1);
  b.clearInterrupted();
  assert.deepEqual(partials(), []);
});

test('rejects invalid files, path traversal, tampering and file replacement without changing live data', async (t) => {
  const { b, dir, file, project, state, svc, store, advance } = fixture(t);
  project('Original');
  const saved = b.create('manual');
  const path = join(b.folder, saved.file);
  const external = join(dir, 'external.sqlite');
  copyFileSync(path, external);
  advance(hour);
  project('Another');
  const unchanged = store.snapshot();
  assert.throws(() => b.select('../' + saved.file, state()), /intact/);
  assert.throws(() => b.preview(file, state()), /intact/);
  assert.throws(() => b.preview(b.folder, state()), /intact/);
  const preview = b.preview(external, state());
  const alternate = b.create('manual');
  copyFileSync(join(b.folder, alternate.file), external);
  await assert.rejects(restore(svc, b, preview.token, false), /file changed/);
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.endsWith('.partial')),
    [],
  );
  const copy = new DatabaseSync(path);
  try {
    copy.exec("UPDATE projects SET name='Altered'");
  } finally {
    copy.close();
  }
  assert.throws(() => b.preview(path, state()), /intact/);
  writeFileSync(external, 'not a database');
  assert.throws(() => b.preview(external, state()), /intact/);
  assert.deepEqual(unchanged, store.snapshot());
  assert.equal(
    b.status().items.some((i) => i.kind === 'safety'),
    false,
  );
});

test('refuses a stale preview or a pending timer approval', async (t) => {
  const { b, state, svc, project, act } = fixture(t);
  project('First');
  const saved = b.create('manual');
  const old = b.select(saved.file, state());
  act({ kind: 'connect', name: 'Work' });
  await assert.rejects(restore(svc, b, old.token, false), /Review/);
  const request = svc.tool(
    'Desktop helper',
    { op: 'start', id: 1 },
    new AbortController().signal,
    svc.connectionCode(1),
  );
  const pending = state().pending!;
  const current = b.select(saved.file, state());
  await assert.rejects(restore(svc, b, current.token, false), /Review/);
  act({ kind: 'answer', request: pending.id, decision: 'deny' });
  await assert.rejects(request, /denied/);
  assert.equal(state().entries.length, 0);
  assert.equal(b.status().items.length, 1);
});

test('blocked safety backup and failed transaction leave current data intact, automatic backups retry', async (t) => {
  const { b, dir, store, project, svc, state, auto } = fixture(t);
  project('First');
  const saved = b.create('manual');
  const external = join(dir, 'external.sqlite');
  copyFileSync(join(b.folder, saved.file), external);
  project('Second');
  const current = store.snapshot();
  const preview = b.preview(external, state());
  renameSync(b.folder, join(dir, 'old'));
  writeFileSync(b.folder, 'cannot create directory');
  await assert.rejects(restore(svc, b, preview.token, false), /safety copy/);
  assert.deepEqual(store.snapshot(), current);
  assert.equal(auto(), true);
  assert.ok(b.status().warning);
  rmSync(b.folder);
  assert.equal(auto(), true);
  assert.equal(b.status().warning, '');
  assert.equal(b.status().items.length, 1);
  assert.throws(
    () =>
      store.replace({ ...current, projects: [current.projects[0], current.projects[0]] }, startTime, false),
    /UNIQUE/,
  );
  assert.deepEqual(store.snapshot(), current);
});

test('restore streams the same verified rows across a concurrent change to the backup', (t) => {
  const { dir, store, b, project, external, state } = fixture(t);
  project('Original');
  // The file must exceed SQLite's page cache. Otherwise a second scan of
  // a changed file can appear consistent by reusing only cached pages.
  const entries = Array.from({ length: 8193 }, (_, i) => ({
    id: i + 1,
    projectId: 1,
    start: 2 * i,
    end: 2 * i + 1,
    note: 'Original ' + i + 'x'.repeat(350),
    ...(i === 0 ? { billableMinutes: 0 } : {}),
  }));
  store.replace({ ...store.snapshot(), entries }, startTime, true);
  const file = join(external, 'restore.sqlite');
  copyFileSync(join(b.folder, b.create('manual').file), file);
  const writer = new DatabaseSync(file);
  try {
    store.commit({ kind: 'delete', id: 1 });
    const preview = b.preview(file, state());
    assert.equal(preview.sessions, entries.length);
    const create = b.create.bind(b);
    t.mock.method(b, 'create', (kind: Parameters<typeof create>[0]) => {
      writer.exec("UPDATE sessions SET note='Changed' WHERE id=1");
      return create(kind);
    });
    t.mock.method(store, 'snapshot', () => assert.fail('restore must not retain a full snapshot'));
    b.restore(preview.token, true, state());
    assert.equal(writer.prepare('SELECT note FROM sessions WHERE id=1').get()!.note, 'Changed');
    assert.deepEqual({ ...store.entry(1) }, entries[0]);
    assert.deepEqual({ ...store.entry(entries.length) }, entries.at(-1));
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith('.partial')),
      [],
    );
    assert.equal(store.current().entries.length, 0);
  } finally {
    writer.close();
  }
});

test('an interrupted session stream rolls back the whole replacement', (t) => {
  const { store, project } = fixture(t);
  project('Preserve', true);
  const before = store.snapshot();
  function* interrupted() {
    yield { id: 1, projectId: 1, start: 1, end: 2, note: 'Partial', billableMinutes: 0 };
    throw Error('Lost read');
  }
  assert.throws(() => store.replace({ ...before, entries: interrupted() }, startTime, true), /Lost read/);
  assert.deepEqual(store.snapshot(), before);
});

test('retention covers the latest ten plus a daily snapshot on each of thirty active days', () => {
  const items: BackupItem[] = [];
  for (let day = 0; day < 35; day++)
    for (let n = 0; n < 15; n++) {
      items.push({
        file: day + '-' + n,
        created: new Date(2026, 11, 13 - 2 * day, 12, 0).getTime() - 60000 * n,
        kind: 'auto',
        size: 10,
      });
    }
  items.push(
    { file: 'manual', created: 0, kind: 'manual', size: 10 },
    { file: 'safety', created: 0, kind: 'safety', size: 10 },
  );
  const expired = new Set(expiredAutos([...items].reverse()));
  const kept = items.filter((i) => !expired.has(i));
  assert.deepEqual(kept.slice(0, 10), items.slice(0, 10));
  assert.equal(new Set(kept.filter((i) => i.kind === 'auto').map((i) => dayStart(i.created))).size, 30);
  assert.deepEqual(
    kept.slice(10, 39).map((i) => i.file),
    Array.from({ length: 29 }, (_, i) => i + 1 + '-0'),
  );
  assert.deepEqual(
    kept.slice(39).map((i) => i.kind),
    ['manual', 'safety'],
  );
});

test('real cleanup leaves unrecognized files, manual copies, safety copies and damaged files alone', (t) => {
  const { b, project, advance, act, auto } = fixture(t);
  project('First');
  b.create('manual');
  b.create('safety');
  writeFileSync(join(b.folder, 'extra.sqlite'), 'unrelated');
  const damaged = 'Clockstitch-1000000000000-auto-00000000.sqlite';
  writeFileSync(join(b.folder, damaged), 'corrupt');
  for (let i = 0; i < 13; i++) {
    advance(60000);
    act({ kind: 'settings', key: 'seconds', value: i % 2 === 0 });
    auto();
  }
  const files = readdirSync(b.folder);
  assert.equal(files.length, 14);
  assert.ok(files.includes('extra.sqlite') && files.includes(damaged));
  assert.equal(b.status().items.filter((i) => i.kind !== 'auto').length, 2);
});

test('startup recovery preserves damaged SQLite files and ignores other startup errors', (t) => {
  const { b, project, dir, act, advance } = fixture(t);
  project('Restored timer', true);
  act({ kind: 'connect', name: 'Work' });
  advance(15000);
  const saved = b.create('auto');
  const backup = join(b.folder, saved.file);
  const destination = mkdtempSync(join(dir, 'fresh-'));
  const live = join(destination, 'clockstitch.sqlite');
  writeFileSync(live, 'damaged data');
  assert.throws(() => new Tracker(live), isDamagedDatabase);
  assert.equal(isDamagedDatabase(Object.assign(Error('busy'), { errcode: 5 })), false);
  assert.equal(isDamagedDatabase(Error('failed')), false);
  assert.equal(
    recoverDatabase(destination, backup, () => 'cancel'),
    false,
  );
  assert.deepEqual(readdirSync(destination), ['clockstitch.sqlite']);
  assert.throws(() => recoverDatabase(destination, live, () => 'stop'), /intact/);
  assert.deepEqual(readdirSync(destination), ['clockstitch.sqlite']);
  assert.equal(readFileSync(live, 'utf8'), 'damaged data');
  writeFileSync(live + '-wal', 'preserve wal');
  writeFileSync(live + '-shm', 'preserve shm');
  assert.equal(
    recoverDatabase(destination, backup, (source) => {
      assert.equal(source.data.projects[0].name, 'Restored timer');
      return 'stop';
    }),
    true,
  );
  const original = join(
    destination,
    readdirSync(destination).find((f) => f.startsWith('Recovery-'))!,
    'clockstitch.sqlite',
  );
  assert.equal(readFileSync(original, 'utf8'), 'damaged data');
  assert.equal(readFileSync(original + '-wal', 'utf8'), 'preserve wal');
  assert.equal(readFileSync(original + '-shm', 'utf8'), 'preserve shm');
  const reopened = new Tracker(live);
  try {
    const result = reopened.snapshot();
    assert.equal(result.projects[0].name, 'Restored timer');
    assert.equal(result.entries[0].end, saved.created);
    assert.equal(reopened.connections.list().length, 0);
  } finally {
    reopened.close();
  }
});

test('startup recovery rejects missing originals and non-file sidecars before staging a replacement', (t) => {
  const { b, external } = fixture(t);
  const backup = join(b.folder, b.create('manual').file);
  const live = databasePath(external);
  const recover = () => recoverDatabase(external, backup, () => 'resume');
  assert.throws(recover, /original database is missing/);
  assert.deepEqual(readdirSync(external), []);
  writeFileSync(live, 'original');
  mkdirSync(live + '-wal');
  assert.throws(recover, /Cannot safely set aside/);
  assert.equal(readFileSync(live, 'utf8'), 'original');
  assert.ok(statSync(live + '-wal').isDirectory());
  assert.equal(readdirSync(external).length, 2);
});

test('interrupted rollback reports where the original files and staged database can be recovered', (t) => {
  const { b, project, external } = fixture(t);
  project('Restored', true);
  const backup = join(b.folder, b.create('manual').file);
  const live = databasePath(external);
  writeFileSync(live, 'original');
  writeFileSync(live + '-wal', 'sidecar');
  // Moving the originals succeeds, but neither installation nor rollback can write the live path.
  const move: typeof renameSync = (from, to) => {
    if (to === live) throw Error('locked');
    renameSync(from, to);
  };
  assert.throws(
    () => recoverDatabase(external, backup, () => 'resume', move),
    (error: Error) => {
      const folder = readdirSync(external).find((name) => name.startsWith('Recovery-'));
      assert.ok(folder);
      const saved = join(external, folder);
      assert.match(error.message, /Recovery was interrupted/);
      assert.ok(error.message.endsWith(saved));
      assert.equal(readFileSync(databasePath(saved), 'utf8'), 'original');
      assert.equal(readFileSync(live + '-wal', 'utf8'), 'sidecar');
      const staged = new Tracker(join(saved, 'recovered.sqlite'));
      try {
        assert.equal(staged.snapshot().entries[0].end, null);
      } finally {
        staged.close();
      }
      return true;
    },
  );
});

test('a new installation can restore a copied backup, including its notes and archived projects', async (t) => {
  const { b, project, dir, act, advance } = fixture(t);
  project('Past work');
  act({ kind: 'save', projectId: 1, start: startTime - 120000, end: startTime, note: 'Work log' });
  act({ kind: 'archive', id: 1, archived: true });
  advance(5000);
  const destination = mkdtempSync(join(dir, 'second-computer-'));
  const live = join(destination, 'clockstitch.sqlite');
  const file = join(destination, 'my backup.sqlite');
  copyFileSync(join(b.folder, b.create('manual').file), file);
  const store = new Tracker(live);
  const backups = new Backups(destination, store);
  const svc = new Service(store, () => {});
  try {
    const preview = backups.preview(file, svc.snapshot());
    await restore(svc, backups, preview.token, false);
    assert.equal(svc.snapshot().projects[0].archived, true);
    assert.equal(store.snapshot().entries[0].note, 'Work log');
    const restored = svc.snapshot();
    const entries = [...restored.entries, ...svc.history(startTime, restored.revision)];
    assert.equal(entries[0].note, 'Work log');
    const undo = backups.status().items[0];
    assert.equal(undo.kind, 'safety');
    await restore(svc, backups, backups.select(undo.file, svc.snapshot()).token, false);
    assert.equal(svc.snapshot().entries.length, 0);
    assert.equal(svc.snapshot().projects.length, 0);
  } finally {
    svc.close();
  }
});

test('Only manual and safety copies can be removed and the file must match its header', (t) => {
  const { b, project } = fixture(t);
  project('one');
  for (const kind of ['manual', 'safety', 'import', 'upgrade'] as const) {
    const { file } = b.create(kind);
    assert.throws(() => b.remove('../' + file), /Only manual/);
    b.remove(file);
    assert.equal(b.status().items.length, 0);
  }
  const { file } = b.create('auto');
  assert.throws(() => b.remove(file), /Only manual/);
  const fake = file.replace('-auto-', '-manual-');
  copyFileSync(join(b.folder, file), join(b.folder, fake));
  assert.throws(() => b.remove(fake), /intact/);
});

test('Refuse a newer schema without mutating it; recovery rolls back when a WAL move fails', (t) => {
  const { b, project, dir } = fixture(t);
  const path = join(dir, 'future.sqlite');
  const newer = new DatabaseSync(path);
  newer.exec('PRAGMA user_version=' + (schemaVersion + 1));
  newer.close();
  const before = readFileSync(path);
  assert.throws(() => new Tracker(path), /newer version/);
  assert.deepEqual(readFileSync(path), before);
  for (const errcode of [5, 10, 13, 14, 267, 26])
    assert.equal(isDamagedDatabase(Object.assign(Error(), { errcode })), [267, 26].includes(errcode));
  project('source');
  const backup = b.create('manual');
  const target = mkdtempSync(join(dir, 'target-'));
  const file = join(target, 'clockstitch.sqlite');
  writeFileSync(file, 'original');
  writeFileSync(file + '-wal', 'sidecar');
  assert.throws(
    () =>
      recoverDatabase(
        target,
        join(b.folder, backup.file),
        () => 'stop',
        (from, to) => {
          if (String(from).endsWith('-wal')) throw Error('locked');
          renameSync(from, to);
        },
      ),
    /unchanged/,
  );
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.equal(readFileSync(file + '-wal', 'utf8'), 'sidecar');
});

test('Header integrity, schema and row invariants are independently enforced', async (t) => {
  const { b, project, state, clock } = fixture(t);
  const { createHash } = await import('node:crypto');
  project('one', true);
  for (const sql of [
    'CREATE TRIGGER inject AFTER INSERT ON sessions BEGIN SELECT 1; END',
    'CREATE VIEW example AS SELECT * FROM projects',
    'CREATE VIRTUAL TABLE example USING fts5(value)',
    'UPDATE clockstitch_backup SET version=2',
    'PRAGMA user_version=99',
    "INSERT INTO preferences VALUES('connector',1)",
    "INSERT INTO preferences VALUES('control',1)",
    "UPDATE projects SET name=''",
    'UPDATE projects SET archived=1',
    'UPDATE sessions SET projectId=987',
    'UPDATE sessions SET id=0',
    'UPDATE sessions SET start=-1',
    'UPDATE sessions SET start=start-0.5',
    'UPDATE sessions SET end=8640000000000001',
    'UPDATE sessions SET note=zeroblob(1)',
    // Non-overlapping sessions can still reuse an ID in a file without a primary key.
    `CREATE TABLE moved AS SELECT * FROM sessions; DROP TABLE sessions;
     ALTER TABLE moved RENAME TO sessions;
     INSERT INTO sessions SELECT id,projectId,start-1,start,note FROM sessions`,
    'ALTER TABLE sessions ADD COLUMN extra TEXT',
    "UPDATE sessions SET note=printf('%0501d',1)",
    'INSERT INTO sessions(projectId,start,end) SELECT projectId,start-60000,start+1 FROM sessions',
    'INSERT INTO sessions(projectId,start,end) SELECT projectId,start,start+1 FROM sessions',
    `UPDATE sessions SET end=start+10;
     INSERT INTO sessions(projectId,start,end) SELECT projectId,start,start+1 FROM sessions`,
    `UPDATE sessions SET end=start+10;
     INSERT INTO sessions(projectId,start,end) SELECT projectId,start+5,start+5 FROM sessions`,
    'PRAGMA ignore_check_constraints=ON;UPDATE sessions SET end=start-1',
  ]) {
    const backup = b.create('manual');
    const file = join(b.folder, backup.file);
    const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
    try {
      db.exec(sql);
      const d = Tracker.readData(db);
      const checksum = createHash('sha256')
        .update(
          JSON.stringify([
            1,
            backup.created,
            'manual',
            d.projects,
            d.entries,
            d.settings.seconds,
            d.settings.shortcuts,
            d.settings.sundayStart,
          ]),
        )
        .digest('hex');
      db.prepare('UPDATE clockstitch_backup SET checksum=?').run(checksum);
    } finally {
      db.close();
    }
    assert.throws(() => b.preview(file, state()), /intact/, sql);
    assert.throws(() => readBackup(file), /intact/, sql);
  }
  const snapshot = b.create('manual');
  const preview = b.select(snapshot.file, state());
  assert.equal(preview.created, clock());
  assert.throws(
    () => b.restore(preview.token, 'true' as unknown as boolean, state()),
    /Review|restore|choice|preview|request|running/i,
  );
});

test('Snapshot and history remain coherent after another connection imports or restores', (t) => {
  const { store, file, clock, project } = fixture(t);
  project('Alpha');
  const worker = new Tracker(file, clock);
  try {
    const day = clock() - 70 * 86400000;
    const fetch = () => store.history(day, store.currentSince());
    assert.equal(fetch().length, 0);
    const sample = store.snapshot();
    worker.append({
      projects: [],
      skipped: 0,
      entries: [{ project: 'Alpha', start: day - 86400000, end: day + 15 * 86400000, note: 'long' }],
    });
    assert.equal(fetch()[0].note, 'long');
    worker.replace(sample, clock(), false);
    assert.equal(fetch().length, 0);
  } finally {
    worker.close();
  }
});
test('Deterministic action sequences always yield a restorable manual snapshot', (t) => {
  const { b, store, advance, project, clock } = fixture(t);
  let seed = 42;
  const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0);
  for (const n of ['Alpha', 'Beta', 'Gamma']) project(n);
  for (let i = 0; i < 55; i++) {
    const id = (next() % 3) + 1;
    advance(i % 9 === 0 ? -5 : 100);
    if (i % 11 === 0) {
      const start = clock() - (200 - i) * 86400000;
      const csv =
        'Project,Start,End,Note\nCSV,' +
        new Date(start).toISOString() +
        ',' +
        new Date(start + 60000).toISOString() +
        ',Added';
      store.append(planImport(csv, store.snapshot(), clock()));
      assert.deepEqual(readBackup(join(b.folder, b.create('manual').file)).data, store.snapshot());
    }
    const row = store.snapshot().entries.find((e) => e.projectId === id);
    const action: Action =
      row?.end === null
        ? { kind: 'stop', id }
        : i % 5 === 0 && row
          ? { kind: 'delete', id: row.id }
          : i % 4 === 0
            ? { kind: 'archive', id, archived: !store.snapshot().projects[id - 1].archived }
            : i % 3 === 0 && row
              ? { kind: 'save', ...row, note: String(clock()) }
              : { kind: 'start', id, mode: 'parallel' };
    try {
      store.apply(action);
    } catch (e) {
      assert.match((e as Error).message, /Restore|system clock|future/);
    }
    assert.deepEqual(readBackup(join(b.folder, b.create('manual').file)).data, store.snapshot());
  }
});

test('the app and connector use a dedicated Clockstitch profile or the explicit override', (t) => {
  const { dir } = fixture(t);
  const root = join(dir, 'Local');
  const other = join(root, 'Other Time Tracker');
  mkdirSync(join(other, 'Backups'), { recursive: true });
  writeFileSync(join(other, 'other.sqlite'), 'unrelated');
  const expected = join(root, 'Clockstitch Time Tracker');
  assert.equal(profileDir(root), expected);
  assert.equal(databasePath(expected), join(expected, 'clockstitch.sqlite'));
  assert.equal(profileDir(root, dir), dir);
  assert.equal(databasePath(profileDir(root, dir)), join(dir, 'clockstitch.sqlite'));
  assert.equal(readFileSync(join(other, 'other.sqlite'), 'utf8'), 'unrelated');
});

test('backup discovery and interrupted backup cleanup only manage Clockstitch files', (t) => {
  const { b, dir, auto, project, state } = fixture(t);
  project('Existing timer', true);
  assert.ok(auto());
  const current = b.status().items[0].file;
  assert.match(current, /^Clockstitch-\d{13}-auto-[a-f0-9]{8}\.sqlite$/);
  const other = current.replace(/^Clockstitch-/, 'Other-');
  copyFileSync(join(b.folder, current), join(b.folder, other));
  const partial = '.' + other + '.partial';
  writeFileSync(join(b.folder, partial), 'unrelated');
  const folder = current.replace('-auto-', '-manual-');
  mkdirSync(join(b.folder, folder));
  mkdirSync(join(b.folder, '.' + folder + '.partial'));
  const restoreFolder = join(dir, '.Clockstitch-restore-950a0afb-93db-4e6e-b004-a25383fc17f2.partial');
  mkdirSync(restoreFolder);
  b.clearInterrupted();
  assert.ok(statSync(restoreFolder).isDirectory());
  assert.ok(statSync(join(b.folder, '.' + folder + '.partial')).isDirectory());
  assert.deepEqual(
    b.status().items.map((i) => i.file),
    [current],
  );
  assert.equal(b.preview(join(b.folder, current), state()).projects, 1);
  assert.equal(readFileSync(join(b.folder, partial), 'utf8'), 'unrelated');
  assert.deepEqual(readFileSync(join(b.folder, other)), readFileSync(join(b.folder, current)));
});

test('A private folder receives verified snapshots, never the active database or old history files', (t) => {
  const { b, dir, external, project, auto, store, state, advance, clock } = fixture(t);
  project('OneDrive example');
  auto();
  const nested = join(dir, 'Browser');
  mkdirSync(nested);
  const target = join(external, 'OneDrive');
  mkdirSync(target);
  assert.throws(() => b.setDestination(dir), /outside/);
  assert.throws(() => b.setDestination(b.folder), /outside/);
  assert.throws(() => b.setDestination(nested), /outside/);
  const regularFile = join(external, 'file');
  writeFileSync(regularFile, 'not a directory');
  assert.throws(() => b.setDestination(regularFile), /existing folder/);
  assert.throws(() => b.setDestination(''));
  assert.throws(() => b.setDestination(join(external, 'missing')));
  assert.equal(b.status().destination, undefined);
  advance(1);
  b.setDestination(target);
  const [first] = readdirSync(target);
  assert.match(first, /-manual-/);
  assert.equal(readdirSync(target).length, 1);
  assert.equal(b.status().destination?.copiedAt, clock());
  assert.equal(b.preview(join(target, first), state()).projects, 1);
  const reopened = new Backups(dir, store, clock);
  assert.equal(reopened.status().destination?.folder, b.status().destination?.folder);
  project('Next');
  assert.ok(reopened.automatic(state()));
  for (const kind of ['safety', 'import', 'manual'] as const) reopened.create(kind);
  assert.equal(readdirSync(target).length, 5);
  for (const file of readdirSync(target)) {
    assert.deepEqual(readFileSync(join(target, file)), readFileSync(join(b.folder, file)));
    assert.equal(readBackup(join(target, file)).data.projects.length, file === first ? 1 : 2);
  }
  const other = join(external, 'Google Drive');
  mkdirSync(other);
  reopened.setDestination(other);
  assert.equal(readdirSync(target).length, 5);
  assert.equal(readdirSync(other).length, 1);
  reopened.setDestination(null);
  const stopped = new Backups(dir, store, clock);
  assert.equal(stopped.status().destination, undefined);
  stopped.create('manual');
  assert.equal(readdirSync(other).length, 1);
});

test('Offline destination retries after restart even without new changes, leaving unrelated files alone', (t) => {
  const { b, dir, external, store, project, auto, state, advance } = fixture(t);
  const folder = join(external, 'Drive'),
    offline = join(external, 'offline');
  mkdirSync(folder);
  b.setDestination(folder);
  renameSync(folder, offline);
  project('Offline');
  advance(100);
  assert.equal(auto(), true);
  assert.equal(auto(), false);
  const file = b.status().items[0].file;
  assert.equal(readBackup(join(b.folder, file)).data.projects.length, 1);
  assert.equal(b.status().warning, '');
  assert.match(b.status().destination!.warning, /retry/);
  assert.deepEqual(readdirSync(offline).length, 1);
  const gone = b.create('manual');
  b.remove(gone.file);
  renameSync(offline, folder);
  const target = join(folder, file);
  writeFileSync(target, 'unrelated');
  const restarted = new Backups(dir, store);
  assert.ok(restarted.automatic(state()));
  assert.match(restarted.status().destination!.warning, /retry/);
  assert.equal(readFileSync(target, 'utf8'), 'unrelated');
  const configIno = statSync(join(dir, 'backup-destination.json')).ino;
  assert.equal(restarted.automatic(state()), false);
  assert.equal(statSync(join(dir, 'backup-destination.json')).ino, configIno);
  rmSync(target);
  assert.ok(restarted.automatic(state()));
  assert.equal(restarted.status().destination?.warning, '');
  assert.equal(readBackup(target).data.projects.length, 1);
  assert.equal(readdirSync(folder).length, 2);
  assert.equal(restarted.automatic(state()), false);
});

test('a queued copy never follows a redirected destination or overwrites a different valid backup', (t) => {
  const { b, external, advance, auto } = fixture(t);
  const folder = join(external, 'Drive');
  const offline = join(external, 'offline');
  const other = join(external, 'unrelated');
  mkdirSync(folder);
  mkdirSync(other);
  b.setDestination(folder);
  const [original] = readdirSync(folder);
  renameSync(folder, offline);
  symlinkSync(other, folder, 'junction');
  advance(1);
  const { file } = b.create('manual');
  assert.match(b.status().destination!.warning, /retry/);
  assert.deepEqual(readdirSync(other), []);
  renameSync(folder, join(external, 'redirect'));
  renameSync(offline, folder);

  const source = join(b.folder, file);
  const target = join(folder, file);
  const bytes = readFileSync(source);
  const previous = join(folder, original);
  copyFileSync(previous, target);
  auto();
  assert.match(b.status().destination!.warning, /retry/);
  assert.deepEqual(readFileSync(target), readFileSync(previous));
  rmSync(target);
  copyFileSync(previous, source);
  auto();
  assert.deepEqual(readdirSync(folder), [original]);
  assert.match(b.status().destination!.warning, /retry/);

  // A sync client has already delivered the expected bytes before the next retry.
  writeFileSync(source, bytes);
  writeFileSync(target, bytes);
  const inode = statSync(target).ino;
  assert.ok(auto());
  assert.equal(b.status().destination?.warning, '');
  assert.equal(statSync(target).ino, inode);
  assert.deepEqual(readFileSync(target), bytes);
});

test('a replaced partial copy is never published and a cleanup error does not lose the retry', (t) => {
  const { b, external, advance, auto } = fixture(t);
  b.setDestination(external);
  const [previous] = readdirSync(external);
  advance(1);
  const copy = fs.copyFileSync;
  const remove = fs.rmSync;
  let partial = '';
  const swap: typeof copy = (source, target, mode) => {
    copy(source, target, mode);
    partial = String(target);
    copy(join(external, previous), target);
  };
  const lock: typeof remove = (path, options) => {
    if (path === partial) throw Error('sync client is holding the partial file');
    remove(path, options);
  };
  const swapped = t.mock.method(fs, 'copyFileSync', swap);
  const locked = t.mock.method(fs, 'rmSync', lock);
  syncBuiltinESMExports();
  let file: string;
  try {
    file = b.create('manual').file;
  } finally {
    swapped.mock.restore();
    locked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.match(b.status().destination!.warning, /retry/);
  assert.ok(!readdirSync(external).includes(file));
  assert.deepEqual(readFileSync(partial), readFileSync(join(external, previous)));
  assert.ok(auto());
  assert.equal(b.status().destination?.warning, '');
  assert.deepEqual(readFileSync(join(external, file)), readFileSync(join(b.folder, file)));
});

test('An idle check retries a copy after a temporary queue write failure', (t) => {
  const { b, dir, external, auto, project, advance } = fixture(t);
  project('Original');
  assert.ok(auto());
  b.setDestination(external);
  const config = join(dir, 'backup-destination.json');
  // Block atomic replacement without relying on platform-specific permissions.
  renameSync(config, config + '.old');
  mkdirSync(config);
  advance(1);
  project('New data');
  assert.ok(auto());
  const file = b.status().items.find((item) => item.kind === 'auto')!.file;
  const local = join(b.folder, file);
  assert.equal(readBackup(local).data.projects.length, 2);
  assert.match(b.status().destination!.warning, /retry/);
  assert.ok(!readdirSync(external).includes(file));

  rmSync(config, { recursive: true });
  renameSync(config + '.old', config);
  advance(30_000);
  assert.ok(auto());
  assert.deepEqual(readFileSync(join(external, file)), readFileSync(local));
  assert.equal(b.status().destination?.warning, '');
  assert.equal(auto(), false);
});

test('A recovered queue is saved before retrying an offline destination', (t) => {
  const { b, dir, external, auto, store, state } = fixture(t);
  const drive = join(external, 'Drive');
  mkdirSync(drive);
  b.setDestination(drive);
  const config = join(dir, 'backup-destination.json');
  renameSync(config, config + '.old');
  mkdirSync(config);
  const { file } = b.create('manual');
  assert.match(b.status().destination!.warning, /retry/);
  rmSync(config, { recursive: true });
  renameSync(config + '.old', config);
  renameSync(drive, drive + '.offline');
  auto();
  renameSync(drive + '.offline', drive);
  const restarted = new Backups(dir, store);
  assert.ok(restarted.automatic(state()));
  assert.deepEqual(readFileSync(join(drive, file)), readFileSync(join(b.folder, file)));
});

test('A damaged destination configuration cannot redirect copies or prevent local backups', (t) => {
  const { dir, external, store } = fixture(t);
  writeFileSync(join(dir, 'backup-destination.json'), JSON.stringify({ folder: '../relative', pending: [] }));
  const b = new Backups(dir, store);
  assert.match(b.status().destination!.warning, /Choose a folder/);
  b.create('manual');
  assert.equal(b.status().items.length, 1);
  b.setDestination(null);
  assert.equal(b.status().destination, undefined);
  const linked = join(external, 'linked.json');
  writeFileSync(linked, JSON.stringify({ folder: external, pending: [], cleanup: true, managed: [] }));
  const config = join(dir, 'backup-destination.json');
  try {
    symlinkSync(linked, config);
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // Windows can create a directory junction without the file symlink privilege.
    symlinkSync(external, config, 'junction');
    t.diagnostic('Used a directory junction because Windows denied file symlink creation.');
  }
  const withLink = new Backups(dir, store);
  assert.match(withLink.status().destination!.warning, /Choose a folder/);
});

test('a linked local backup folder cannot redirect writes', (t) => {
  const { b, external } = fixture(t);
  symlinkSync(external, b.folder, 'junction');
  assert.throws(() => b.create('manual'), /backup folder is unavailable/);
  assert.deepEqual(readdirSync(external), []);
});

test('Status retains destination when the local Backups folder is unavailable', (t) => {
  const { b, external } = fixture(t);
  const folder = join(external, 'Cloud');
  mkdirSync(folder);
  b.setDestination(folder);
  rmSync(b.folder, { recursive: true, force: true });
  writeFileSync(b.folder, 'blocked');
  const status = b.status();
  assert.match(status.warning, /Backups folder/);
  assert.equal(status.destination?.folder, b.status().destination?.folder);
  assert.ok(status.destination?.folder.endsWith('Cloud'));
});

test('Synced cleanup keeps five recent and seven previous daily snapshots across restarts', (t) => {
  const { b, dir, external, advance, store, clock, project } = fixture(t);
  const folder = join(external, 'OneDrive');
  mkdirSync(folder);
  project('Keep');
  const foreign = b.create('auto');
  copyFileSync(join(b.folder, foreign.file), join(folder, foreign.file));
  b.setDestination(folder);
  const safety = b.create('safety'),
    imported = b.create('import');
  const days = [];
  for (let i = 0; i < 10; i++) {
    advance(24 * hour);
    b.create('auto');
    advance(1);
    days.push(b.create('auto').file);
  }
  const restarted = new Backups(dir, store, clock);
  const recent = [];
  for (let i = 0; i < 8; i++) {
    advance(1);
    recent.push(restarted.create('auto').file);
  }
  const files = readdirSync(folder);
  const expected = [...days.slice(-8, -1), ...recent.slice(-5), foreign.file];
  assert.deepEqual(files.filter((f) => f.includes('-auto-')).sort(), expected.sort());
  assert.ok(
    files.includes(safety.file) && files.includes(imported.file) && files.some((f) => f.includes('-manual-')),
  );
  assert.equal(restarted.status().destination?.warning, '');
  assert.equal(restarted.status().items.filter((i) => i.kind === 'auto').length, 20);
});

test('synced retention breaks timestamp ties by filename and ignores non-automatic records', (t) => {
  const { b, dir, external, store, clock } = fixture(t);
  b.setDestination(external);
  const [manual] = readdirSync(external);
  const config = join(dir, 'backup-destination.json');
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  settings.managed.push({ file: manual, checksum: readBackup(join(external, manual)).checksum });
  writeFileSync(config, JSON.stringify(settings));
  const restarted = new Backups(dir, store, clock);
  const files = Array.from({ length: 6 }, () => restarted.create('auto').file);
  assert.deepEqual(readdirSync(external).sort(), [manual, ...files.sort().slice(-5)].sort());
  assert.equal(restarted.status().destination?.warning, '');
  assert.ok(
    !JSON.parse(readFileSync(config, 'utf8')).managed.some(
      (record: { file: string }) => record.file === manual,
    ),
  );
});

test('Cleanup can be disabled and never deletes replaced backups', (t) => {
  const { b, external, advance, project } = fixture(t);
  const folder = join(external, 'Google Drive');
  mkdirSync(folder);
  b.setDestination(folder);
  const first = join(folder, b.create('auto').file);
  writeFileSync(first, 'not a backup');
  project('Different');
  advance(1);
  const second = join(folder, b.create('auto').file);
  advance(1);
  const replacement = b.create('manual');
  copyFileSync(join(b.folder, replacement.file), second);
  for (let i = 0; i < 6; i++) {
    advance(1);
    b.create('auto');
  }
  assert.equal(readFileSync(first, 'utf8'), 'not a backup');
  assert.equal(readBackup(second).kind, 'manual');
  assert.match(b.status().destination!.warning, /clean up/);
  b.setDestination(folder, false);
  const before = readdirSync(folder).length;
  for (let i = 0; i < 8; i++) {
    advance(1);
    b.create('auto');
  }
  assert.equal(readdirSync(folder).length, before + 8);
  assert.equal(b.status().destination?.cleanup, false);
});

test('Failed cleanup waits for the next backup instead of retrying on idle checks', (t) => {
  const { b, external, advance, auto, project } = fixture(t);
  const folder = join(external, 'Drive');
  mkdirSync(folder);
  project('Example');
  assert.equal(auto(), true);
  b.setDestination(folder);

  // Make the oldest copy fail verification when it leaves the five most recent copies.
  advance(1);
  const file = b.create('auto').file;
  const path = join(folder, file);
  const original = readFileSync(path);
  writeFileSync(path, 'unavailable');
  for (let i = 0; i < 5; i++) {
    advance(1);
    b.create('auto');
  }
  assert.match(b.status().destination!.warning, /clean up/);

  // Even after the file becomes readable, an idle check should leave it alone.
  writeFileSync(path, original);
  advance(30_000);
  assert.equal(auto(), false);
  assert.deepEqual(readFileSync(path), original);
  assert.match(b.status().destination!.warning, /clean up/);

  b.create('manual');
  assert.equal(b.status().destination!.warning, '');
  assert.ok(!readdirSync(folder).includes(file));
});

test('retention preserves damaged and mislabeled files even after they expire', (t) => {
  const { b, project, advance, auto } = fixture(t);
  project('Keep');
  const manual = b.create('manual').file;
  const mislabeled = manual.replace('-manual-', '-auto-');
  copyFileSync(join(b.folder, manual), join(b.folder, mislabeled));
  advance(1);
  assert.ok(auto(), 'a renamed manual file must not suppress the first automatic copy');
  const damaged = 'Clockstitch-' + advance(1) + '-auto-00000000.sqlite';
  writeFileSync(join(b.folder, damaged), 'corrupt');
  for (let i = 0; i < 11; i++) {
    advance(1);
    b.create('auto');
  }
  assert.equal(readFileSync(join(b.folder, damaged), 'utf8'), 'corrupt');
  assert.equal(readBackup(join(b.folder, mislabeled)).kind, 'manual');
  assert.equal(b.status().items.length, 13);
});

test('readBackup rejects WAL-mode files, sidecars, symlinks, expression indexes, generated columns and unsafe CHECKs', (t) => {
  const { b, dir, project } = fixture(t);
  project('Safe');
  const makeCopy = (name: string) => {
    const file = join(dir, name);
    copyFileSync(join(b.folder, b.create('manual').file), file);
    return file;
  };
  // WAL-mode SQLite file and sibling sidecars
  const walFile = makeCopy('wal.sqlite');
  const walDb = new DatabaseSync(walFile);
  walDb.exec('PRAGMA journal_mode=WAL;');
  walDb.close();
  assert.throws(() => readBackup(walFile), /intact/);
  const sidecarFile = makeCopy('sidecar.sqlite');
  writeFileSync(sidecarFile + '-wal', 'fake');
  assert.throws(() => readBackup(sidecarFile), /intact/);
  rmSync(sidecarFile + '-wal');
  assert.equal(readBackup(sidecarFile).data.projects[0].name, 'Safe');
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.startsWith('sidecar.sqlite-')),
    [],
  );
  // Symlink rejected
  const link = join(dir, 'link.sqlite');
  symlinkSync(sidecarFile, link);
  assert.throws(() => readBackup(link), /intact/);
  // Expression index, generated column, custom CHECK, double-space virtual table
  for (const sql of [
    'CREATE INDEX evil ON projects(lower(name))',
    'CREATE  VIRTUAL TABLE fts USING fts5(x)',
    'ALTER TABLE projects ADD COLUMN gen TEXT GENERATED ALWAYS AS (name) VIRTUAL',
    'CREATE TABLE p2(id INTEGER PRIMARY KEY, name TEXT CHECK(length(name)>0), color INT, icon INT, pinned INT, archived INT); INSERT INTO p2 SELECT * FROM projects; DROP TABLE projects; ALTER TABLE p2 RENAME TO projects',
  ]) {
    const f = makeCopy('bad-' + Math.random().toString(16).slice(2) + '.sqlite');
    const db = new DatabaseSync(f, { enableForeignKeyConstraints: false });
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    assert.throws(() => readBackup(f), /intact/, sql);
  }
});

test('restore preserves every legacy color and icon pair and the expanded range', async (t) => {
  const { b, svc, state, act, project } = fixture(t);
  for (let color = 0; color < 7; color++)
    for (let icon = 0; icon < 8; icon++) {
      act({ kind: 'create', name: 'Legacy ' + color + ' ' + icon, color, icon, start: false, pinned: false });
    }
  act({ kind: 'create', name: 'Logistics', color: 11, icon: 23, start: false, pinned: true });
  const before = state().projects;
  const saved = b.create('manual');
  project('Later');
  await restore(svc, b, b.select(saved.file, state()).token, false);
  assert.deepEqual(state().projects, before);
});

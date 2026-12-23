import assert from 'node:assert/strict';
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { BackupClient, type WorkerFailure } from '../src/backup-client';
import { Backups, expiredAutos, readBackup } from '../src/backups';
import { classify, isDamagedDatabase } from '../src/failures';
import type { Action, BackupItem } from '../src/model';
import { databasePath } from '../src/profile';
import { restoreSelected } from '../src/restore';
import { Service } from '../src/service';
import { Tracker } from '../src/store';
import { preview, read, write } from '../src/transaction';

const hour = 3600000;
const page = 4096;

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-damage-'));
  const file = databasePath(dir);
  const open: { close: () => unknown }[] = [];
  const store = () => {
    const tracker = new Tracker(file);
    open.push(tracker);
    return tracker;
  };
  // Windows cannot delete a folder while a file in it is open.
  t.after(async () => {
    for (const item of open) await item.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { dir, file, store, open };
}
// Two years of old entries, far outside the window the app loads.
function fill(store: Tracker) {
  store.commit({ kind: 'create', name: 'Client', color: 0, icon: 0, start: false });
  const base = Date.now() - 800 * 24 * hour;
  store.append({
    projects: [],
    skipped: 0,
    entries: Array.from({ length: 3000 }, (_, i) => ({
      project: 'Client',
      start: base + i * hour,
      end: base + i * hour + 60000,
      note: `Old entry ${i} `.repeat(10).trim(),
    })),
  });
}
function damage(file: string) {
  const bytes = readFileSync(file);
  const at = bytes.indexOf('Old entry 1000 ');
  assert.ok(at > 0);
  bytes.fill(0xff, Math.floor(at / page) * page, (Math.floor(at / page) + 1) * page);
  writeFileSync(file, bytes);
}

test('damage in old history stops backups with a specific warning and is recorded once', (t) => {
  const { dir, file, store } = profile(t);
  const first = store();
  fill(first);
  first.close();
  damage(file);
  const live = store();
  assert.equal(new Service(live, () => {}).snapshot().entries.length, 0, 'The app opens normally');
  const backups = new Backups(dir, live);
  const failures: unknown[] = [];
  backups.onFailure = (error) => failures.push(error);
  for (let i = 0; i < 3; i++) assert.equal(backups.automatic(live.reportData(live.currentSince())), true);
  const status = backups.status();
  assert.equal(status.damaged, true);
  assert.match(status.warning, /data is damaged, so automatic backups have stopped. Restore a backup/);
  assert.equal(failures.length, 1);
  assert.deepEqual(classify(failures[0]), { kind: 'damaged', code: 'SQLITE 11' });
  assert.match(backups.failure(failures[0]).error!, /Restore a backup in Settings/);
  assert.throws(
    () => live.commit({ kind: 'delete', id: 1001 }),
    (error: Error) => {
      assert.match(error.message, /was not saved. Part of your saved data is damaged/);
      return isDamagedDatabase(error);
    },
  );
});

test('a backup restores over a partly damaged live database and keeps the damaged files', async (t) => {
  const { dir, file, store, open } = profile(t);
  const first = store();
  fill(first);
  const saved = new Backups(dir, first).create('manual');
  const expected = first.snapshot();
  first.commit({ kind: 'connect', name: 'Helper' });
  first.close();
  damage(file);
  const damaged = readFileSync(file);

  const updates: number[] = [];
  const service = new Service(store(), (state) => updates.push(state.projects.length));
  const client = new BackupClient(dir, join(import.meta.dirname, 'backup-worker.mjs'));
  const failures: WorkerFailure[] = [];
  client.onFailure = (failure) => failures.push(failure);
  open.unshift({ close: () => client.terminate() }, service);
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  act({ kind: 'create', name: 'After the backup', color: 0, icon: 0, start: false });
  const { status } = await client.run({ kind: 'automatic' });
  assert.equal(status!.damaged, true);
  assert.equal(failures[0].event, 'automatic damaged');
  assert.equal(failures[0].code, 'SQLITE 11');
  const report = await client.run({ kind: 'csv-write', file: join(dir, 'all.csv') });
  assert.match(report.error!, /damaged/);
  assert.equal(existsSync(join(dir, 'all.csv')), false);

  const revision = service.snapshot().revision;
  const { preview } = await client.run({ kind: 'preview', file: saved.file, revision });
  const reply = await restoreSelected(service, client, dir, { token: preview!.token, resume: false });
  assert.equal(reply.restored, true);
  assert.match(reply.notice!, /damaged files are in a Recovery folder/);
  assert.equal(reply.status!.damaged, undefined);
  assert.deepEqual(
    service.snapshot().projects.map((p) => p.name),
    ['Client'],
  );
  assert.equal(service.snapshot().clients, undefined);
  assert.ok(updates.length);
  const folder = readdirSync(dir).filter((name) => name.startsWith('Recovery-'));
  assert.equal(folder.length, 1);
  const kept = readFileSync(join(dir, folder[0], 'clockstitch.sqlite'));
  const at = damaged.indexOf(Buffer.alloc(page, 0xff));
  assert.deepEqual(kept.subarray(at, at + page), damaged.subarray(at, at + page));

  // Both connections work on the new file, and backups resume.
  act({ kind: 'create', name: 'Next', color: 0, icon: 0, start: true });
  const next = await client.run({ kind: 'automatic' });
  assert.equal(next.status!.warning, '');
  const latest = next.status!.items.find((item) => item.kind === 'auto')!;
  const copy = readBackup(join(client.folder, latest.file)).data;
  assert.equal(copy.entries.length, expected.entries.length + 1);
  assert.equal((await client.run({ kind: 'recover' })).error, 'Review the backup again before restoring.');
});

test('a failed recovery reopens the original files and unlocks the app', async (t) => {
  const { store, open } = profile(t);
  const service = new Service(store(), () => {});
  open.push(service);
  service.dispatch(0, { kind: 'create', name: 'Kept', color: 0, icon: 0, start: false });
  await assert.rejects(
    service.recoverWith(async () => {
      assert.throws(() => service.dispatch(1, { kind: 'stopAll' }), /Restore in progress/);
      throw Error('The original database files are unchanged.');
    }, store),
    /unchanged/,
  );
  service.dispatch(service.snapshot().revision, { kind: 'start', id: 1 });
  assert.equal(service.snapshot().projects[0].name, 'Kept');
  await assert.rejects(
    service.recoverWith(
      async () => {
        throw Error('Recovery was interrupted.');
      },
      () => assert.fail('missing'),
    ),
    /interrupted/,
  );
  assert.throws(() => service.dispatch(service.snapshot().revision, { kind: 'stopAll' }), /in progress/);
});

test('a full disk reports the real cause and leaves the store usable', (t) => {
  const { store } = profile(t);
  const live = store();
  live.commit({ kind: 'create', name: 'A', color: 0, icon: 0, start: false });
  const db = (live as unknown as { db: DatabaseSync }).db;
  const pages = Number(db.prepare('PRAGMA page_count').get()!.page_count);
  const limit = (count: number) => db.prepare('PRAGMA max_page_count=' + count).get();
  limit(pages);
  const note = 'x'.repeat(500);
  const failure = (work: () => unknown) => {
    assert.throws(work, (error: Error) => {
      assert.equal(
        error.message,
        'The disk is full, so this change was not saved. Free up some space and try again.',
      );
      return classify(error).kind === 'full';
    });
    assert.equal(db.isTransaction, false);
  };
  let saved = 0;
  failure(() => {
    for (; saved < 1000; saved++)
      live.commit({ kind: 'save', projectId: 1, start: saved * 60000, end: saved * 60000 + 1000, note });
  });
  assert.equal(live.snapshot().entries.length, saved);
  const entries = Array.from({ length: 500 }, (_, i) => ({
    project: 'A',
    start: 1e9 + i,
    end: 1e9 + i,
    note,
  }));
  failure(() => live.append({ projects: [], entries, skipped: 0 }));
  failure(() => live.claimBudgetAlerts(Array.from({ length: 2000 }, (_, i) => 'alert ' + i)));
  const before = live.snapshot();
  const copy = Array.from({ length: 900 }, (_, i) => ({ id: i + 1, projectId: 1, start: i, end: i, note }));
  failure(() => live.replace({ ...before, entries: copy }, 0, false));
  assert.deepEqual(live.snapshot(), before);
  limit(pages * 100);
  live.commit({ kind: 'start', id: 1 });
  assert.equal(live.current().entries.length, 1);
});

test('a rollback problem never hides the first error, and reads roll back too', () => {
  const db = new DatabaseSync(':memory:');
  assert.throws(
    () =>
      write(db, () => {
        db.exec('COMMIT');
        throw Error('first');
      }),
    /^Error: first$/,
  );
  assert.throws(
    () =>
      read(db, () => {
        throw Error('reader');
      }),
    /reader/,
  );
  assert.equal(db.isTransaction, false);
  db.exec('CREATE TABLE a(id)');
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM a').get()!.n;
  const add = () => db.exec('INSERT INTO a VALUES(1)');
  assert.equal(
    preview(db, () => {
      add();
      return count();
    }),
    1,
  );
  assert.equal(count(), 0);
  assert.throws(
    () =>
      preview(db, () => {
        db.exec('ROLLBACK');
        throw Error('preview');
      }),
    /^Error: preview$/,
  );
  write(db, add);
  assert.equal(count(), 1);
  db.close();
});

test('automatic backup warnings name the real cause', (t) => {
  const { dir, store } = profile(t);
  const live = store();
  live.commit({ kind: 'create', name: 'A', color: 0, icon: 0, start: false });
  const cases: [object, RegExp][] = [
    [{ errcode: 13 }, /disk is full/],
    [{ code: 'ENOSPC' }, /disk is full/],
    [{ code: 'EACCES' }, /can’t write to the Backups folder/],
    [{ errcode: 14 }, /folder is unavailable/],
    [{ errcode: 5 }, /another app is using/],
    [{ errcode: 4874 }, /could not be read or written/],
    [{}, /^Automatic backup failed. Clockstitch will retry/],
  ];
  const mock = t.mock.method(live, 'writeSnapshot', () => {});
  for (const [codes, message] of cases) {
    mock.mock.mockImplementation(() => {
      throw Object.assign(Error('raw /Users/someone/path'), codes);
    });
    const backups = new Backups(dir, live);
    backups.automatic(live.snapshot());
    const { warning, damaged } = backups.status();
    assert.match(warning, message);
    assert.match(warning, /will retry/);
    assert.equal(damaged, undefined);
    assert.throws(() => backups.create('manual'));
    if (Object.keys(codes).length)
      assert.doesNotMatch(backups.failure(Object.assign(Error('raw /Users/x'), codes)).error!, /raw|Users/);
  }
});

test('copy warnings name the cause at the destination', (t) => {
  if (process.platform === 'win32') return t.skip('Windows ignores folder modes.');
  const { dir, store } = profile(t);
  const drive = mkdtempSync(join(tmpdir(), 'clockstitch-drive-'));
  t.after(() => rmSync(drive, { recursive: true, force: true }));
  const backups = new Backups(dir, store());
  backups.setDestination(drive);
  chmodSync(drive, 0o500);
  backups.create('manual');
  assert.match(
    backups.status().destination!.warning,
    /can’t write to the backup folder. Check its permissions/,
  );
  chmodSync(drive, 0o700);
  rmSync(drive, { recursive: true });
  backups.create('manual');
  assert.match(backups.status().destination!.warning, /folder is unavailable. Reconnect its drive/);
});

test('the retry replaces what an interrupted copy left behind', (t) => {
  const { dir, store } = profile(t);
  const drive = mkdtempSync(join(tmpdir(), 'clockstitch-drive-'));
  t.after(() => rmSync(drive, { recursive: true, force: true }));
  const live = store();
  const backups = new Backups(dir, live);
  backups.setDestination(drive);
  // A stopped worker never reaches its cleanup, so fail that along with the copy.
  const remove = fs.rmSync;
  const copy = t.mock.method(fs, 'copyFileSync', (_: string, temp: string) => {
    writeFileSync(temp, 'half a backup');
    throw Object.assign(Error('stopped'), { code: 'EIO' });
  });
  const cleanup = t.mock.method(fs, 'rmSync', (path: string, options: object) => {
    if (path.endsWith('.partial') && path.includes(basename(drive)) && existsSync(path))
      throw Error('stopped');
    remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    backups.create('manual');
  } finally {
    copy.mock.restore();
    cleanup.mock.restore();
    syncBuiltinESMExports();
  }
  const partial = () => readdirSync(drive).filter((name) => name.endsWith('.partial'));
  assert.equal(partial().length, 1);
  assert.match(backups.status().destination!.warning, /could not be read or written/);
  assert.equal(backups.automatic(live.snapshot()), true);
  assert.deepEqual(partial(), []);
  assert.equal(readdirSync(drive).length, 2);
  assert.equal(backups.status().destination!.warning, '');
});

test('a busy day keeps hourly backups for two days beside the newest and daily ones', () => {
  const now = new Date(2026, 5, 10, 18, 5).getTime();
  const minutes = (n: number) => now - n * 60000;
  const items: BackupItem[] = Array.from({ length: 5 * 24 * 12 }, (_, i) => ({
    file: 'auto-' + i,
    kind: 'auto',
    size: 1,
    created: minutes(5 * i),
  }));
  const gone = new Set(expiredAutos([...items].reverse(), now));
  const kept = items.filter((item) => !gone.has(item));
  const ages = kept.map((item) => (now - item.created) / hour);
  assert.deepEqual(kept.slice(0, 10), items.slice(0, 10));
  for (let h = 1; h < 47; h++)
    assert.ok(
      ages.some((age) => age >= h - 1 && age <= h + 1),
      'No backup near ' + h + ' hours',
    );
  // Midnight falls inside a clock hour in half-hour time zones, so the last
  // backup of a day can share an hour with another one.
  const day = (item: BackupItem) => new Date(item.created).toDateString();
  const lastOfDay = new Set(items.filter((item, i) => i === 0 || day(item) !== day(items[i - 1])));
  const slots = kept
    .slice(10)
    .filter((item) => !lastOfDay.has(item))
    .map((item) => Math.floor(item.created / hour));
  assert.equal(new Set(slots).size, slots.length, 'One backup per hour after the newest ten');
  assert.ok(ages.filter((age) => age >= 48).length <= 4, 'Older days keep one each');
  assert.ok(ages.at(-1)! > 96);
  // After two idle days the hourly tier is empty, but every day keeps its last backup.
  const later = new Set(expiredAutos(items, now + 72 * hour));
  assert.ok(items.filter((item) => !later.has(item)).length <= 16);
});

test('commits reach the drive on a Mac', (t) => {
  if (process.platform !== 'darwin') return t.skip('Only macOS has these settings.');
  const { store } = profile(t);
  const db = (store() as unknown as { db: DatabaseSync }).db;
  assert.equal(db.prepare('PRAGMA fullfsync').get()!.fullfsync, 1);
  assert.equal(db.prepare('PRAGMA checkpoint_fullfsync').get()!.checkpoint_fullfsync, 1);
});

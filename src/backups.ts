import { projectFields } from './validation';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  realpathSync,
  readFileSync,
  readSync,
  writeFileSync,
  closeSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import * as z from 'zod';
import {
  dayStart,
  type BackupItem,
  type BackupKind,
  type BackupStatus,
  type BackupReply,
  type Data,
  type Entry,
  type RestorePreview,
  type State,
} from './model';
import { advice, classify, plainMessage, type FailureKind } from './failures';
import type { Tracker } from './store';
import { hasProjectOrder, naturalOrder, snapshotRows } from './rows';
import { billingSchema, currencySchema, overrideSchema, type BillingLock } from './billing-model';
import {
  hasBillingTables,
  hasLockTables,
  lockTableColumns,
  lockTables,
  termTables,
  type ChargeRow,
} from './billing-store';

const filePattern = /^Clockstitch-(\d{13})-(auto|manual|safety|import|upgrade)-[a-f0-9]{8}\.sqlite$/;
const baseTables = ['clockstitch_backup', 'preferences', 'projects', 'sessions'];
const maxBackupBytes = 256 * 1024 * 1024;
const sqliteMagic = Buffer.from('SQLite format 3\0');
const tableColumns: Record<string, readonly string[]> = {
  clockstitch_backup: ['version', 'created', 'kind', 'checksum'],
  preferences: ['key', 'value'],
  projects: ['id', 'name', 'color', 'icon', 'pinned', 'archived'],
  orderedProjects: ['id', 'name', 'color', 'icon', 'pinned', 'archived', 'position'],
  sessions: ['id', 'projectId', 'start', 'end', 'note'],
  billing_defaults: ['effective', 'rounding'],
  billing_overrides: ['entryId', 'minutes'],
  billing_policies: ['projectId', 'effective', 'terms'],
  billing_reviews: ['projectId', 'key', 'decision'],
  ...lockTableColumns,
};
const allowedIndexes = new Set([
  'CREATE UNIQUE INDEX one_running ON sessions(projectId) WHERE end IS NULL',
  'CREATE INDEX by_time ON sessions(projectId,start,end)',
  'CREATE INDEX by_end ON sessions(end,start)',
  'CREATE INDEX by_project_end ON sessions(projectId,end)',
]);
const safeChecks = new RegExp(
  String.raw`\bCHECK\s*\(\s*(?:${[
    'end IS NULL OR end>=start',
    'minutes BETWEEN 0 AND 60000000',
    "decision IN ('bill','exclude')",
    'id=1',
    'sunday IN (0,1)',
    'spans IN (0,1)',
    'closes>opens',
    "method IN ('daily','entry','override','continued','nonbillable')",
    "basis IN ('tracked','billable')",
    "status IN ('warn','capped','bill','exclude','reviewed')",
  ]
    .map((check) =>
      check
        .replace(/[()]/g, '\\$&')
        .replace(/ /g, '\\s+')
        .replace(/(>=|=|>|,)/g, '\\s*$1\\s*'),
    )
    .join('|')})\s*\)`,
  'gi',
);
const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
const hour = 3600000;
const isId = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const isInstant = (n: unknown) =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;
const id = z.custom<number>(isId);
const instant = z.custom<number>(isInstant);
const content = z.strictObject({
  projects: z.array(
    z.strictObject({
      ...projectFields,
      id,
      archived: z.boolean(),
      position: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    }),
  ),
  billing: billingSchema.optional(),
  settings: z.strictObject({
    seconds: z.boolean(),
    shortcuts: z.boolean(),
    sundayStart: z.boolean(),
  }),
});
const invalid = 'Choose an intact Clockstitch backup. This file is damaged or has an unsupported format.';
type Rows = ReturnType<typeof snapshotRows>;

function hashRows(
  { data, entries, hasOverrides, charges }: Rows,
  created: number,
  kind: BackupKind,
  visit?: (entry: Entry) => void,
  visitCharge?: (charge: ChargeRow) => void,
) {
  // Plain profiles keep working with older builds. Never drop billing
  // history or an explicit override, including a zero-minute override.
  // Format 3 adds a custom project order to format 2. Format 4 adds the billing
  // time zone, dated week starts and billed work, with either project order.
  const { billing } = data;
  const ordered = data.projects.some((p) => p.position !== undefined);
  const version =
    billing?.zone || billing?.weeks || billing?.locks ? 4 : ordered ? 3 : billing || hasOverrides ? 2 : 1;
  // Preserve the format-1 and format-2 JSON byte stream, including the order and brackets
  // of its entries array, without allocating one string for the whole history.
  const hash = createHash('sha256');
  hash.update(JSON.stringify([version, created, kind, data.projects]).slice(0, -1));
  hash.update(',[');
  function update<T>(rows: Iterable<T>, visit?: (row: T) => void) {
    const batch: T[] = [];
    let first = true;
    function flush() {
      if (!first) hash.update(',');
      hash.update(JSON.stringify(batch).slice(1, -1));
      first = false;
      batch.length = 0;
    }
    for (const row of rows) {
      visit?.(row);
      batch.push(row);
      if (batch.length === 1024) flush();
    }
    if (batch.length) flush();
  }
  update(entries, visit);
  const { seconds, shortcuts, sundayStart } = data.settings;
  hash.update('],');
  const rest = JSON.stringify([seconds, shortcuts, sundayStart, ...(billing ? [billing] : [])]).slice(1);
  if (charges) {
    hash.update(rest.slice(0, -1) + ',[');
    update(charges, visitCharge);
    hash.update(']]');
  } else hash.update(rest);
  return { version, checksum: hash.digest('hex') };
}

function validator(data: Omit<Data, 'entries'>) {
  if (!content.safeParse(data).success) throw Error(invalid);
  const projects = new Map(
    data.projects.map(({ id, archived }) => [id, { archived, start: Infinity, limit: Infinity }]),
  );
  // A file can replace tables and remove primary and foreign key constraints.
  // Check uniqueness and references independently before offering a restore.
  if (projects.size !== data.projects.length) throw Error(invalid);
  const positions = data.projects.filter((p) => p.position !== undefined).length;
  if (positions && positions !== data.projects.length) throw Error(invalid);
  if (data.billing) {
    const { defaults, policies, reviews, weeks = [], locks = [] } = data.billing;
    if (
      new Set(defaults.map((d) => d.effective)).size !== defaults.length ||
      new Set(policies.map((p) => p.projectId + ':' + p.effective)).size !== policies.length ||
      new Set(reviews.map((r) => r.projectId + ':' + r.key)).size !== reviews.length ||
      policies.some((p) => !projects.has(p.projectId)) ||
      reviews.some((r) => !projects.has(r.projectId)) ||
      weeks.some((w, i) => i > 0 && w.effective <= weeks[i - 1].effective) ||
      // Billed work and dated weeks only exist in a recorded time zone.
      ((weeks.length || locks.length) && !data.billing.zone) ||
      new Set(locks.map((lock) => lock.id)).size !== locks.length ||
      locks.some((lock) => !projects.has(lock.projectId)) ||
      overlapping(locks)
    )
      throw Error(invalid);
  }
  // Validate in place so a full scan never allocates a parsed copy of each row.
  return (e: Entry) => {
    if (
      !isId(e.id) ||
      !isId(e.projectId) ||
      !isInstant(e.start) ||
      (e.end !== null && !isInstant(e.end)) ||
      typeof e.note !== 'string' ||
      e.note.length > 500 ||
      (e.billableMinutes !== undefined && !overrideSchema.safeParse(e.billableMinutes).success)
    )
      throw Error(invalid);
    const p = projects.get(e.projectId);
    if (
      !p ||
      e.start > p.start ||
      (e.end === null && (p.archived || e.billableMinutes !== undefined)) ||
      (e.end !== null && e.start > e.end)
    )
      throw Error(invalid);
    // Newest first. At a shared start, instant stops can occur on either
    // side of one timed session in ID order. Only that session fills the gap.
    if (e.start < p.start) {
      p.limit = p.start;
      p.start = e.start;
    }
    if ((e.end ?? Infinity) > p.limit) throw Error(invalid);
    if (e.end !== e.start) p.limit = e.start;
  };
}

function overlapping(locks: BillingLock[]) {
  const sorted = locks.toSorted((a, b) => a.projectId - b.projectId || a.from - b.from);
  return sorted.some((lock, i) => {
    const last = sorted[i - 1];
    return last?.projectId === lock.projectId && last.until > lock.from;
  });
}
const amount = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const text = (value: unknown, options: readonly string[]) =>
  typeof value === 'string' && options.includes(value);

// Every charge must belong to its lock, in order, and hold values that the app
// could have calculated. A saved amount is never recalculated later.
function chargeValidator(locks: BillingLock[]) {
  const byId = new Map(locks.map((lock) => [lock.id, lock]));
  let current = 0,
    count = 0,
    seen = 0;
  return {
    visit(c: ChargeRow) {
      const lock = byId.get(c.lockId);
      if (c.lockId !== current) {
        seen++;
        count = 0;
      }
      const priced = text(c.method, ['daily', 'entry', 'override']);
      const daily = c.method === 'daily';
      if (
        !lock ||
        c.lockId < current ||
        c.n !== ++count ||
        !(priced || text(c.method, ['continued', 'nonbillable'])) ||
        typeof c.date !== 'string' ||
        !z.iso.date().safeParse(c.date).success ||
        c.date < lock.start ||
        c.date > lock.end ||
        !isInstant(c.start) ||
        !isInstant(c.end) ||
        c.start < lock.from ||
        c.end > lock.until ||
        !(daily ? c.entryId === null && isId(c.groupSize) : isId(c.entryId) && c.groupSize === null) ||
        !isId(c.tracked) ||
        c.tracked > c.end - c.start ||
        !amount(c.billable) ||
        !amount(c.eligible) ||
        !amount(c.over) ||
        c.eligible > c.billable ||
        (!priced && (c.billable > 0 || c.rate !== null)) ||
        !currencySchema.safeParse(c.currency).success ||
        !amount(c.digits) ||
        c.digits > 6 ||
        (c.rate !== null && !(typeof c.rate === 'number' && c.rate >= 0 && c.rate <= 1_000_000)) ||
        (c.amount === null) !== (c.rate === null) ||
        (c.amount !== null && !amount(c.amount)) ||
        (c.basis !== null && !text(c.basis, ['tracked', 'billable'])) ||
        (c.status !== null && !text(c.status, ['warn', 'capped', 'bill', 'exclude', 'reviewed'])) ||
        (c.status !== null) !== c.over > 0 ||
        (c.over > 0 && c.basis === null) ||
        (c.spans !== 0 && !(c.spans === 1 && priced && !daily))
      )
        throw Error(invalid);
      current = c.lockId;
    },
    complete: () => seen === locks.length,
  };
}

// Validate the exact rows being hashed. A preview only counts sessions and
// running projects. Only a full read needs to keep the session list.
function scanBackup(db: DatabaseSync, created: number, kind: BackupKind, visit?: (entry: Entry) => void) {
  const rows = snapshotRows(db);
  const { data, hasOverrides } = rows;
  const validate = validator(data);
  // A replaced table may have no primary key. The left join emits at least
  // one row per session. Repeated IDs or duplicate overrides therefore make
  // the stream longer than the number of distinct stored IDs.
  const distinctIds = Number(db.prepare('SELECT COUNT(DISTINCT id) AS n FROM sessions NOT INDEXED').get()!.n);
  let sessions = 0;
  let override = false;
  const charges = chargeValidator(data.billing?.locks ?? []);
  const { version, checksum } = hashRows(
    rows,
    created,
    kind,
    (entry) => {
      if (++sessions > distinctIds) throw Error(invalid);
      validate(entry);
      if (entry.billableMinutes !== undefined) override = true;
      visit?.(entry);
    },
    charges.visit,
  );
  if (sessions !== distinctIds || hasOverrides !== override || !charges.complete()) throw Error(invalid);
  return { data, version, checksum, sessions };
}

function checkBackupFile(file: string, stage?: number) {
  if (!lstatSync(file).isFile()) throw Error(invalid);
  for (const suffix of ['-wal', '-shm', '-journal'])
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw Error(invalid);
  const fd = openSync(file, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 100 || stat.size > maxBackupBytes) throw Error(invalid);
    const header = Buffer.alloc(100);
    if (readSync(fd, header, 0, 100, 0) < 100 || !header.subarray(0, 16).equals(sqliteMagic))
      throw Error(invalid);
    if (header[18] === 2 || header[19] === 2) throw Error(invalid);
    if (stage !== undefined) {
      // Read only the bounded file we opened, even if its path is replaced.
      const chunk = Buffer.allocUnsafe(Math.min(stat.size, 1024 * 1024));
      for (let offset = 0; offset < stat.size;) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
        if (!n) throw Error(invalid);
        writeFileSync(stage, chunk.subarray(0, n));
        offset += n;
      }
    }
  } finally {
    closeSync(fd);
  }
}

function readBackupHeader(file: string) {
  let db: DatabaseSync | undefined;
  try {
    checkBackupFile(file);
    db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', {
      readOnly: true,
      allowExtension: false,
    });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version) || 1;
    if (version !== 1 && version !== 2 && version !== 3 && version !== 4) throw Error(invalid);
    const expected = [
      ...(version === 1 ? [] : version === 4 ? [...termTables, ...lockTables].sort() : termTables),
      ...baseTables,
    ];
    const orderedProjects = version === 3 || (version === 4 && hasProjectOrder(db));
    const listed = db
      .prepare(
        "SELECT name, type FROM pragma_table_list WHERE schema='main' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    const schemas = db
      .prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
      .all();
    if (
      listed.length !== expected.length ||
      listed.some((table, i) => table.name !== expected[i] || table.type !== 'table') ||
      schemas.some((row) => {
        const sql = String(row.sql ?? '')
          .replace(/\s+/g, ' ')
          .trim();
        if (row.type === 'table') return /\bCHECK\b/i.test(sql.replace(safeChecks, ''));
        if (row.type === 'index') return row.sql !== null && !allowedIndexes.has(sql);
        return true;
      }) ||
      expected.some((table) => {
        const cols = db!.prepare('PRAGMA table_xinfo(' + table + ')').all();
        const want = tableColumns[table === 'projects' && orderedProjects ? 'orderedProjects' : table];
        return cols.length !== want.length || cols.some((c, i) => c.name !== want[i] || c.hidden !== 0);
      }) ||
      db.prepare("SELECT 1 FROM preferences WHERE key IN ('connector','control') AND value<>0").get() ||
      db.prepare('SELECT 1 FROM preferences GROUP BY key HAVING COUNT(*)>1').get() ||
      (version >= 2 &&
        (db.prepare('SELECT 1 FROM billing_overrides GROUP BY entryId HAVING COUNT(*)>1').get() ||
          db
            .prepare(
              `SELECT 1 FROM billing_overrides b LEFT JOIN sessions s ON s.id=b.entryId
               WHERE s.id IS NULL OR b.minutes IS NULL LIMIT 1`,
            )
            .get() ||
          db.prepare('SELECT 1 FROM billing_defaults WHERE length(rounding)>2048 LIMIT 1').get() ||
          db.prepare('SELECT 1 FROM billing_policies WHERE length(terms)>4096 LIMIT 1').get())) ||
      // Read back exactly one valid time zone row, and no charge without a lock.
      (version === 4 &&
        (db.prepare('SELECT 1 FROM billing_zone WHERE id IS NOT 1 OR zone IS NULL').get() ||
          db.prepare('SELECT 1 FROM billing_weeks WHERE sunday IS NOT 0 AND sunday IS NOT 1').get() ||
          db
            .prepare(
              `SELECT 1 FROM billing_charges c LEFT JOIN billing_locks l ON l.id=c.lockId
               WHERE l.id IS NULL LIMIT 1`,
            )
            .get())) ||
      db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw Error(invalid);
    const rows = db.prepare('SELECT version,created,kind,checksum FROM clockstitch_backup').all();
    if (rows.length !== 1 || rows[0].version !== version) throw Error(invalid);
    const created = instant.parse(rows[0].created);
    const kind = z.enum(['auto', 'manual', 'safety', 'import', 'upgrade']).parse(rows[0].kind);
    const checksum = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(rows[0].checksum);
    return { db, created, kind, checksum, version };
  } catch {
    db?.close();
    throw Error(invalid);
  }
}

function openVerified(file: string, visit?: (entry: Entry) => void) {
  const { db, created, kind, checksum, version } = readBackupHeader(file);
  try {
    const running = new Set<number>();
    const copy = scanBackup(db, created, kind, (entry) => {
      if (entry.end === null) running.add(entry.projectId);
      visit?.(entry);
    });
    if (version !== copy.version || checksum !== copy.checksum) throw Error(invalid);
    return { db, source: { created, kind, data: copy.data, checksum, sessions: copy.sessions, running } };
  } catch {
    db.close();
    throw Error(invalid);
  }
}

function verifyBackup(file: string, visit?: (entry: Entry) => void) {
  const { db, source } = openVerified(file, visit);
  db.close();
  return source;
}

export function readBackup(file: string) {
  const entries: Entry[] = [];
  const { created, kind, checksum, data } = verifyBackup(file, (e) => entries.push(e));
  // Keep the streamed rows in their original shape until hashing is complete.
  for (const entry of entries) Object.setPrototypeOf(entry, null);
  return { created, kind, checksum, data: { ...data, entries } };
}

export type Snapshot = ReturnType<typeof verifyBackup>;

// A sync client or antivirus scan can briefly hold a private copy open.
// Let the next worker retry cleanup without masking the result of a restore.
function removePartial(file: string) {
  try {
    rmSync(file, { force: true });
  } catch {
    // Leave the generated name intact for clearInterrupted().
  }
}

// SQLite immutable readers take no locks. Verify and restore from one
// private copy so a sync client cannot change rows between the two scans.
export function restoreBackup(
  dir: string,
  file: string,
  store: Tracker,
  confirm: (source: Snapshot) => 'stop' | 'resume' | 'cancel',
) {
  const staged = join(dir, '.Clockstitch-restore-' + randomUUID() + '.partial');
  const fd = openSync(staged, 'wx', 0o600);
  try {
    try {
      checkBackupFile(file, fd);
    } finally {
      closeSync(fd);
    }
    const { db, source } = openVerified(staged);
    try {
      const choice = confirm(source);
      if (choice === 'cancel') return false;
      // Validate newest first. Insert in primary key order to avoid a
      // second sort and random writes to the destination.
      const { entries, charges } = snapshotRows(db, 'id');
      store.replace({ ...source.data, entries, charges }, source.created, choice === 'resume');
      return true;
    } finally {
      db.close();
    }
  } finally {
    removePartial(staged);
  }
}

// Keep the newest 10, the last of each hour for 48 hours and the last of each
// day for 30 active days. A busy day alone must not use up every older copy.
export function expiredAutos(items: BackupItem[], now?: number) {
  const autos = items.filter((i) => i.kind === 'auto').sort((a, b) => b.created - a.created);
  const latest = now ?? autos.at(0)?.created ?? 0;
  const hours = new Set<number>();
  const days = new Set<number>();
  return autos.filter((item, i) => {
    const slot = Math.floor(item.created / hour);
    const hourly = !hours.has(slot) && latest - item.created < 48 * hour;
    hours.add(slot);
    const day = dayStart(item.created);
    const daily = !days.has(day) && days.size < 30;
    days.add(day);
    return i >= 10 && !hourly && !daily;
  });
}

const automaticFailure: Record<FailureKind, string> = {
  damaged:
    'Part of your saved data is damaged, so automatic backups have stopped. Restore a backup to fix this.',
  full: 'Automatic backup failed because the disk is full. Free up some space. Clockstitch will retry.',
  denied:
    'Automatic backup failed because Clockstitch can’t write to the Backups folder. Check its permissions. Clockstitch will retry.',
  unavailable:
    'Automatic backup failed because the Backups folder is unavailable. Check that it still exists. Clockstitch will retry.',
  busy: 'Automatic backup failed because another app is using the files. Clockstitch will retry.',
  disk: 'Automatic backup failed because the disk could not be read or written. Check the drive. Clockstitch will retry.',
  other:
    'Automatic backup failed. Clockstitch will retry. If this continues, choose Copy diagnostics in Settings and report the problem.',
};
const copyFailure: Record<FailureKind, string> = {
  damaged: '',
  full: 'The backup folder is full. Free up some space there. Clockstitch will retry.',
  denied: 'Clockstitch can’t write to the backup folder. Check its permissions. Clockstitch will retry.',
  unavailable:
    'The backup folder is unavailable. Reconnect its drive or check that it still exists. Clockstitch will retry.',
  busy: 'Another app is using the backup folder. Clockstitch will retry.',
  disk: 'The backup folder could not be read or written. Check its drive. Clockstitch will retry.',
  other: '',
};

const copyRecord = z.strictObject({
  file: z.string().regex(filePattern),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CopyRecord = z.infer<typeof copyRecord>;
const copySettings = z.strictObject({
  folder: z.string().refine(isAbsolute),
  copiedAt: instant.optional(),
  pending: z.array(copyRecord),
  cleanup: z.boolean(),
  managed: z.array(copyRecord),
});

function canonicalPath(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return realpathSync(path);
  }
}

// Where Backups sends finished files. The database worker only reports them, so
// an unresponsive folder can never hold up reports, imports or restores.
export type Copies = {
  readonly status: BackupStatus['destination'];
  select: (path: string | null, cleanup: boolean) => void;
  flush: (newCopy?: CopyRecord) => boolean;
};

// Device-only preferences and retry queue. Never include these in a restored database.
export class BackupCopies implements Copies {
  private settings?: z.infer<typeof copySettings>;
  private warning = '';
  private queueDirty = false;
  private readonly config: string;
  constructor(
    private local: string,
    private clock: () => number,
  ) {
    this.config = join(local, '..', 'backup-destination.json');
    try {
      const stat = lstatSync(this.config, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isFile()) throw Error('Invalid destination configuration.');
        this.settings = copySettings.parse(JSON.parse(readFileSync(this.config, 'utf8')));
      }
    } catch {
      this.warning = 'Cannot read the backup destination. Choose a folder again.';
    }
  }
  get status() {
    if (!this.settings && !this.warning) return undefined;
    return {
      folder: this.settings?.folder ?? '',
      cleanup: this.settings?.cleanup ?? false,
      copiedAt: this.settings?.copiedAt,
      warning: this.warning,
    };
  }
  private save(next: typeof this.settings) {
    const temp = this.config + '.' + randomUUID() + '.partial';
    try {
      if (next) {
        writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
        renameSync(temp, this.config);
      } else rmSync(this.config, { force: true });
      this.settings = next;
      this.queueDirty = false;
    } finally {
      rmSync(temp, { force: true });
    }
  }
  private resolveFolder(path: string) {
    if (!path) throw Error('Choose an existing folder.');
    const folder = canonicalPath(path);
    const stat = lstatSync(folder);
    if (!stat.isDirectory()) throw Error('Choose an existing folder.');
    const dataDir = canonicalPath(dirname(this.local));
    const rel = relative(dataDir, folder);
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)))
      throw Error('Choose a folder outside the local Backups folder and data directory.');
    return { folder, dev: stat.dev, ino: stat.ino };
  }
  private verifyFolder(expected: { folder: string; dev: number; ino: number }) {
    const current = this.resolveFolder(expected.folder);
    if (current.folder !== expected.folder || current.dev !== expected.dev || current.ino !== expected.ino)
      throw Error('Destination changed.');
  }
  select(path: string | null, cleanup: boolean) {
    const folder = path === null ? null : this.resolveFolder(path).folder;
    const existing = folder && folder === this.settings?.folder ? this.settings : undefined;
    this.save(folder ? { pending: [], managed: [], ...existing, folder, cleanup } : undefined);
    this.warning = '';
  }
  private publish(destination: { folder: string; dev: number; ino: number }, file: string, checksum: string) {
    const { folder } = destination;
    this.verifyFolder(destination);
    const source = join(this.local, file);
    const target = join(folder, file);
    if (lstatSync(target, { throwIfNoEntry: false })) {
      if (verifyBackup(target).checksum !== checksum) throw Error('Backup name conflict.');
      return;
    }
    // An unresponsive folder can interrupt a copy without any cleanup. A fixed
    // name lets the retry replace its own leftover. The backup name is random,
    // so other devices sharing the folder never use the same one.
    const temp = join(
      folder,
      '.Clockstitch-' + createHash('sha256').update(file).digest('hex').slice(0, 32) + '.partial',
    );
    // A retry may happen after the source was edited or replaced. Validate it
    // before any bytes enter the selected sync folder.
    if (verifyBackup(source).checksum !== checksum) throw Error(invalid);
    try {
      this.verifyFolder(destination);
      rmSync(temp, { force: true });
      copyFileSync(source, temp, constants.COPYFILE_EXCL);
      if (verifyBackup(temp).checksum !== checksum) throw Error(invalid);
      const fd = openSync(temp, process.platform === 'win32' ? 'r+' : constants.O_RDWR | noFollow);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.verifyFolder(destination);
      renameSync(temp, target);
    } finally {
      try {
        rmSync(temp, { force: true });
      } catch {
        /* Sync clients or antivirus on Windows may briefly hold the partial file. */
      }
    }
  }
  // Only manage automatic files published by this installation. Never discover
  // deletion candidates by scanning a shared folder or guessing from a name.
  private prune(destination: { folder: string; dev: number; ino: number }, managed: CopyRecord[]) {
    const { folder } = destination;
    const days = new Set<number>();
    let failed = false;
    // Missing files must not push the remaining recovery points out of retention.
    const available = managed
      .map((record) => {
        const match = filePattern.exec(record.file);
        return match && match[2] === 'auto' ? { record, created: Number(match[1]) } : undefined;
      })
      .filter(
        (item): item is { record: CopyRecord; created: number } =>
          !!item && !!lstatSync(join(folder, item.record.file), { throwIfNoEntry: false })?.isFile(),
      )
      .sort((a, b) => b.created - a.created || b.record.file.localeCompare(a.record.file));
    const kept = available
      .filter(({ record, created }, index) => {
        const day = dayStart(created);
        const daily = !days.has(day) && days.size < 8;
        days.add(day);
        if (index < 5 || daily) return true;
        try {
          this.verifyFolder(destination);
          const path = join(folder, record.file);
          const backup = verifyBackup(path);
          if (backup.kind !== 'auto' || backup.checksum !== record.checksum || backup.created !== created) {
            failed = true;
            return false;
          }
          this.verifyFolder(destination);
          rmSync(path);
          return false;
        } catch {
          failed = true;
          return true;
        }
      })
      .map(({ record }) => record);
    return { kept, failed };
  }
  // Remember new files without touching the destination.
  queue(copies: CopyRecord[]) {
    if (!this.settings || !copies.length) return;
    this.settings.pending.push(...copies);
    this.queueDirty = true;
    try {
      this.save(this.settings);
    } catch {
      /* The next flush reports the problem and saves the queue first. */
    }
  }
  // Copy failures must not turn a successful local backup, restore or import into a failure.
  flush(newCopy?: CopyRecord) {
    const settings = this.settings;
    // A cleanup warning alone is retried with the next backup, not on every idle check.
    if (!settings || (!newCopy && !settings.pending.length)) return false;
    const previousJson = JSON.stringify(settings);
    const previousWarning = this.warning;
    // Keep the job in memory if the configuration file is temporarily locked.
    // Persist it before touching the destination, even on an idle retry.
    if (newCopy) {
      settings.pending.push(newCopy);
      this.queueDirty = true;
    }
    let next = settings;
    // A failure to save the queue is a local problem, not the folder's.
    let saving = true;
    try {
      if (this.queueDirty) this.save(settings);
      saving = false;
      const pending = next.pending.filter(({ file }) =>
        lstatSync(join(this.local, file), { throwIfNoEntry: false })?.isFile(),
      );
      const { folder } = next;
      const destination = this.resolveFolder(folder);
      if (destination.folder !== folder) throw Error('Destination changed.');
      const remaining: CopyRecord[] = [];
      const managed = new Map(next.managed.map((record) => [record.file, record]));
      let copiedAt = next.copiedAt;
      let cause: FailureKind = 'other';
      for (const item of pending) {
        try {
          this.publish(destination, item.file, item.checksum);
          if (next.cleanup && item.file.includes('-auto-')) managed.set(item.file, item);
          copiedAt = this.clock();
        } catch (error) {
          cause = classify(error).kind;
          remaining.push(item);
        }
      }
      this.verifyFolder(destination);
      const { kept, failed } = next.cleanup
        ? this.prune(destination, [...managed.values()])
        : { kept: next.managed, failed: false };
      next = { ...next, copiedAt, pending: remaining, managed: kept };
      saving = true;
      if (JSON.stringify(next) !== JSON.stringify(this.settings)) this.save(next);
      this.warning = remaining.length
        ? copyFailure[cause] ||
          'Some backups could not be copied. Check space and permissions. Clockstitch will retry.'
        : failed
          ? 'Could not clean up older automatic copies. Check the backup destination.'
          : '';
    } catch (error) {
      this.warning =
        (!saving && copyFailure[classify(error).kind]) ||
        'Cannot save backup copies. Check the folder and its permissions. Clockstitch will retry.';
    }
    return JSON.stringify(this.settings) !== previousJson || this.warning !== previousWarning;
  }
}

function ensureFolder(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory())
    throw Object.assign(Error('The backup folder is unavailable.'), { code: 'ENOTDIR' });
}

// Connection credentials, history and desktop alert receipts are local to this device.
export function saveLocalBackup(
  folder: string,
  kind: BackupKind,
  created: number,
  writeSnapshot: (file: string) => void,
) {
  ensureFolder(folder);
  const suffix = randomUUID().slice(0, 8);
  const file = `Clockstitch-${created}-${kind}-${suffix}.sqlite`;
  const temporary = join(folder, '.' + file + '.partial');
  let checksum: string;
  try {
    writeSnapshot(temporary);
    const copy = new DatabaseSync(temporary);
    try {
      copy.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
          BEGIN;
          DROP TABLE IF EXISTS clients;
          DROP TABLE IF EXISTS activity;
          DROP TABLE IF EXISTS time_requests;
          DROP TABLE IF EXISTS budget_alerts;
          DELETE FROM preferences WHERE key IN ('connector','control');
          CREATE TABLE clockstitch_backup(version INTEGER, created INTEGER, kind TEXT, checksum TEXT);
        `);
      // Keep the older format when the order is what older builds would show anyway.
      if (hasProjectOrder(copy) && naturalOrder(copy)) copy.exec('ALTER TABLE projects DROP COLUMN position');
      // The UI may commit another change during VACUUM. Hash and validate
      // the exact standalone snapshot we are about to publish.
      const snapshot = scanBackup(copy, created, kind);
      const { version } = snapshot;
      const unused = [
        ...(version < 4 && hasLockTables(copy) ? lockTables : []),
        ...(version === 1 && hasBillingTables(copy) ? termTables : []),
      ];
      for (const table of unused) copy.exec('DROP TABLE ' + table);
      copy.exec('PRAGMA user_version=' + version);
      checksum = snapshot.checksum;
      copy.prepare('INSERT INTO clockstitch_backup VALUES(?,?,?,?)').run(version, created, kind, checksum);
      copy.exec('COMMIT');
    } finally {
      copy.close();
    }
    const verified = verifyBackup(temporary);
    if (verified.checksum !== checksum) throw Error('Backup verification failed.');
    const fd = openSync(temporary, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(folder, file));
  } finally {
    rmSync(temporary, { force: true });
  }
  return { file, created, checksum };
}

export class Backups {
  private copies: Copies;
  readonly folder: string;
  private warning = '';
  private damaged = false;
  private reported = '';
  private last?: {
    created: number;
    checksum: string;
    file: string;
    modified: number;
    data?: Data;
  };
  private selection?: { preview: RestorePreview; file: string; checksum: string };
  // A reviewed backup that could not replace the damaged database in place.
  damagedRestore?: { file: string; checksum: string; resume: boolean };
  // Called once for each new kind of failure, not on every retry.
  onFailure?: (error: unknown) => void;
  constructor(
    dir: string,
    private store: Tracker,
    private clock: () => number = Date.now,
    copies?: Copies,
  ) {
    this.folder = join(dir, 'Backups');
    this.copies = copies ?? new BackupCopies(this.folder, clock);
  }
  setDestination(path: string | null, cleanup = true) {
    if (path) this.ensure();
    this.copies.select(path, cleanup);
    if (path) this.create('manual');
  }
  ensure() {
    ensureFolder(this.folder);
  }
  clearInterrupted() {
    // Only the newly started, single-instance worker runs this. A killed
    // restore can leave its private staging file beside the live database.
    function removePartials(dir: string, pattern: RegExp) {
      for (const file of readdirSync(dir)) {
        if (!pattern.test(file)) continue;
        const path = join(dir, file);
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) removePartial(path);
      }
    }
    removePartials(
      dirname(this.folder),
      /^\.Clockstitch-restore-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.partial$/,
    );
    this.ensure();
    removePartials(
      this.folder,
      /^\.Clockstitch-\d{13}-(auto|manual|safety|import|upgrade)-[a-f0-9]{8}\.sqlite\.partial(?:-journal|-wal|-shm)?$/,
    );
  }
  private list() {
    this.ensure();
    const items: BackupItem[] = [];
    for (const file of readdirSync(this.folder)) {
      const match = filePattern.exec(file);
      if (!match) continue;
      const stat = lstatSync(join(this.folder, file), { throwIfNoEntry: false });
      if (stat?.isFile())
        items.push({ file, created: Number(match[1]), kind: match[2] as BackupKind, size: stat.size });
    }
    return items.sort((a, b) => b.created - a.created);
  }
  failure(error: unknown): BackupReply {
    this.noteDamage(error);
    return { error: error instanceof Error ? plainMessage(error) : 'Backup failed.', status: this.status() };
  }
  // Damage can sit in old history that only a report or a full copy reads.
  noteDamage(error: unknown) {
    if (classify(error).kind !== 'damaged') return;
    this.damaged = true;
    this.warning = automaticFailure.damaged;
  }
  status(): BackupStatus {
    const damaged = this.damaged ? { damaged: true } : {};
    try {
      return { items: this.list(), warning: this.warning, destination: this.copies.status, ...damaged };
    } catch {
      return {
        items: [],
        warning: 'Cannot open the local Backups folder. Check its permissions and available space.',
        destination: this.copies.status,
        ...damaged,
      };
    }
  }
  private prune() {
    for (const item of expiredAutos(this.list(), this.clock())) {
      const path = join(this.folder, item.file);
      // Only clean up verified, app-generated automatic files. Leave user files and damaged copies alone.
      let header;
      try {
        header = readBackupHeader(path);
        header.db.close();
      } catch {
        continue;
      }
      if (header.kind === 'auto' && header.created === item.created) rmSync(path);
    }
  }
  remove(file: string) {
    const match = filePattern.exec(file);
    if (!match || match[2] === 'auto') throw Error('Only manual or pre-action backups can be removed here.');
    const path = join(this.folder, file);
    const header = readBackupHeader(path);
    header.db.close();
    if (header.kind !== match[2] || header.created !== Number(match[1])) throw Error(invalid);
    rmSync(path);
  }
  private finishAutomatic() {
    this.warning = '';
    this.damaged = false;
    this.reported = '';
    try {
      this.prune();
    } catch {
      this.warning = 'Backup saved. Some older automatic backups could not be removed.';
    }
  }
  create(kind: BackupKind) {
    const saved = saveLocalBackup(this.folder, kind, this.clock(), (file) => this.store.writeSnapshot(file));
    if (kind === 'auto') this.finishAutomatic();
    this.copies.flush({ file: saved.file, checksum: saved.checksum });
    return saved;
  }
  // Called at launch, on a 30-second timer and before shutdown. Unchanged idle stores cost no writes.
  automatic(data: Data): boolean {
    const retried = this.copies.flush();
    return this.checkLocal(data) || retried;
  }
  private automaticChecksum(data: Data, created: number) {
    const sum = (rows: Rows) => hashRows(rows, created, 'auto').checksum;
    if (data.since !== undefined || data.billing?.locks) return this.store.readSnapshot(sum);
    const hasOverrides = data.entries.some((e) => e.billableMinutes !== undefined);
    return sum({ data, entries: data.entries, hasOverrides });
  }
  private checkLocal(data: Data): boolean {
    const active = data.entries.some((e) => e.end === null);
    const now = this.clock();
    if (
      !data.projects.length &&
      !data.billing &&
      data.settings.seconds &&
      data.settings.shortcuts &&
      !data.settings.sundayStart
    )
      return false;
    try {
      if (this.last) {
        const stat = lstatSync(join(this.folder, this.last.file), { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.mtimeMs !== this.last.modified) this.last = undefined;
      }
      if (this.last?.data === data && (!active || now - this.last.created < hour) && !this.warning)
        return false;
      if (!this.last) {
        const latest = this.list().find((i) => i.kind === 'auto');
        if (latest) {
          try {
            const backup = verifyBackup(join(this.folder, latest.file));
            if (backup.kind === 'auto' && backup.created === latest.created)
              this.last = {
                created: backup.created,
                checksum: backup.checksum,
                file: latest.file,
                modified: lstatSync(join(this.folder, latest.file)).mtimeMs,
              };
          } catch {
            /* Start a new chain if the last file is damaged. */
          }
        }
      }
      if (
        this.last &&
        (!active || now - this.last.created < hour) &&
        this.last.checksum === this.automaticChecksum(data, this.last.created)
      ) {
        this.last.data = data;
        if (this.warning) {
          this.finishAutomatic();
          return true;
        }
        return false;
      }
      const saved = this.create('auto');
      this.last = {
        ...saved,
        modified: lstatSync(join(this.folder, saved.file)).mtimeMs,
        data,
      };
      return true;
    } catch (error) {
      const { kind, code } = classify(error);
      this.warning = automaticFailure[kind];
      this.damaged = kind === 'damaged';
      const failure = kind + ' ' + code;
      if (failure !== this.reported) {
        this.reported = failure;
        this.onFailure?.(error);
      }
      return true;
    }
  }
  select(file: string, state: Pick<State, 'revision'>) {
    if (!filePattern.test(file)) throw Error(invalid);
    return this.preview(join(this.folder, file), state);
  }
  preview(file: string, state: Pick<State, 'revision'>): RestorePreview {
    this.selection = undefined;
    const { created, data, checksum, sessions, running } = verifyBackup(file);
    const preview = {
      token: randomUUID(),
      created,
      revision: state.revision,
      projects: data.projects.length,
      sessions,
      running: data.projects.filter((p) => running.has(p.id)).map((p) => p.name),
    };
    this.selection = { preview, file, checksum };
    return preview;
  }
  // Calls ready once the file is checked and only this computer's database is left to change.
  restore(token: string, resume: boolean, state: Pick<State, 'revision' | 'pending'>, ready?: () => void) {
    const selected = this.selection;
    this.selection = undefined;
    this.damagedRestore = undefined;
    if (
      !selected ||
      selected.preview.token !== token ||
      typeof resume !== 'boolean' ||
      selected.preview.revision !== state.revision ||
      state.pending
    )
      throw Error('Clockstitch changed. Review the backup again before restoring.');
    try {
      restoreBackup(dirname(this.folder), selected.file, this.store, (source) => {
        if (source.checksum !== selected.checksum) throw Error('The file changed. Choose the backup again.');
        ready?.();
        try {
          this.create('safety');
        } catch (cause) {
          const { kind } = classify(cause);
          throw Error(
            'Unable to save a safety copy. Your current data is unchanged. ' +
              (kind === 'other' ? 'Check disk space and permissions.' : advice[kind]),
            { cause },
          );
        }
        return resume ? 'resume' : 'stop';
      });
    } catch (error) {
      // Damaged pages can be neither copied nor deleted. Recovery sets the
      // original files aside and installs the same reviewed backup instead.
      if (classify(error).kind === 'damaged')
        this.damagedRestore = { file: selected.file, checksum: selected.checksum, resume };
      throw error;
    }
  }
}

import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import * as z from 'zod';
import {
  billingSchema,
  currencySchema,
  near,
  supportedCurrency,
  type BillingChange,
  type BillingData,
  type BillingLock,
} from './billing-model';
import { currencyDigits, budgetPeriod } from './billing';
import { calendarFor, savedZone, systemZone, weekTurns } from './billing-calendar';
import type { NewLock } from './billing-locks';
import { allowanceStart, budgetAlertPrefix } from './budget';
import { requestDigest } from './connections';
import type { BilledCharge } from './ledger';
import type { Data, Entry } from './model';

// Backup formats 2 and 3 hold the first set. Format 4 adds the second.
export const termTables = [
  'billing_defaults',
  'billing_overrides',
  'billing_policies',
  'billing_reviews',
] as const;
export const lockTables = ['billing_charges', 'billing_locks', 'billing_weeks', 'billing_zone'] as const;

const hasTable = (db: DatabaseSync, pattern: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name GLOB ?").get(pattern);

// An upgrade safety copy or legacy backup has none of these tables. A partial
// schema must fail to load instead of discarding the remaining billing data.
export function hasBillingTables(db: DatabaseSync) {
  return hasTable(db, 'billing_*');
}
export function hasLockTables(db: DatabaseSync) {
  return lockTables.some((table) => hasTable(db, table));
}

export function createLockTables(db: DatabaseSync) {
  // `opens` and `closes` are the exact instants a lock covers. Its dates and
  // its charges' dates are in the time zone it was billed in.
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_zone(
      id INTEGER PRIMARY KEY CHECK(id=1), zone TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS billing_weeks(
      effective TEXT PRIMARY KEY, sunday INTEGER NOT NULL CHECK(sunday IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS billing_locks(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      projectId INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      start TEXT NOT NULL, end TEXT NOT NULL,
      opens INTEGER NOT NULL, closes INTEGER NOT NULL CHECK(closes>opens),
      created INTEGER NOT NULL, entries TEXT NOT NULL,
      UNIQUE(projectId,opens)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS billing_charges(
      lockId INTEGER NOT NULL REFERENCES billing_locks(id) ON DELETE CASCADE,
      n INTEGER NOT NULL, date TEXT NOT NULL, entryId INTEGER, groupSize INTEGER,
      method TEXT NOT NULL CHECK(method IN ('daily','entry','override','continued','nonbillable')),
      start INTEGER NOT NULL, end INTEGER NOT NULL, tracked INTEGER NOT NULL,
      billable INTEGER NOT NULL, eligible INTEGER NOT NULL, over INTEGER NOT NULL,
      currency TEXT NOT NULL, digits INTEGER NOT NULL, rate REAL, amount INTEGER,
      basis TEXT CHECK(basis IN ('tracked','billable')),
      status TEXT CHECK(status IN ('warn','capped','bill','exclude','reviewed')),
      spans INTEGER NOT NULL CHECK(spans IN (0,1)),
      PRIMARY KEY(lockId,n)
    ) STRICT, WITHOUT ROWID;
  `);
}

const lockFields = 'id, projectId, start, end, opens AS "from", closes AS until, created, entries';
export function readBilling(db: DatabaseSync, hideAmounts: boolean): BillingData | undefined {
  const defaults = db.prepare('SELECT effective, rounding FROM billing_defaults ORDER BY effective').all();
  const policies = db
    .prepare('SELECT projectId, effective, terms FROM billing_policies ORDER BY projectId,effective')
    .all();
  const reviews = db
    .prepare('SELECT projectId, key, decision FROM billing_reviews ORDER BY projectId,key')
    .all();
  const dated = hasLockTables(db);
  const zones = dated ? db.prepare('SELECT zone FROM billing_zone').all() : [];
  const weeks = dated
    ? db.prepare('SELECT effective, sunday FROM billing_weeks ORDER BY effective').all()
    : [];
  const locks = dated ? db.prepare('SELECT ' + lockFields + ' FROM billing_locks ORDER BY id').all() : [];
  if (zones.length > 1) throw Error('Invalid billing time zone.');
  if (
    !defaults.length &&
    !policies.length &&
    !reviews.length &&
    !hideAmounts &&
    !zones.length &&
    !weeks.length &&
    !locks.length
  )
    return;
  return billingSchema.parse({
    defaults: defaults.map((row) => ({ ...row, rounding: JSON.parse(String(row.rounding)) })),
    policies: policies.map((row) => ({ ...row, terms: JSON.parse(String(row.terms)) })),
    reviews,
    hideAmounts,
    ...(zones.length && { zone: savedZone(String(zones[0].zone)) }),
    ...(weeks.length && { weeks: weeks.map((row) => ({ ...row, sunday: !!row.sunday })) }),
    ...(locks.length && { locks }),
  });
}

// Everything the app saves must also load again. Check before committing, since
// an unreadable row would keep the whole profile from opening.
export function checkBilling(db: DatabaseSync) {
  try {
    readBilling(db, false);
  } catch (cause) {
    throw Error('This change could not be saved. Nothing was changed.', { cause });
  }
}

// Stored rows, in the order that identifies them in a backup.
const chargeColumns = [
  'lockId',
  'n',
  'date',
  'entryId',
  'groupSize',
  'method',
  'start',
  'end',
  'tracked',
  'billable',
  'eligible',
  'over',
  'currency',
  'digits',
  'rate',
  'amount',
  'basis',
  'status',
  'spans',
] as const;
type Nullable<T, K extends keyof T> = Omit<T, K> & { [P in K]-?: NonNullable<T[P]> | null };
export type ChargeRow = Nullable<
  Omit<BilledCharge, 'projectId' | 'spans'>,
  'entryId' | 'groupSize' | 'basis' | 'status'
> & { n: number; digits: number; spans: number };
export const lockTableColumns: Record<(typeof lockTables)[number], readonly string[]> = {
  billing_charges: chargeColumns,
  billing_locks: ['id', 'projectId', 'start', 'end', 'opens', 'closes', 'created', 'entries'],
  billing_weeks: ['effective', 'sunday'],
  billing_zone: ['id', 'zone'],
};
export function streamCharges(db: DatabaseSync) {
  return db
    .prepare('SELECT ' + chargeColumns.join() + ' FROM billing_charges ORDER BY lockId,n')
    .iterate() as unknown as Iterable<ChargeRow>;
}

const selectCharges = `SELECT l.projectId, ${chargeColumns.map((name) => 'c.' + name).join()}
  FROM json_each(:ids) ids CROSS JOIN billing_locks l ON l.id=ids.value
  JOIN billing_charges c ON c.lockId=l.id ORDER BY c.lockId, c.n`;
export function readCharges(prepare: (sql: string) => StatementSync, ids: number[]): BilledCharge[] {
  const rows = prepare(selectCharges).all({ ids: JSON.stringify(ids) }) as unknown as (ChargeRow & {
    projectId: number;
  })[];
  return rows.map((row) => {
    const { projectId, lockId, date, method, start, end, tracked, billable, eligible, over } = row;
    const { currency, rate, entryId, groupSize, basis, status } = row;
    // Amounts are in minor units. Convert them if this app version uses a
    // different number of decimal places for the currency.
    const amount =
      row.amount === null || row.digits === currencyDigits(currency)
        ? row.amount
        : Math.round(row.amount * 10 ** (currencyDigits(currency) - row.digits));
    return {
      projectId,
      lockId,
      date,
      method,
      start,
      end,
      tracked,
      billable,
      eligible,
      over,
      currency,
      rate,
      amount,
      spans: !!row.spans,
      ...(entryId !== null && { entryId }),
      ...(groupSize !== null && { groupSize }),
      ...(basis !== null && { basis }),
      ...(status !== null && { status }),
    };
  });
}

export const isId = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export const isInstant = (n: unknown) =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;
const amount = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const text = (value: unknown, options: readonly string[]) =>
  typeof value === 'string' && options.includes(value);

// A saved charge holds values that the app could have calculated. It is never
// recalculated later. One earlier version could end a lock before its charge
// after the clock was set back. Such a row can still be backed up and restored,
// and `repairLocks` corrects it.
export function validCharge(c: ChargeRow, lock: BillingLock) {
  const priced = text(c.method, ['daily', 'entry', 'override']);
  const daily = c.method === 'daily';
  return (
    (priced || text(c.method, ['continued', 'nonbillable'])) &&
    typeof c.date === 'string' &&
    z.iso.date().safeParse(c.date).success &&
    c.date >= lock.start &&
    c.date <= lock.end &&
    isInstant(c.start) &&
    isInstant(c.end) &&
    c.start >= lock.from &&
    c.start < lock.until &&
    near(c.date, c.end - 1) &&
    (daily ? c.entryId === null && isId(c.groupSize) : isId(c.entryId) && c.groupSize === null) &&
    isId(c.tracked) &&
    (daily ? c.tracked <= c.end - c.start : c.tracked === c.end - c.start) &&
    amount(c.billable) &&
    amount(c.eligible) &&
    amount(c.over) &&
    c.eligible <= c.billable &&
    (priced || (c.billable === 0 && c.rate === null)) &&
    currencySchema.safeParse(c.currency).success &&
    amount(c.digits) &&
    c.digits <= 6 &&
    (c.rate === null || (typeof c.rate === 'number' && c.rate >= 0 && c.rate <= 1_000_000)) &&
    (c.amount === null) === (c.rate === null) &&
    (c.amount === null || amount(c.amount)) &&
    (c.basis === null || text(c.basis, ['tracked', 'billable'])) &&
    (c.status === null || text(c.status, ['warn', 'capped', 'bill', 'exclude', 'reviewed'])) &&
    (c.status !== null) === c.over > 0 &&
    (c.over === 0 || c.basis !== null) &&
    (c.spans === 0 || (c.spans === 1 && priced && !daily))
  );
}
// Extend each lock that ends before its last charge, up to the next lock.
export function repairLocks(db: DatabaseSync) {
  const short = db
    .prepare(
      `SELECT id, MIN(reach, next) AS closes FROM (
         SELECT l.id, l.closes, MAX(c.end) AS reach, COALESCE((SELECT MIN(o.opens) FROM billing_locks o
           WHERE o.projectId=l.projectId AND o.opens>=l.closes), MAX(c.end)) AS next
         FROM billing_locks l JOIN billing_charges c ON c.lockId=l.id GROUP BY l.id
       ) WHERE MIN(reach, next)>closes`,
    )
    .all();
  if (!short.length) return;
  const extend = db.prepare('UPDATE billing_locks SET closes=? WHERE id=?');
  for (const { id, closes } of short) extend.run(closes, id);
}

export function saveLock(db: DatabaseSync, lock: Omit<BillingLock, 'id'> & { id?: number }) {
  const { id = null, projectId, start, end, from, until, created, entries } = lock;
  if (
    db
      .prepare('SELECT 1 FROM billing_locks WHERE projectId=? AND opens<? AND closes>?')
      .get(projectId, until, from)
  )
    throw Error('Some of this time is already marked as billed.');
  return Number(
    db
      .prepare(
        'INSERT INTO billing_locks(id,projectId,start,end,opens,closes,created,entries) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(id, projectId, start, end, from, until, created, entries).lastInsertRowid,
  );
}
export function saveCharges(db: DatabaseSync, rows: Iterable<ChargeRow>) {
  const insert = db.prepare(
    `INSERT INTO billing_charges(${chargeColumns.join()}) VALUES(${chargeColumns.map(() => '?').join()})`,
  );
  for (const row of rows) insert.run(...chargeColumns.map((name) => row[name]));
}
// Identify the work behind a lock by its times and manual minutes. Notes don't
// matter, and undoing a deletion restores the same work under a new ID. Time
// outside the lock isn't part of it. It is charged on its own.
export function workDigest(entries: Entry[], from: number, until: number) {
  const lines = entries
    .filter(({ start, end }) => end !== start)
    .map(({ start, end, billableMinutes }) =>
      [Math.max(start, from), Math.min(end ?? until, until), billableMinutes].join(),
    );
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}
export function saveLocks(
  db: DatabaseSync,
  locks: NewLock[],
  created: number,
  digest: (lock: NewLock) => string,
) {
  for (const { charges, ...lock } of locks) {
    const saved = { ...lock, created, entries: digest({ ...lock, charges }) };
    const lockId = saveLock(db, saved);
    const rows = charges.map((charge, i) => ({
      ...charge,
      lockId,
      n: i + 1,
      digits: currencyDigits(charge.currency),
      entryId: charge.entryId ?? null,
      groupSize: charge.groupSize ?? null,
      basis: charge.basis ?? null,
      status: charge.status ?? null,
      spans: Number(charge.spans),
    }));
    // Never save billed work that a backup of it would refuse.
    if (!rows.every((row) => row.end <= lock.until && validCharge(row, { ...saved, id: lockId })))
      throw Error('This time could not be marked as billed. Nothing was changed.');
    saveCharges(db, rows);
  }
}
export function removeLocks(db: DatabaseSync, ids: number[]) {
  const remove = db.prepare('DELETE FROM billing_locks WHERE id=?');
  for (const id of new Set(ids))
    if (!remove.run(id).changes) throw Error('This time is no longer marked as billed.');
}

export function saveZone(db: DatabaseSync, zone: string) {
  db.prepare('INSERT OR REPLACE INTO billing_zone(id,zone) VALUES(1,?)').run(zone);
}
// Billing days follow the computer until billing or a budget is first used.
// From then on they stay in this time zone unless the user changes it.
function recordZone(db: DatabaseSync) {
  if (!db.prepare('SELECT 1 FROM billing_zone').get()) saveZone(db, systemZone());
}
function readZone(db: DatabaseSync) {
  const zone = db.prepare('SELECT zone FROM billing_zone').get()?.zone;
  return zone === undefined ? undefined : savedZone(String(zone));
}
const readSunday = (db: DatabaseSync) =>
  !!db.prepare("SELECT value FROM preferences WHERE key='sundayStart'").get()?.value;
function readWeeks(db: DatabaseSync) {
  return db
    .prepare('SELECT effective, sunday FROM billing_weeks ORDER BY effective')
    .all()
    .map((row) => ({ effective: String(row.effective), sunday: !!row.sunday }));
}

// Keep past weekly budgets as they were. Call before saving the preference.
// Returns whether the dated history changed.
export function changeWeekStart(db: DatabaseSync, sunday: boolean, now: number) {
  const saved = readWeeks(db);
  const zone = readZone(db);
  if (zone === undefined || (!saved.length && readSunday(db) === sunday)) return false;
  const calendar = calendarFor(zone);
  const today = calendar.dateKey(now);
  const epoch = '1970-01-01';
  const [base, ...changes] = saved.length ? saved : [{ effective: epoch, sunday: readSunday(db) }];
  // Drop a switch that is still waiting for its first week.
  const started = weekTurns([base, ...changes], calendar).filter((turn) => turn.from <= now);
  const next = [
    base,
    ...changes.filter(
      ({ effective, sunday }) =>
        effective < today &&
        started.some((turn) => turn.sunday === sunday && turn.from >= calendar.parse(effective)),
    ),
  ];
  if (next.at(-1)!.sunday !== sunday) next.push({ effective: today, sunday });
  db.exec('DELETE FROM billing_weeks');
  if (next.length > 1) {
    const save = db.prepare('INSERT INTO billing_weeks(effective,sunday) VALUES(?,?)');
    for (const change of next) save.run(change.effective, +change.sunday);
  }
  return true;
}

// Older versions identified a reviewed charge by local midnights. The rest of
// the key describes the work itself, so the same charge keeps its decision.
const legacyKey = /^(\d+)\|(\d+|Infinity)\|((?:tracked|billable)\|\d+)\|(\d+)\|((?:\d+|day)\|.+)$/;
export function convertReviewKeys(db: DatabaseSync) {
  const zone = readZone(db);
  const { dayStart, dateKey } = calendarFor(zone);
  const rows = db.prepare('SELECT projectId, key, decision FROM billing_reviews').all();
  const converted = rows.flatMap((row) => {
    const match = legacyKey.exec(String(row.key));
    if (!match) return [];
    const [, from, until, budget, day, rest] = match;
    const times = [from, until, day].map(Number).filter((t) => t > 0 && t < Infinity);
    const exact = times.every((t) => dayStart(t) === t);
    // A decision made in another time zone still names whole local days,
    // between UTC-10 and UTC+14.
    const date = (t: string) =>
      exact ? dateKey(Number(t)) : new Date(Number(t) + 13.75 * 3_600_000).toISOString().slice(0, 10);
    const period = until === 'Infinity' ? 'lifetime|lifetime' : date(from) + '|' + date(until);
    return [{ row, exact, key: [period, budget, date(day), rest].join('|') }];
  });
  const remove = db.prepare('DELETE FROM billing_reviews WHERE projectId=? AND key=?');
  const save = db.prepare('INSERT OR REPLACE INTO billing_reviews(projectId,key,decision) VALUES(?,?,?)');
  // The current time zone wins if two old decisions describe one charge.
  for (const { row, key } of converted.sort((a, b) => Number(a.exact) - Number(b.exact))) {
    remove.run(row.projectId, row.key);
    save.run(row.projectId, key, row.decision);
  }
}

// Profiles from before the billing time zone was saved keep the days they have
// been showing on this computer.
export function adoptZone(db: DatabaseSync) {
  if (!db.prepare('SELECT 1 FROM billing_policies LIMIT 1').get()) return;
  recordZone(db);
  convertReviewKeys(db);
}

// A currency that this version no longer lists can stay on its own project.
export function checkCurrency(db: DatabaseSync, { terms }: BillingChange, id?: number) {
  if (supportedCurrency(terms.currency)) return;
  const known =
    id !== undefined &&
    db
      .prepare('SELECT terms FROM billing_policies WHERE projectId=?')
      .all(id)
      .some((row) => JSON.parse(String(row.terms)).currency === terms.currency);
  if (!known) throw Error('Choose a supported currency.');
}

export function savePolicy(db: DatabaseSync, id: number, change: BillingChange) {
  recordZone(db);
  db.prepare('INSERT OR REPLACE INTO billing_policies(projectId,effective,terms) VALUES(?,?,?)').run(
    id,
    change.effective,
    JSON.stringify(change.terms),
  );
}

// A new limit starts a fresh set of crossings, even if the project used
// that same allowance earlier in this period. Leave future and superseded
// policies alone. This runs inside the project update transaction.
export function updatePolicy(db: DatabaseSync, id: number, change: BillingChange, now: number) {
  const calendar = calendarFor(readZone(db));
  const today = calendar.dateKey(now);
  const budget = change.terms.budget;
  if (budget && change.effective <= today) {
    const policies: BillingChange[] = db
      .prepare(
        'SELECT effective, terms FROM billing_policies WHERE projectId=? AND effective<=? ORDER BY effective',
      )
      .all(id, today)
      .map((row) => ({ effective: String(row.effective), terms: JSON.parse(String(row.terms)) }));
    const current = policies.at(-1);
    if (
      current &&
      current.effective <= change.effective &&
      current.terms.budget?.minutes !== budget.minutes
    ) {
      const weeks = readWeeks(db);
      const period = budgetPeriod(budget, now, weeks.length ? weeks : readSunday(db), calendar);
      if (period) {
        if (current.effective === change.effective) policies.pop();
        const allowanceSince = allowanceStart([...policies, change], budget.minutes);
        const prefix = budgetAlertPrefix({ projectId: id, ...period, budget, allowanceSince });
        const clear = db.prepare('DELETE FROM budget_alerts WHERE digest=?');
        for (const key of [...budget.thresholds, 'step', 'over']) clear.run(requestDigest(prefix + key));
      }
    }
  }
  savePolicy(db, id, change);
}

export function saveDefault(db: DatabaseSync, change: BillingData['defaults'][number]) {
  db.prepare('INSERT OR REPLACE INTO billing_defaults(effective,rounding) VALUES(?,?)').run(
    change.effective,
    JSON.stringify(change.rounding),
  );
}

export function saveReview(db: DatabaseSync, change: BillingData['reviews'][number]) {
  db.prepare('INSERT OR REPLACE INTO billing_reviews(projectId,key,decision) VALUES(?,?,?)').run(
    change.projectId,
    change.key,
    change.decision,
  );
}

// Restoring a verified snapshot has already deleted the previous projects, entries
// and preferences (and cascaded to their policies, reviews, overrides and locks).
export function restoreBilling(
  db: DatabaseSync,
  data: Pick<Data, 'billing'> & { charges?: Iterable<ChargeRow> },
) {
  db.exec(
    'DELETE FROM billing_defaults; DELETE FROM billing_zone; DELETE FROM billing_weeks; DELETE FROM budget_alerts;',
  );
  const { billing } = data;
  if (!billing) return;
  if (billing.zone) saveZone(db, billing.zone);
  for (const change of billing.defaults) saveDefault(db, change);
  for (const change of billing.policies) savePolicy(db, change.projectId, change);
  for (const change of billing.reviews) saveReview(db, change);
  const week = db.prepare('INSERT INTO billing_weeks(effective,sunday) VALUES(?,?)');
  for (const { effective, sunday } of billing.weeks ?? []) week.run(effective, +sunday);
  for (const lock of billing.locks ?? []) saveLock(db, lock);
  if (data.charges) saveCharges(db, data.charges);
  repairLocks(db);
  if (billing.hideAmounts) db.exec("INSERT INTO preferences(key,value) VALUES('hideAmounts',1)");
  if (!billing.zone) adoptZone(db);
}

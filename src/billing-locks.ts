import type { BillingData, BillingLock } from './billing-model';
import { calendarFor } from './billing-calendar';
import { credit, type Money } from './billing';
import {
  billableHoursMs,
  chargeKey,
  completed,
  historyStart,
  ledger,
  lockedRange,
  locksBetween,
  type Billed,
  type BilledCharge,
  type Charge,
  type HistoryStore,
  type LedgerData,
  type LockChange,
} from './ledger';
import type { Data } from './model';

function sum(
  rows: Iterable<Pick<Charge, 'tracked' | 'billable' | 'eligible' | 'status' | 'amount' | 'currency'>>,
) {
  let tracked = 0,
    billable = 0;
  const earnings: Money = {};
  for (const row of rows) {
    tracked += row.tracked;
    billable += billableHoursMs(row);
    if (row.amount !== null) credit(earnings, row.currency, row.amount);
  }
  return { tracked, billable, earnings };
}

// Calculate one lock's work under the current entries and rules, as if it had
// not been billed. Other locks still count toward its budget.
function recalculate(
  store: HistoryStore,
  data: Data & { billing: BillingData },
  lock: BillingLock,
  saved: BilledCharge[],
  asOf: number,
): LockChange {
  const { projectId, from, until } = lock;
  const calendar = calendarFor(data.billing.zone);
  const start = calendar.dayStart(from);
  const end = calendar.addDays(calendar.dayStart(until - 1), 1);
  const billing: BillingData = {
    ...data.billing,
    policies: data.billing.policies.filter((rule) => rule.projectId === projectId),
    locks: data.billing.locks!.filter((other) => other.projectId === projectId && other.id !== lock.id),
  };
  const project = { ...data, billing, projects: data.projects.filter((p) => p.id === projectId) };
  const first = historyStart(project, start, end);
  const entries = store.projectTimes!(projectId, first, end);
  const ids = locksBetween(billing, ...lockedRange(entries, first, end, until)).map(({ id }) => id);
  const billed = {
    charges: store.billedCharges!(ids),
    ids: new Set(ids),
    only: { from, until, charges: saved },
  };
  // Count a running timer's time inside the lock like finished work.
  const closed = entries.map((entry) => ({
    ...entry,
    end: entry.end ?? Math.max(entry.start, Math.min(until, asOf)),
  }));
  const { rows } = ledger({ ...project, entries: closed, billed }, first, end, until, start);
  const now = sum(rows.filter((row) => row.billed === undefined && row.start >= from && row.start < until));
  const before = sum(saved);
  const earnings: Money = {};
  for (const currency of new Set([...Object.keys(before.earnings), ...Object.keys(now.earnings)])) {
    const amount = (now.earnings[currency] ?? 0) - (before.earnings[currency] ?? 0);
    if (amount) earnings[currency] = amount;
  }
  return { tracked: now.tracked - before.tracked, billable: now.billable - before.billable, earnings };
}

// Read the saved charges a calculation needs. `check` is the range whose locks
// should also be compared with the current entries.
export function loadBilled(
  store: HistoryStore,
  data: LedgerData,
  first: number,
  until: number,
  now: number,
  check?: { from: number; until: number },
): Billed | undefined {
  const { billing } = data;
  if (!billing?.locks) return;
  const ids = new Set(
    locksBetween(billing, ...lockedRange(data.entries, first, until, now)).map(({ id }) => id),
  );
  const charges = ids.size ? store.billedCharges!([...ids]) : [];
  const changes = new Map<number, LockChange>();
  for (const lock of check ? locksBetween(billing, check.from, check.until) : []) {
    if (store.workDigest!(lock) === lock.entries) continue;
    const saved = charges.filter((charge) => charge.lockId === lock.id);
    changes.set(lock.id, recalculate(store, { ...data, billing }, lock, saved, now));
  }
  return { charges, ids, changes };
}

export type NewLock = Omit<BillingLock, 'id' | 'created' | 'entries'> & {
  charges: Omit<BilledCharge, 'lockId'>[];
};

// Snapshot every unbilled part of the range. Work already billed keeps its own
// charges, so new locks only fill the gaps and can never overlap.
//
// A lock covers all the time its charges cover, and never part of the time of a
// charge that stays outside it. A charge for a whole overnight entry goes with
// the date it starts on. Today's lock ends with its last charge, even if the
// clock was set back since, so that later work and corrections stay unbilled.
export function planLocks(
  data: LedgerData,
  projectIds: number[],
  { from, until, through }: { from: number; until: number; through: number },
  now: number,
): NewLock[] {
  const calendar = calendarFor(data.billing?.zone);
  const { rows, spans } = ledger(data, historyStart(data, from, through), through, now, from);
  const names = new Map(data.projects.map((p) => [p.id, p.name]));
  const locks = data.billing?.locks ?? [];
  const plans: NewLock[] = [];
  for (const projectId of new Set(projectIds)) {
    const name = names.get(projectId);
    if (name === undefined) throw Error('This project no longer exists.');
    const open = rows.filter((row) => row.projectId === projectId && row.billed === undefined);
    let start = from,
      reach = until;
    // The charge for an entry that began earlier stays with its first date.
    for (const row of open)
      if (row.method === 'continued' && row.start === start && row.start < until) start = row.end;
    for (const row of open)
      if (row.start < until) reach = Math.max(reach, spans.get(chargeKey(row)) ?? until);
    const charges = open.filter((row) => row.start >= start && row.start < reach);
    if (charges.some((row) => row.method === 'running'))
      throw Error('Stop the timer for ' + name + ' before marking this time as billed.');
    if (charges.some((row) => row.status === 'pending'))
      throw Error('Review the overages for ' + name + ' before marking this time as billed.');
    const stop = charges.reduce(
      (last, row) => Math.max(last, row.end),
      until <= now ? until : Math.max(start, calendar.dayStart(now)),
    );
    const held = locks
      .filter((lock) => lock.projectId === projectId && lock.until > start && lock.from < stop)
      .sort((a, b) => a.from - b.from);
    const count = plans.length;
    let edge = start;
    for (const next of [...held, { from: stop, until: stop }]) {
      const gap = { projectId, from: edge, until: next.from };
      edge = Math.max(edge, next.until);
      const inside = charges.filter((row) => row.start >= gap.from && row.start < gap.until);
      if (gap.from >= gap.until || !inside.some(completed)) continue;
      plans.push({
        ...gap,
        start: calendar.dateKey(gap.from),
        end: calendar.dateKey(gap.until - 1),
        charges: inside.map((row) => {
          const { day, ...charge } = row;
          delete charge.reviewKey;
          return { ...charge, date: calendar.dateKey(day), spans: spans.has(chargeKey(row)) };
        }),
      });
    }
    if (plans.length === count) throw Error(name + ' has no unbilled charges in this period.');
  }
  return plans;
}

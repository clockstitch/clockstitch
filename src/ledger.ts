import type { Tracker } from './store';
import type { BillingData, BillingLock, Budget } from './billing-model';
import { budgetPeriod, hour, indexPolicies, rounded, price, weekHistory, type Money } from './billing';
import { calendarFor, type Calendar } from './billing-calendar';
import { minute } from './duration';
import type { Data, Entry } from './model';

export type HistoryStore = Pick<Tracker, 'current' | 'entriesBetween'> &
  Partial<Pick<Tracker, 'trackedUsage' | 'billedCharges' | 'projectTimes' | 'workDigest'>>;
export type HistoryRanges = { starts: Map<number, number>; tracked?: Map<number, number> };
// Saved charges replace the calculation between the instants of their lock.
// `only` separates the work in one range, to recalculate a lock on its own.
export type Billed = {
  charges: BilledCharge[];
  ids: ReadonlySet<number>;
  changes?: ReadonlyMap<number, LockChange>;
  only?: { from: number; until: number };
};
// The current calculation minus the billed snapshot.
export type LockChange = { tracked: number; billable: number; earnings: Money };
export type LedgerData = Data & {
  opening?: { day: number; tracked: ReadonlyMap<number, number> };
  billed?: Billed;
};

export type Meter = {
  projectId: number;
  budget: Budget;
  from: number;
  until: number;
  used: number;
};
type Piece = {
  projectId: number;
  entryId?: number;
  groupSize?: number;
  day: number;
  start: number;
  end: number;
  method: 'daily' | 'entry' | 'override' | 'continued' | 'nonbillable' | 'running';
  tracked: number;
  billable: number;
  currency: string;
  rate: number | null;
};
export type Charge = Piece & {
  eligible: number;
  amount: number | null;
  over: number;
  basis?: Budget['basis'];
  status?: 'warn' | 'capped' | 'pending' | 'bill' | 'exclude' | 'reviewed';
  reviewKey?: string;
  // The lock that holds this charge once it has been marked as billed.
  billed?: number;
};
// `spans` marks a charge for a whole entry that continues on later days.
export type BilledCharge = Omit<Charge, 'day' | 'reviewKey' | 'billed'> & {
  lockId: number;
  date: string;
  spans: boolean;
};

// Monitor the full calculated usage even when an agreement caps the hours
// that can be presented for billing. Pending reviews are a separate hold.
export function billableHoursMs(row: Pick<Charge, 'status' | 'eligible' | 'billable'>) {
  return row.status === 'capped' ? row.eligible : row.billable;
}

// Finished work that carries a charge, including an explicit zero.
export function completed({ method }: Pick<Charge, 'method'>) {
  return method === 'entry' || method === 'daily' || method === 'override';
}

const maxPieces = 500_000;

// Dates and instants can disagree after the billing time zone changes. A lock
// matters when either its work or its saved dates touch the calculated range.
export function locksBetween(data: BillingData | undefined, from: number, until: number) {
  if (!data?.locks) return [];
  const { parse, addDays } = calendarFor(data.zone);
  return data.locks.filter(
    (lock) =>
      (lock.from < until && lock.until > from) ||
      (parse(lock.start) < until && addDays(parse(lock.end), 1) > from),
  );
}
type Held = Pick<BillingLock, 'from' | 'until'> & {
  spans?: Set<number>;
  continued?: Set<number>;
};
// An entry can cross the edge of a lock outside the range. Its remaining part
// still depends on how that lock charged it.
export function lockedRange(entries: Entry[], from: number, until: number, now: number) {
  let first = from,
    last = until;
  for (const { start, end } of entries) {
    if (start < first) first = start;
    if ((end ?? now) > last) last = end ?? now;
  }
  return [first, last] as const;
}
function heldRanges(
  { projects, entries, billing, billed }: LedgerData,
  from: number,
  until: number,
  now: number,
) {
  const held = new Map<number, Held[]>();
  if (!billing?.locks && !billed) return held;
  const byId = new Map<number, Held>();
  for (const lock of locksBetween(billing, ...lockedRange(entries, from, until, now))) {
    // Never quietly recalculate work that has already been billed.
    if (!billed?.ids.has(lock.id)) throw Error('Billed charges were not loaded.');
    const range = {
      from: lock.from,
      until: lock.until,
      spans: new Set<number>(),
      continued: new Set<number>(),
    };
    byId.set(lock.id, range);
    const ranges = held.get(lock.projectId);
    if (ranges) ranges.push(range);
    else held.set(lock.projectId, [range]);
  }
  for (const { lockId, entryId, spans, method } of billed?.charges ?? []) {
    if (entryId === undefined) continue;
    if (spans) byId.get(lockId)?.spans!.add(entryId);
    else if (method === 'continued') byId.get(lockId)?.continued!.add(entryId);
  }
  for (const ranges of held.values()) ranges.sort((a, b) => a.from - b.from);
  if (billed?.only) {
    const { from, until } = billed.only;
    const cuts = [
      { from, until: from },
      { from: until, until: Infinity },
    ];
    // Real locks come first where they touch a cut.
    for (const { id } of projects)
      held.set(
        id,
        [...(held.get(id) ?? []), ...cuts].sort((a, b) => a.from - b.from),
      );
  }
  return held;
}

// A daily subtotal only contains ordinary sessions. Explicit overrides are
// separate charges, including zero. An entry charge belongs entirely to its
// starting day, even if later days have a different rate or rounding policy.
function pieces(
  data: LedgerData,
  since: number,
  until: number,
  now: number,
  chargeFrom: number,
  cal: Calendar,
) {
  const held = heldRanges(data, since, until, now);
  const rows: (Piece | Charge)[] = [];
  // Whole entries charged on their first day that continue after it.
  const spans = new Set<number>();
  const days = new Map<string, Piece>();
  const rules = indexPolicies(data.billing);
  const budgeted = new Set(
    data.billing?.policies.filter((p) => p.terms.budget).map((p) => p.projectId) ?? [],
  );
  // Reuse calendar boundaries and the effective policy on each local day.
  // Always advance with addDays, including weeks with a DST transition.
  type CalendarDay = {
    key: string;
    midnight: number;
    next: number;
    policies: Map<number, ReturnType<typeof rules.at>>;
    periods: Partial<Record<Budget['period'], { from: number; until: number }>>;
  };
  const calendar = new Map<number, CalendarDay>();
  function localDay(day: number) {
    let found = calendar.get(day);
    if (!found) {
      found = {
        key: cal.dateKey(day),
        midnight: day,
        next: cal.addDays(day, 1),
        policies: new Map(),
        periods: {},
      };
      calendar.set(day, found);
    }
    return found;
  }
  // Adjacent projects often visit the same hours of history. Only reuse a
  // local day inside its actual boundaries (midnight can fall mid-hour).
  const byHour = new Map<number, CalendarDay>();
  function calendarDay(time: number) {
    const bucket = Math.floor(time / hour);
    const cached = byHour.get(bucket);
    if (cached && time >= cached.midnight && time < cached.next) return cached.midnight;
    const midnight = cal.dayStart(time);
    byHour.set(bucket, localDay(midnight));
    return midnight;
  }
  function policy(id: number, day: number) {
    const { policies, key } = localDay(day);
    let terms = policies.get(id);
    if (!terms) {
      terms = rules.at(id, key);
      policies.set(id, terms);
    }
    return terms;
  }
  // `length` is the time an entry-scoped charge covers. It is shorter than the
  // entry only when a lock already billed the rest separately.
  function divide(
    { id, projectId, end, billableMinutes }: Entry,
    start: number,
    stop: number,
    from: number,
    length: number,
    part?: { manual: boolean; settled: boolean; whole: boolean; index: number },
  ) {
    const first = calendarDay(start);
    const original = policy(projectId, first);
    const manual = billableMinutes != null && (!part || part.manual);
    const atStart =
      part?.settled || (original.billable && (manual || part?.whole || original.rounding.scope === 'entry'));
    for (let day = Math.max(first, from); day < stop && day < until;) {
      if (rows.length >= maxPieces) throw Error('Report range exceeds supported limit.');
      const next = localDay(day).next;
      const left = Math.max(day, start),
        right = Math.min(next, stop),
        tracked = right - left;
      const current = day === first ? original : policy(projectId, day);
      const piece: Piece = {
        projectId,
        entryId: id,
        day,
        start: left,
        end: right,
        tracked,
        billable: 0,
        method: 'nonbillable',
        rate: null,
        currency: current.currency,
      };
      if (end === null) piece.method = 'running';
      else if (atStart && (day !== first || part?.settled)) piece.method = 'continued';
      else if (current.billable) {
        piece.rate = current.rate;
        if (atStart && start + length > next) spans.add(id);
        if (manual && atStart) {
          piece.method = 'override';
          piece.billable = billableMinutes * minute;
        } else if (atStart || current.rounding.scope === 'entry' || current.rounding.mode === 'off') {
          piece.method = 'entry';
          piece.billable = rounded(atStart ? length : tracked, current.rounding);
        } else {
          // Billed work can split a day. Each side needs its own charge.
          const key = projectId + ':' + day + (part ? ':' + part.index : '');
          const group = days.get(key);
          if (group) {
            group.start = Math.min(left, group.start);
            group.end = Math.max(right, group.end);
            group.tracked += tracked;
            group.groupSize!++;
            day = next;
            continue;
          }
          piece.method = 'daily';
          piece.groupSize = 1;
          delete piece.entryId;
          days.set(key, piece);
        }
      }
      rows.push(piece);
      day = next;
    }
    return atStart;
  }
  // Calculate only the parts of an entry outside its project's locks. Follow
  // how each lock charged an entry that crosses its edge, even if the rounding
  // rules changed since, so no part is billed twice or left out.
  function divideAround(entry: Entry, ranges: Held[], from: number, stop: number) {
    const { id } = entry;
    let { start } = entry;
    let settled = false,
      manual = true;
    for (const [index, lock] of ranges.entries()) {
      if (lock.until <= start) continue;
      if (lock.from >= stop) break;
      if (lock.from > start) {
        const whole = !!lock.continued?.has(id);
        const length = whole || !lock.continued ? stop - start : lock.from - start;
        const charged = divide(entry, start, lock.from, from, length, { manual, settled, whole, index });
        if (!lock.spans) settled = charged;
      }
      settled ||= !!lock.spans?.has(id);
      manual = false;
      start = lock.until;
    }
    if (start < stop)
      divide(entry, start, stop, from, stop - start, {
        manual,
        settled,
        whole: false,
        index: ranges.findIndex((lock) => lock.from >= stop),
      });
  }
  for (const entry of data.entries) {
    const { projectId, start, end } = entry;
    // An opening balance includes the completed portion before midnight.
    // Keep the real entry start for its rounding policy and overrides.
    const from = data.opening?.tracked.has(projectId)
      ? data.opening.day
      : budgeted.has(projectId)
        ? since
        : chargeFrom;
    const stop = end ?? now;
    if (start >= until || stop <= from || stop <= start) continue;
    const ranges = held.get(projectId);
    if (ranges) divideAround(entry, ranges, from, stop);
    else divide(entry, start, stop, from, stop - start);
  }
  // Round a day once. Work after a lock only adds what the whole day's
  // rounding has not charged yet.
  const partial = new Map<string, { tracked: number; billable: number }>();
  for (const saved of data.billed?.charges ?? []) {
    const day = cal.parse(saved.date);
    if (day < since || day >= until) continue;
    const charge: Charge & Partial<BilledCharge> = { ...saved, day, billed: saved.lockId };
    delete charge.lockId;
    delete charge.date;
    delete charge.spans;
    rows.push(charge);
    if (charge.method !== 'daily') continue;
    const key = charge.projectId + ':' + day;
    const prior = partial.get(key) ?? { tracked: 0, billable: 0 };
    prior.tracked += charge.tracked;
    prior.billable += charge.billable;
    partial.set(key, prior);
  }
  const split: Piece[] = [];
  for (const group of days.values()) {
    if (held.has(group.projectId)) split.push(group);
    else group.billable = rounded(group.tracked, policy(group.projectId, group.day).rounding);
  }
  for (const group of split.sort((a, b) => a.start - b.start)) {
    const key = group.projectId + ':' + group.day;
    const prior = partial.get(key) ?? { tracked: 0, billable: 0 };
    prior.tracked += group.tracked;
    const total = rounded(prior.tracked, policy(group.projectId, group.day).rounding);
    group.billable = Math.max(0, total - prior.billable);
    prior.billable += group.billable;
    partial.set(key, prior);
  }
  // The time zone may have changed since a charge was billed. Its date decides.
  return {
    rows: rows.sort(
      (a, b) => a.day - b.day || a.end - b.end || a.start - b.start || a.projectId - b.projectId,
    ),
    policy,
    calendarDay,
    localDay,
    spans,
    dailyTracked: (id: number, day: number) =>
      (partial.get(id + ':' + day) ?? days.get(id + ':' + day))?.tracked ?? 0,
  };
}

// Prefix sums let a new rate or allowance take effect inside an existing
// period without losing earlier usage, or scanning the entire period per row.
type Balance = { tracked: number; billable: number; day: number };
const empty: Balance = { tracked: 0, billable: 0, day: -Infinity };
function before(rows: Balance[], day: number) {
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid].day < day) low = mid + 1;
    else high = mid;
  }
  return rows[low - 1] ?? empty;
}
function account(
  row: Piece,
  meter: Meter | undefined,
  decisions: Map<string, string>,
  dateKey: Calendar['dateKey'],
): Charge {
  const line: Charge = { ...row, eligible: row.billable, amount: null, over: 0 };
  if (row.method === 'running') return line;
  if (meter) {
    const {
      projectId,
      from,
      until,
      used,
      budget: { minutes, basis, overage, period },
    } = meter;
    const remaining = Math.max(0, minutes * minute - used);
    line.over = Math.max(0, row[basis] - remaining);
    line.basis = basis;
    if (line.over > 0) {
      if (overage === 'warn') line.status = 'warn';
      else if (overage === 'cap') line.status = 'capped';
      else {
        // A correction or a change in the excess must never implicitly
        // approve new work using an old decision.
        // Calendar dates keep the decision when the computer's time zone
        // changes. The start and end are instants in any time zone.
        const key = [
          ...(period === 'lifetime' ? [period, period] : [dateKey(from), dateKey(until)]),
          basis,
          minutes,
          dateKey(row.day),
          row.entryId ?? 'day',
          row.start,
          row.end,
          row.tracked,
          row.billable,
          line.over,
          row.currency,
          row.rate,
        ].join('|');
        const decision = decisions.get(projectId + ':' + key);
        line.reviewKey = key;
        line.status = !decision
          ? 'pending'
          : basis === 'tracked'
            ? 'reviewed'
            : decision === 'bill'
              ? 'bill'
              : 'exclude';
      }
      if (basis === 'billable' && line.status !== 'bill' && line.status !== 'warn')
        line.eligible -= line.over;
    }
  }
  if (line.rate !== null) line.amount = price(line.eligible, line.rate, line.currency);
  return line;
}
export function ledger(data: LedgerData, from: number, until: number, now: number, chargeFrom = from) {
  const calendar = calendarFor(data.billing?.zone);
  const week = weekHistory(data);
  const { rows, policy, calendarDay, localDay, dailyTracked, spans } = pieces(
    data,
    from,
    until,
    now,
    chargeFrom,
    calendar,
  );
  const balances = new Map<number, Balance[]>();
  const decisions = new Map(data.billing?.reviews.map((r) => [r.projectId + ':' + r.key, r.decision]));
  const result: Charge[] = [];
  function meter(projectId: number, asOf: number): Meter | undefined {
    const day = calendarDay(asOf);
    const { budget } = policy(projectId, day);
    if (!budget) return;
    const { next, periods } = localDay(day);
    const period =
      budget.period === 'custom'
        ? budgetPeriod(budget, asOf, week, calendar)
        : (periods[budget.period] ??= budgetPeriod(budget, asOf, week, calendar));
    if (!period) return;
    const history = balances.get(projectId) ?? [];
    const end = before(history, next);
    const start = before(history, period.from);
    const prior = data.opening?.tracked.get(projectId) ?? 0;
    return { projectId, budget, ...period, used: prior + end[budget.basis] - start[budget.basis] };
  }
  for (const row of rows) {
    // Older work contributes to usage but needs no amounts or review keys.
    if (row.day >= chargeFrom)
      result.push(
        'billed' in row ? row : account(row, meter(row.projectId, row.day), decisions, calendar.dateKey),
      );
    if (row.method === 'running') continue;
    const history = balances.get(row.projectId) ?? [];
    const last = history.at(-1) ?? empty;
    const tracked = last.tracked + row.tracked,
      billable = last.billable + row.billable;
    if (last.day === row.day) history.pop();
    history.push({ day: row.day, tracked, billable });
    balances.set(row.projectId, history);
  }
  return {
    rows: result,
    meter,
    // Use the same gross prefix sums as the meter, including days before the
    // report window. A cap or a review changes the invoice, never the pace.
    usageByDay({ projectId, budget: { basis }, from }: Meter, asOf: number) {
      const history = balances.get(projectId) ?? [];
      const prior = before(history, from)[basis];
      return history
        .filter(({ day }) => day >= from && day <= asOf)
        .map((row) => ({ day: row.day, used: row[basis] - prior }));
    },
    dailyTracked,
    spans,
    calendar,
  };
}

// The same live window can serve several reports and automatic backups.
// Never replace its entries when loading a period outside that window.
export function historyEntries(
  store: Pick<Tracker, 'entriesBetween'>,
  data: Data,
  {
    first,
    visible,
    until,
    starts,
    visibleOnly = false,
  }: {
    first: number;
    visible: number;
    until: number;
    starts: ReadonlyMap<number, number>;
    visibleOnly?: boolean;
  },
) {
  if (data.since === undefined || first >= data.since) return data.entries;
  // Use a single end-time range when every project needs the same history.
  // Otherwise seek each project's earlier work from its own budget boundary.
  const shared =
    !visibleOnly &&
    starts.size === data.projects.length &&
    data.projects.every((p) => starts.get(p.id) === first);
  return store.entriesBetween(first, until, {
    omitNotes: true,
    prior: starts.size && !shared ? { through: visible, starts, visibleOnly } : undefined,
  });
}

// The epoch can fall partway through a local calendar day. The ledger
// counts days starting on or after the period boundary.
export function trackedStart(from: number, { dayStart, addDays }: Calendar) {
  const midnight = dayStart(from);
  return midnight < from ? addDays(midnight, 1) : from;
}

// Include work before the report when a week, quarter, custom or lifetime
// allowance can span its left edge. Database reads stay in the worker.
export function historyStart(
  data: Pick<Data, 'billing' | 'settings' | 'since'>,
  from: number,
  until: number,
  ranges?: HistoryRanges,
) {
  const { starts, tracked } = ranges ?? {};
  const calendar = calendarFor(data.billing?.zone);
  const week = weekHistory(data);
  const billed = new Set(data.billing?.locks?.map((lock) => lock.projectId));
  let first = from;
  const ending = new Map<number, number>();
  for (const {
    projectId,
    effective,
    terms: { budget },
  } of data.billing?.policies.toSorted((a, b) => b.effective.localeCompare(a.effective)) ?? []) {
    const end = ending.get(projectId) ?? until;
    const start = calendar.parse(effective);
    ending.set(projectId, start);
    if (!budget || end <= from) continue;
    const at = Math.max(from, start);
    if (at >= until) continue;
    const period = budgetPeriod(budget, at, week, calendar);
    if (period) {
      if (
        tracked &&
        budget.basis === 'tracked' &&
        !billed.has(projectId) &&
        period.from < from &&
        data.since !== undefined &&
        period.from < data.since
      ) {
        tracked.set(projectId, trackedStart(period.from, calendar));
        continue;
      }
      const since = calendar.dayStart(period.from);
      first = Math.min(first, since);
      if (starts && since < (starts.get(projectId) ?? from)) starts.set(projectId, since);
    }
  }
  return first;
}

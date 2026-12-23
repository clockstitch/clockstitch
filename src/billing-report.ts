import { chosenBilling, credit, indexPolicies, price, queryInterval, type Money } from './billing';
import { calendarFor, type Calendar } from './billing-calendar';
import { loadBilled } from './billing-locks';
import type { BillingQuery } from './billing-model';
import {
  completed,
  ledger,
  historyEntries,
  historyStart,
  billableHoursMs,
  locksBetween,
  type Charge,
  type HistoryStore,
  type HistoryRanges,
  type LedgerData,
  type LockChange,
  type Meter,
} from './ledger';
import { summary, type Data } from './model';
import { minute } from './duration';

export type { BillingQuery };
function blank() {
  return {
    tracked: 0,
    running: 0,
    billable: 0,
    eligible: 0,
    unpriced: 0,
    pending: 0,
    flagged: 0,
    capped: 0,
    excluded: 0,
    earnings: {} as Money,
    held: {} as Money,
  };
}
export type Totals = ReturnType<typeof blank>;
// A missing value means there was no charge. An override of zero minutes
// or a zero rate should still appear as an explicit zero on the graph.
type Contribution = { tracked: number; billable?: number; earnings: Money };
export type ChartPoint = Pick<Totals, 'tracked' | 'billable' | 'earnings'> & {
  byProject: Record<number, Contribution>;
};
// `change` is set when the entries behind the lock were edited afterwards.
export type BilledPeriod = { id: number; start: string; end: string; created: number; change?: LockChange };
export type ProjectSummary = Totals & {
  projectId: number;
  rates: { rate: number | null; currency: string }[];
  meter?: Meter;
  overages: Charge[];
  // The shared charge excludes running entries and manual overrides.
  daily?: Charge;
  continued: boolean;
  count: number;
  days: { day: number; billable: number; tracked: number }[];
  // Present once part of the period has been marked as billed, along with the
  // finished charges that have not.
  billed?: { periods: BilledPeriod[]; open: { count: number; billable: number; earnings: Money } };
};
export type BudgetPace = Meter & { days: { day: number; used: number }[] };
export type BillingReport = {
  at: number;
  from: number;
  until: number;
  elapsed: number;
  totals: Totals;
  projects: ProjectSummary[];
  trend: (ChartPoint & { month: number })[];
  week: (ChartPoint & { day: number })[];
  budgets: BudgetPace[];
  projection?: Money;
  missingFutureRate?: boolean;
  entries: Record<number, Charge>;
  // Present when billing uses another time zone than this computer. All other
  // days are midnights on this computer. These are the instants they stand for.
  zone?: { from: number; until: number; today: number };
};
function addChartTotals(t: Contribution, r: Charge) {
  t.tracked += r.tracked;
  if (completed(r)) t.billable = (t.billable ?? 0) + billableHoursMs(r);
  if (r.amount !== null) credit(t.earnings, r.currency, r.amount);
}
function add(t: Totals, r: Charge) {
  addChartTotals(t, r);
  if (r.method === 'running') t.running += r.tracked;
  t.eligible += r.eligible;
  if (r.status === 'capped') t.capped += r.over;
  if (r.status === 'exclude') t.excluded += r.over;
  if (r.status === 'pending') {
    if (r.basis === 'tracked') t.flagged += r.over;
    else {
      t.pending += r.over;
      if (r.rate !== null) credit(t.held, r.currency, price(r.billable, r.rate, r.currency) - r.amount!);
    }
  }
  if (r.amount === null) t.unpriced += r.eligible;
}

// Through today, use actual completed work. For the remaining calendar
// days, carry each project's gross daily pace forward under its dated
// rates. Pending and capped time never inflates the estimated revenue.
function forecast(
  data: Data,
  projects: ProjectSummary[],
  totals: Totals,
  now: number,
  until: number,
  { meter, calendar }: Pick<ReturnType<typeof ledger>, 'meter' | 'calendar'>,
) {
  const { addDays, dateKey, dayStart } = calendar;
  const earnings = { ...totals.earnings };
  let missingFutureRate = false;
  const elapsed = Number(dateKey(now).slice(-2));
  const policies = indexPolicies(data.billing);
  const archived = new Set(data.projects.filter((p) => p.archived).map((p) => p.id));
  const remaining = [];
  for (let day = addDays(dayStart(now), 1); day < until; day = addDays(day, 1))
    remaining.push({ day, date: dateKey(day) });
  for (const { projectId, billable, capped } of projects) {
    if ((!billable && !capped) || archived.has(projectId)) continue;
    const pace = (billable + capped) / elapsed;
    const future: { day: number; work: number }[] = [];
    const rates = new Map<string, { rate: number; currency: string; ms: number }>();
    for (const { day, date } of remaining) {
      const { billable: enabled, rate, currency } = policies.at(projectId, date);
      if (!enabled) continue;
      const allowance = meter(projectId, day);
      let ms = pace;
      if (allowance && allowance.budget.basis === 'billable' && allowance.budget.overage !== 'warn') {
        const used = future.reduce((sum, r) => sum + (r.day >= allowance.from ? r.work : 0), allowance.used);
        ms = Math.min(ms, Math.max(0, allowance.budget.minutes * minute - used));
      }
      future.push({ day, work: pace });
      if (rate === null) {
        if (ms > 0) missingFutureRate = true;
        continue;
      }
      const key = currency + rate;
      const item = rates.get(key) ?? { rate, currency, ms: 0 };
      item.ms += ms;
      rates.set(key, item);
    }
    for (const { currency, rate, ms } of rates.values())
      credit(earnings, currency, price(Math.round(ms), rate, currency));
  }
  return { projection: earnings, missingFutureRate };
}

type Purpose = 'report' | 'export' | 'tracking';
export function reportWindow(
  data: Pick<Data, 'settings' | 'billing' | 'since'>,
  query: BillingQuery,
  purpose: Purpose = 'report',
  ranges?: HistoryRanges,
) {
  const calendar = calendarFor(data.billing?.zone);
  const { from, until } = queryInterval(query, data.settings.sundayStart, calendar);
  // Only the on-screen monthly trend needs the preceding five months.
  const chargeFrom = purpose === 'report' && query.period === 'month' ? calendar.monthStart(from, -5) : from;
  return {
    from,
    until,
    chargeFrom,
    first: purpose === 'tracking' ? from : historyStart(data, chargeFrom, until, ranges),
  };
}
export function reportRows(data: LedgerData, query: BillingQuery, now: number, purpose: Purpose = 'report') {
  const { from, until, first, chargeFrom } = reportWindow(data, query, purpose);
  return { from, until, ...ledger(data, first, until, now, chargeFrom) };
}

// Hand dates to the window as its own midnights, so labels, charts and
// navigation keep working in any billing time zone.
export function localMeter<T extends Meter>(meter: T, { toLocal }: Calendar): T {
  return { ...meter, from: toLocal(meter.from), until: toLocal(meter.until) };
}
function localize(view: BillingReport, rows: Charge[], now: number, calendar: Calendar): BillingReport {
  const { toLocal } = calendar;
  const local = <T extends { day: number }>(item: T) => ({ ...item, day: toLocal(item.day) });
  // Reviews, entries and daily totals share these rows.
  for (const row of rows) row.day = toLocal(row.day);
  const { from, until } = view;
  return {
    ...view,
    from: toLocal(from),
    until: toLocal(until),
    zone: { from, until, today: toLocal(calendar.dayStart(now)) },
    trend: view.trend.map((point) => ({ ...point, month: toLocal(point.month) })),
    week: view.week.map(local),
    budgets: view.budgets.map((pace) => ({ ...localMeter(pace, calendar), days: pace.days.map(local) })),
    projects: view.projects.map((item) => ({
      ...item,
      ...(item.meter && { meter: localMeter(item.meter, calendar) }),
      days: item.days.map(local),
    })),
  };
}
// Projects never share rounding or a budget, so leaving some out cannot change
// the others.
export function chosen(data: LedgerData, { projects }: BillingQuery): LedgerData {
  if (!projects) return data;
  const ids = new Set(projects);
  const { billing, billed } = data;
  return {
    ...data,
    projects: data.projects.filter((p) => ids.has(p.id)),
    entries: data.entries.filter((e) => ids.has(e.projectId)),
    ...(billing && { billing: chosenBilling(billing, projects) }),
    ...(billed && { billed: { ...billed, charges: billed.charges.filter((c) => ids.has(c.projectId)) } }),
  };
}
export function report(all: LedgerData, query: BillingQuery, now: number): BillingReport {
  const data = chosen(all, query);
  const { from, until, rows, meter, usageByDay, calendar } = reportRows(data, query, now);
  const { addDays, monthStart, parse } = calendar;
  const { counts, elapsed } = summary(data.entries, from, until, now);
  const totals = blank();
  const byProject = new Map<number, ProjectSummary>();
  // Use local midnights, including days with no entries and 23/25-hour days.
  const week: BillingReport['week'] =
    query.period === 'week'
      ? Array.from({ length: 7 }, (_, i) => ({
          day: addDays(from, i),
          tracked: 0,
          billable: 0,
          earnings: {},
          byProject: {},
        }))
      : [];
  const byDay = new Map(week.map((d) => [d.day, d]));
  const trend: BillingReport['trend'] =
    query.period === 'month'
      ? Array.from({ length: 6 }, (_, i) => ({
          month: monthStart(from, i - 5),
          earnings: {},
          byProject: {},
          tracked: 0,
          billable: 0,
        }))
      : [];
  const entries: Record<number, Charge> = {};
  const asOf = Math.max(from, Math.min(until - 1, now));
  function summarize(projectId: number) {
    const project: ProjectSummary = {
      ...blank(),
      projectId,
      meter: meter(projectId, asOf),
      rates: [],
      overages: [],
      continued: false,
      count: counts.get(projectId) ?? 0,
      days: [],
    };
    byProject.set(projectId, project);
    return project;
  }
  const last = addDays(until, -1);
  const shown = new Set(data.billing?.locks && rows.map((r) => (r.day >= from ? r.billed : undefined)));
  for (const lock of data.billing?.locks ?? []) {
    if (parse(lock.start) > last || parse(lock.end) < from) continue;
    const change = data.billed?.changes?.get(lock.id);
    // Show a project whose billed work was removed or added on another day.
    if (!change && !shown.has(lock.id)) continue;
    const project = byProject.get(lock.projectId) ?? summarize(lock.projectId);
    project.billed ??= { periods: [], open: { count: 0, billable: 0, earnings: {} } };
    const { id, start, end, created } = lock;
    project.billed.periods.push({ id, start, end, created, ...(change && { change }) });
  }
  for (const r of rows) {
    const point = trend.findLast((t) => t.month <= r.day) ?? byDay.get(r.day);
    if (point) {
      addChartTotals(point, r);
      addChartTotals((point.byProject[r.projectId] ??= { tracked: 0, earnings: {} }), r);
    }
    if (r.day < from) continue;
    if (
      query.period === 'day' &&
      r.entryId !== undefined &&
      r.method !== 'nonbillable' &&
      r.method !== 'running'
    )
      entries[r.entryId] = r;
    const { projectId } = r;
    const project = byProject.get(projectId) ?? summarize(projectId);
    if (query.period === 'day' && r.method === 'daily') project.daily = r;
    if (r.method === 'continued') project.continued = true;
    if (r.over) project.overages.push(r);
    if (completed(r) && !project.rates.some((q) => q.rate === r.rate && q.currency === r.currency))
      project.rates.push({ rate: r.rate, currency: r.currency });
    let current = project.days.at(-1);
    if (!current || current.day !== r.day) {
      current = { day: r.day, billable: 0, tracked: 0 };
      project.days.push(current);
    }
    current.tracked += r.tracked;
    current.billable += billableHoursMs(r);
    add(project, r);
    add(totals, r);
    if (project.billed && r.billed === undefined && completed(r)) {
      const { open } = project.billed;
      open.count++;
      open.billable += billableHoursMs(r);
      if (r.amount !== null) credit(open.earnings, r.currency, r.amount);
    }
  }
  const projects = [...byProject.values()].sort((a, b) => b.tracked - a.tracked || a.projectId - b.projectId);
  // Include unused budgets without adding zero-hour projects to the report.
  const budgets: BudgetPace[] = [];
  if (query.period !== 'day') {
    const ids = new Set(data.billing?.policies.filter((p) => p.terms.budget).map((p) => p.projectId));
    for (const { id, archived } of data.projects) {
      if (!ids.has(id) || (archived && !byProject.has(id))) continue;
      const m = byProject.get(id)?.meter ?? meter(id, asOf);
      if (m) budgets.push({ ...m, days: usageByDay(m, asOf) });
    }
  }
  const projected =
    query.period === 'month' && from === monthStart(now)
      ? forecast(data, projects, totals, now, until, { meter, calendar })
      : undefined;
  const view: BillingReport = {
    at: now,
    from,
    until,
    totals,
    projects,
    trend,
    week,
    budgets,
    ...projected,
    entries,
    elapsed,
  };
  return calendar.zoned ? localize(view, rows, now, calendar) : view;
}
// Load a range of billing dates for marking work as billed. A charge that
// starts in the range can cover an entry that ends after it.
export function loadDates(store: HistoryStore, dates: { from: string; to: string }, now: number) {
  const data = store.current();
  const { addDays, dateKey, dayStart, parse } = calendarFor(data.billing?.zone);
  if (dates.from > dates.to || dates.to > dateKey(now)) throw Error('Choose dates through today.');
  const from = parse(dates.from),
    until = addDays(parse(dates.to), 1);
  const load = (through: number) => {
    const starts = new Map<number, number>();
    const first = historyStart(data, from, through, { starts });
    const entries = historyEntries(store, data, { first, visible: from, until: through, starts });
    return { first, entries };
  };
  let through = until;
  let { first, entries } = load(through);
  for (const { start, end } of entries)
    if (end !== null && start < until && end > through) through = addDays(dayStart(end - 1), 1);
  if (through > until) ({ first, entries } = load(through));
  const loaded: LedgerData = { ...data, entries };
  const billed = loadBilled(store, loaded, first, through, now);
  return { from, until, through, data: { ...loaded, billed } };
}
export function loadPeriod(
  store: HistoryStore,
  query: BillingQuery,
  purpose: Purpose = 'report',
  now = Date.now(),
): LedgerData {
  const data = store.current();
  const period = chosen(loadEntries(store, data, query, purpose), query);
  if (purpose === 'tracking' || !data.billing?.locks) return period;
  const { from, until, first } = reportWindow(period, query, purpose);
  return { ...period, billed: loadBilled(store, period, first, until, now, { from, until }) };
}
function loadEntries(store: HistoryStore, data: Data, query: BillingQuery, purpose: Purpose): LedgerData {
  const starts = new Map<number, number>();
  const tracked = query.period === 'day' && store.trackedUsage ? new Map<number, number>() : undefined;
  // Only the chosen projects need earlier work for their budgets.
  const billing = chosenBilling(data.billing, query.projects);
  const { first, until, chargeFrom } = reportWindow({ ...data, billing }, query, purpose, {
    starts,
    tracked,
  });
  let entries = historyEntries(store, data, {
    first,
    visible: chargeFrom,
    until,
    starts,
    // A project can still have billed charges after its entries were deleted.
    visibleOnly:
      (query.period === 'day' || purpose === 'export') &&
      !locksBetween(data.billing, chargeFrom, until).length,
  });
  // Day reports never plot earlier days. Bring forward only the elapsed
  // time of projects visible today. Week and month charts need daily detail.
  if (tracked?.size && store.trackedUsage) {
    if (entries === data.entries)
      entries = entries.filter((e) => e.start < until && (e.end === null || e.end > first));
    const ranges = new Map<number, number>();
    for (const e of entries) {
      const since = tracked.get(e.projectId);
      if (since !== undefined && (e.end === null || e.end > chargeFrom)) ranges.set(e.projectId, since);
    }
    if (ranges.size)
      return {
        ...data,
        entries,
        opening: { day: chargeFrom, tracked: store.trackedUsage(ranges, chargeFrom) },
      };
  }
  return { ...data, entries };
}

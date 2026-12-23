import { hour, indexPolicies, rounded, budgetPeriod, hasBillableProject, weekHistory } from './billing';
import { calendarFor } from './billing-calendar';
import { loadBilled } from './billing-locks';
import type { BillingChange, Rounding } from './billing-model';
import { type Meter, type HistoryStore, ledger, historyEntries, trackedStart } from './ledger';
import { minute } from './duration';
import { span } from './time-format';

export type LiveMeter = Meter & {
  startPeriod?: boolean;
  // The billing date an overnight charge belongs to.
  startDate?: string;
  // Set when billing uses another time zone than this computer. `from` and
  // `until` are then midnights here, and these are the actual instants.
  instants?: { from: number; until: number };
  allowanceSince?: string;
  active?: { id: number; since: number; prior: number; rounding?: Rounding; group: number };
};
export type Alert = { projectId: number; key: string; message: string; desktop: boolean };
export type AlertPermission = 'first-use' | 'allowed' | 'disabled' | 'quiet' | 'unknown';
export type AlertDelivery = 'disabled' | 'quiet' | 'sent' | 'unavailable' | 'unconfirmed';
export type BudgetUpdate = {
  revision: number;
  day: number;
  meters: LiveMeter[];
  alerts: Alert[];
  failed?: boolean;
  desktopUnavailable?: boolean;
};

// The worker computes completed usage once after a write or a date change.
// Both windows and the notification scheduler can then advance the open
// portion of the timer without another database read.
export function loadMeters(store: HistoryStore, now: number) {
  const data = store.current();
  const calendar = calendarFor(data.billing?.zone);
  const { addDays, dateKey, dayStart, toLocal } = calendar;
  const week = weekHistory(data);
  const policies = indexPolicies(data.billing);
  // A timer edited to start inside billed work only counts from its end.
  const billed = new Map<number, number>();
  for (const { projectId, until } of data.billing?.locks ?? [])
    billed.set(projectId, Math.max(until, billed.get(projectId) ?? 0));
  const day = dayStart(now),
    until = addDays(day, 1);
  const today = dateKey(day);
  const meters: LiveMeter[] = [];
  const active = new Map<number, LiveMeter>();
  const carried = new Set<number>();
  const overnight = new Set<number>();
  const running = new Map(
    data.entries
      .filter((e) => e.end === null)
      .map((e) => [e.projectId, { ...e, start: Math.max(e.start, billed.get(e.projectId) ?? 0) }]),
  );
  const billingEnabled = [...running.values()].some((e) => e.start < day) && hasBillableProject(data, day);
  const starts = new Map<number, number>();
  const tracked = new Map<number, number>();
  let first = day;
  function include(id: number, from: number) {
    const since = dayStart(from);
    first = Math.min(first, since);
    if (since < (starts.get(id) ?? day)) starts.set(id, since);
  }
  for (const p of data.projects) {
    if (p.archived || !policies.history(p.id).length) continue;
    // Entry rounding keeps charging the start date even after a reset.
    // Show its own meter alongside the fresh period until the timer stops.
    const entry = running.get(p.id);
    if (billingEnabled && entry && entry.start < day) {
      const origin = policies.at(p.id, dateKey(entry.start));
      if (origin.rounding.scope === 'entry' && origin.budget?.basis === 'billable') {
        const previous = budgetPeriod(origin.budget, entry.start, week, calendar);
        if (previous && previous.until <= day) {
          overnight.add(p.id);
          include(p.id, previous.from);
        }
      }
    }
    const { budget } = policies.at(p.id, today);
    if (!budget) continue;
    const period = budgetPeriod(budget, day, week, calendar);
    if (!period) continue;
    active.set(p.id, { projectId: p.id, budget, ...period, used: 0 });
    if (entry && entry.start < day && budget.basis === 'billable') carried.add(p.id);
    // Tracked allowances need only elapsed time. Keep short periods in the
    // live window and preserve both periods for overnight billable timers.
    if (
      budget.basis === 'tracked' &&
      !billed.has(p.id) &&
      store.trackedUsage &&
      data.since !== undefined &&
      period.from < data.since &&
      !overnight.has(p.id)
    ) {
      tracked.set(p.id, trackedStart(period.from, calendar));
    } else include(p.id, period.from);
  }
  if (!active.size && !overnight.size) return meters;
  const totals = tracked.size ? store.trackedUsage!(tracked, until) : undefined;
  const entries =
    tracked.size === active.size && !overnight.size
      ? []
      : historyEntries(store, data, { first, visible: day, until, starts }).filter(
          (e) => (active.has(e.projectId) && !tracked.has(e.projectId)) || overnight.has(e.projectId),
        );
  // Billed work counts toward a budget exactly as it was billed.
  const source = { ...data, entries, billed: loadBilled(store, { ...data, entries }, first, until, now) };
  // Count a timer's time from before billed work as finished.
  const finished = entries.map((e) => {
    const end = Math.min(now, billed.get(e.projectId) ?? 0);
    return e.end === null && end > e.start ? { ...e, end } : e;
  });
  const closed = ledger({ ...source, entries: finished }, first, until, now, Infinity);
  // For an overnight daily timer, include its earlier days' increments
  // in this period. They may share a rounding group with other sessions.
  const throughYesterday = carried.size
    ? ledger(
        {
          ...source,
          entries: entries
            .filter((e) => carried.has(e.projectId))
            .map((e) => (e.end === null ? { ...e, end: day } : e)),
        },
        first,
        until,
        now,
        Infinity,
      )
    : closed;
  for (const [id, meter] of active) {
    meter.used = totals?.get(id) ?? closed.meter(id, day)!.used;
    meters.push(meter);
    const entry = running.get(id);
    if (!entry) continue;
    const { start } = entry;
    const timer = { id: entry.id, since: Math.max(meter.from, start), prior: 0, group: 0 };
    if (meter.budget.basis === 'tracked') {
      meter.active = timer;
      continue;
    }
    const initial = policies.at(id, dateKey(start));
    if (initial.billable && initial.rounding.scope === 'entry') {
      if (start >= meter.from) meter.active = { ...timer, rounding: initial.rounding };
      continue;
    }
    const { rounding } = policies.at(id, today);
    meter.active = {
      ...timer,
      since: Math.max(day, start),
      prior: start < day ? throughYesterday.meter(id, day)!.used - meter.used : 0,
      group: closed.dailyTracked(id, day),
      rounding,
    };
  }
  for (const id of overnight) {
    const entry = running.get(id)!;
    const { rounding } = policies.at(id, dateKey(entry.start));
    meters.push({
      ...closed.meter(id, entry.start)!,
      startPeriod: true,
      active: { id: entry.id, since: entry.start, prior: 0, group: 0, rounding },
    });
  }
  for (const meter of meters) {
    const date = meter.startPeriod ? dateKey(meter.active!.since) : today;
    const history = policies.history(meter.projectId).filter((p) => p.effective <= date);
    meter.allowanceSince = allowanceStart(history, meter.budget.minutes);
    if (meter.startPeriod) meter.startDate = date;
    if (calendar.zoned) {
      const { from, until } = meter;
      Object.assign(meter, { from: toLocal(from), until: toLocal(until), instants: { from, until } });
    }
  }
  return meters;
}

// A planned return to a previous allowance must have a fresh set of
// crossings. Consecutive rate or channel changes keep the same history.
export function allowanceStart(history: BillingChange[], minutes: number) {
  let since: string | undefined;
  for (const row of history.toSorted((a, b) => b.effective.localeCompare(a.effective))) {
    if (row.terms.budget?.minutes !== minutes) return since;
    since = row.effective;
  }
  // Extending the original terms backwards does not create a new limit.
  return undefined;
}

export function usage(meter: LiveMeter, now: number) {
  const { budget, active } = meter;
  const limit = budget.minutes * minute;
  let used = meter.used,
    next = 0;
  if (active) {
    const ms = Math.max(0, now - active.since);
    const { group, rounding } = active;
    used += active.prior + (rounding ? rounded(group + ms, rounding) - rounded(group, rounding) : ms);
    if (rounding && rounding.mode !== 'off') next = rounding.increment * minute;
  }
  const remaining = limit - used;
  // A timer callback normally arrives a few milliseconds after the limit.
  // Present the reached second before announcing the first overage. Never
  // adjust recorded time, saved work or a jump from a rounding increment.
  const alertRemaining =
    active && !next && remaining < 0 && remaining > -1000 && budget.thresholds.includes(100) ? 0 : remaining;
  // Multiply first so 20.5 / 20 shows 102.5% and a usage just below a
  // threshold never appears to have crossed it.
  const percent = Math.floor((used * 1000) / limit) / 10;
  const warning = remaining >= 0 && next > remaining;
  const threshold = budget.thresholds.some((t) => used * 100 >= t * limit);
  return {
    limit,
    used,
    remaining,
    alertRemaining,
    percent,
    warning,
    next,
    attention: threshold || remaining <= 0 || warning,
  };
}

// Wake at the next crossing even for short budgets. The main process
// still checks for a day/clock change at least every five seconds.
export function nextBudgetCheck(meters: LiveMeter[], now: number) {
  let delay = Infinity;
  for (const meter of meters) {
    const { active, budget } = meter;
    if (!active) continue;
    const { limit, used, remaining, next } = usage(meter, now);
    if (remaining < 0) continue;
    if (active.rounding && next) {
      const elapsed = active.group + Math.max(0, now - active.since);
      const mode = active.rounding.mode;
      // Rounding up advances one millisecond after a boundary. Nearest
      // advances on the halfway point, and down on a full increment.
      const offset = mode === 'up' ? 1 : mode === 'nearest' ? next / 2 : next;
      delay = Math.min(delay, rounded(elapsed, active.rounding) + offset - elapsed);
    } else {
      for (const point of budget.thresholds) {
        const distance = (limit * point) / 100 - used;
        if (distance > 0) delay = Math.min(delay, distance);
      }
      if (remaining > 0) delay = Math.min(delay, remaining + 1);
    }
  }
  return delay;
}

export function budgetAlertPrefix({
  projectId,
  budget,
  allowanceSince,
  ...meter
}: Pick<LiveMeter, 'projectId' | 'from' | 'until' | 'instants' | 'budget' | 'allowanceSince'>) {
  const { from, until } = meter.instants ?? meter;
  return (
    [projectId, budget.period, from, until, budget.basis, budget.minutes, allowanceSince].join(':') + ':'
  );
}

export function budgetAlerts(meter: LiveMeter, now: number): Alert[] {
  const { projectId, budget, active } = meter;
  const { limit, used, alertRemaining: remaining, warning, next } = usage(meter, now);
  // A new allowance has its own crossings. Changing only the price,
  // notification channel or overage decision must not replay them.
  const prefix = budgetAlertPrefix(meter);
  const label =
    (meter.startPeriod ? 'Start date ' + meter.startDate + ' · ' : '') +
    (active && budget.basis === 'billable' ? 'If stopped now, ' : '');
  const progress = alertTime(used) + ' of ' + budgetTime(limit) + ' ' + budget.basis;
  const alerts: Alert[] = [];
  for (const t of [...budget.thresholds].sort((a, b) => a - b)) {
    if (used * 100 >= limit * t)
      alerts.push({
        projectId,
        desktop: budget.desktop,
        key: prefix + t,
        message:
          label +
          progress +
          ' · ' +
          (remaining <= 0 ? 'Limit reached' : t + '% threshold · ' + alertTime(remaining, true) + ' left'),
      });
  }
  if (budget.thresholds.length && warning && remaining > 0)
    alerts.push({
      projectId,
      desktop: budget.desktop,
      key: prefix + 'step',
      message:
        alertTime(remaining, true) +
        ' billable remaining. The next ' +
        budgetTime(next) +
        ' increment will go over budget.',
    });
  if (remaining < 0)
    alerts.push({
      projectId,
      desktop: budget.desktop,
      key: prefix + 'over',
      message: label + progress + ' · ' + alertTime(-remaining) + ' over budget',
    });
  return alerts;
}

// Claim all crossed thresholds, but show only the most useful message when
// a single edit or an import jumps across more than one.
export function claimAlerts(
  meters: LiveMeter[],
  now: number,
  seen: Set<string>,
  claim: (keys: string[]) => string[],
) {
  const candidates = meters.flatMap((m) => budgetAlerts(m, now)).filter((r) => !seen.has(r.key));
  if (!candidates.length) return [];
  const keys = candidates.map((r) => r.key);
  const fresh = new Set(claim(keys));
  const chosen = new Map<number, Alert>();
  for (const candidate of candidates) {
    seen.add(candidate.key);
    if (fresh.has(candidate.key)) chosen.set(candidate.projectId, candidate);
  }
  return [...chosen.values()];
}
export function thresholdTime(ms: number) {
  const seconds = (ms % minute) / 1000;
  if (!seconds) return budgetTime(ms);
  return (ms >= minute ? budgetTime(ms) + ' ' : '') + seconds + 's';
}
function alertTime(ms: number, remaining = false) {
  if (ms > 0 && ms < 1000) return '< 1s';
  return thresholdTime((remaining ? Math.ceil : Math.floor)(ms / 1000) * 1000);
}
export function budgetTime(ms: number) {
  if (ms > 0 && ms < 1000) return '< 1s';
  if (ms >= 1000 && ms < minute) return Math.floor(ms / 1000) + 's';
  if (ms < hour) return Math.floor(ms / minute) + ' min';
  return span(ms).replace(' 00m', '');
}

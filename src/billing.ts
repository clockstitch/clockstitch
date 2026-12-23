import {
  exact,
  initialTerms,
  type BillingData,
  type BillingQuery,
  type BillingTerms,
  type Budget,
  type Rounding,
} from './billing-model';
import {
  budgetWeek,
  calendarFor,
  dateKey,
  localCalendar,
  monthStart,
  type Calendar,
  type WeekStart,
} from './billing-calendar';
import type { Data } from './model';
import { minute } from './duration';

export { dateKey, monthStart };
export const hour = 60 * minute;
export type Period = 'day' | 'week' | 'month';
export function interval(t: number, period: Period, sunday = false, calendar: Calendar = localCalendar) {
  const { addDays, dayStart, monthStart, weekStart } = calendar;
  const from = period === 'day' ? dayStart(t) : period === 'week' ? weekStart(t, sunday) : monthStart(t);
  return { from, until: period === 'month' ? monthStart(from, 1) : addDays(from, period === 'day' ? 1 : 7) };
}
export type ReportPeriod = BillingQuery['period'];
// Custom dates are billing dates. Other periods contain a date from this computer.
export function queryInterval(query: BillingQuery, sunday: boolean, calendar: Calendar) {
  if (query.period !== 'custom')
    return interval(calendar.fromLocal(query.day), query.period, sunday, calendar);
  return { from: calendar.parse(query.from), until: calendar.addDays(calendar.parse(query.to), 1) };
}
export function chosenBilling<T extends BillingData | undefined>(billing: T, projects?: number[]): T {
  if (!billing || !projects) return billing;
  const ids = new Set(projects);
  const chosen = ({ projectId }: { projectId: number }) => ids.has(projectId);
  const { policies, reviews, locks } = billing;
  return {
    ...billing,
    policies: policies.filter(chosen),
    reviews: reviews.filter(chosen),
    ...(locks && { locks: locks.filter(chosen) }),
  };
}
// Reports follow the current display setting. Weekly budgets follow the dated
// history, or the same setting while it has never changed.
export const weekHistory = ({ billing, settings }: Pick<Data, 'billing' | 'settings'>): WeekStart =>
  billing?.weeks ?? settings.sundayStart;
export function budgetPeriod(b: Budget, t: number, week: WeekStart, calendar: Calendar = localCalendar) {
  const { addDays, monthStart, parse } = calendar;
  switch (b.period) {
    case 'lifetime':
      return { from: 0, until: Infinity };
    case 'custom': {
      const from = parse(b.start!),
        until = addDays(parse(b.end!), 1);
      return from <= t && t < until ? { from, until } : undefined;
    }
    case 'quarter': {
      const month = Number(calendar.dateKey(t).slice(5, 7)) - 1;
      const from = monthStart(t, -(month % 3));
      return { from, until: monthStart(from, 3) };
    }
    case 'week':
      return budgetWeek(t, week, calendar);
    default:
      return interval(t, b.period, false, calendar);
  }
}
// The date used for effective terms, whatever this computer's time zone is.
export const billingDate = (data: BillingData | undefined, t: number) => calendarFor(data?.zone).dateKey(t);

function effective<T extends { effective: string }>(rows: T[] | undefined, day: string) {
  let match: T | undefined;
  for (const r of rows ?? []) if (r.effective <= day && (!match || r.effective > match.effective)) match = r;
  return match;
}
export function defaultAt(data: BillingData | undefined, day: string): Rounding {
  return effective(data?.defaults, day)?.rounding ?? exact;
}
// Whether this time, or only another part of its billing dates, has been
// marked as billed.
export function billedDuring(
  billing: BillingData | undefined,
  projectId: number,
  from: number,
  until: number,
): 'time' | 'day' | undefined {
  const locks = billing?.locks?.filter((lock) => lock.projectId === projectId) ?? [];
  if (!locks.length) return;
  if (locks.some((lock) => lock.from < until && lock.until > from)) return 'time';
  const { dayStart, addDays } = calendarFor(billing!.zone);
  const first = dayStart(from),
    last = addDays(dayStart(Math.max(from, until - 1)), 1);
  return locks.some((lock) => lock.from < last && lock.until > first) ? 'day' : undefined;
}
// Automatic changes must not touch billed work, a finished budget period or one
// with overage decisions.
export function openToRoutine(
  data: Pick<Data, 'billing' | 'settings'>,
  projectId: number,
  t: number,
  now: number,
) {
  const { billing } = data;
  if (!billing) return true;
  const calendar = calendarFor(billing.zone);
  const { dateKey, dayStart, addDays } = calendar;
  const day = dayStart(t);
  if (billedDuring(billing, projectId, day, addDays(day, 1))) return false;
  const { budget } = policyAt(billing, projectId, dateKey(day));
  const period = budget ? budgetPeriod(budget, day, weekHistory(data), calendar) : undefined;
  if (!period) return true;
  if (period.until <= dayStart(now)) return false;
  const prefix =
    budget!.period === 'lifetime'
      ? 'lifetime|lifetime|'
      : dateKey(period.from) + '|' + dateKey(period.until) + '|';
  return !billing.reviews.some((r) => r.projectId === projectId && r.key.startsWith(prefix));
}
// Project settings have effective dates. A previous rate, an archived project
// or a tracked-hour budget alone should not switch on billing throughout the app.
export function hasBillableProject(data: Pick<Data, 'projects' | 'billing'>, now: number) {
  if (!data.billing?.policies.length) return false;
  const today = billingDate(data.billing, now);
  const current = new Map<number, BillingData['policies'][number]>();
  for (const rule of data.billing.policies) {
    if (rule.effective <= today && rule.effective > (current.get(rule.projectId)?.effective ?? ''))
      current.set(rule.projectId, rule);
  }
  return data.projects.some((p) => !p.archived && current.get(p.id)?.terms.billable);
}

// Reports and exports decide from the dates they cover, so archiving a project
// or ending its billing never hides what it charged before.
export function hasBillingBetween({ billing }: Pick<Data, 'billing'>, from: string, to: string) {
  if (!billing) return false;
  if (billing.locks?.some((lock) => lock.start <= to && lock.end >= from)) return true;
  const last = new Map<number, BillingData['policies'][number]>();
  for (const rule of billing.policies.toSorted((a, b) => a.effective.localeCompare(b.effective))) {
    if (rule.effective > to) break;
    if (rule.effective > from && last.get(rule.projectId)?.terms.billable) return true;
    last.set(rule.projectId, rule);
  }
  return [...last.values()].some((rule) => rule.terms.billable);
}
export function hasBillingIn({ billing, settings }: Pick<Data, 'billing' | 'settings'>, query: BillingQuery) {
  const { from, until } = queryInterval(query, settings.sundayStart, localCalendar);
  return hasBillingBetween(
    { billing: chosenBilling(billing, query.projects) },
    dateKey(from),
    dateKey(until - 1),
  );
}

export function termsAt(data: BillingData | undefined, projectId: number, day: string): BillingTerms {
  return (
    effective(
      data?.policies.filter((p) => p.projectId === projectId),
      day,
    )?.terms ?? initialTerms
  );
}
function resolvePolicy(terms: BillingTerms, data: BillingData | undefined, day: string) {
  return { ...terms, rounding: terms.rounding ?? defaultAt(data, day) };
}
export function policyAt(data: BillingData | undefined, projectId: number, day: string) {
  return resolvePolicy(termsAt(data, projectId, day), data, day);
}

function effectiveSorted<T extends { effective: string }>(rows: T[] | undefined, day: string) {
  if (!rows?.length) return undefined;
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].effective <= day) low = mid + 1;
    else high = mid;
  }
  return rows[low - 1];
}

// Keep this index local to a calculation. A single report can resolve
// thousands of dates against the same set of project policies.
export function indexPolicies(data: BillingData | undefined) {
  const byProject = new Map<number, BillingData['policies']>();
  for (const rule of data?.policies ?? []) {
    const changes = byProject.get(rule.projectId) ?? [];
    changes.push(rule);
    byProject.set(rule.projectId, changes);
  }
  for (const changes of byProject.values()) changes.sort((a, b) => a.effective.localeCompare(b.effective));
  const defaults = data?.defaults.toSorted((a, b) => a.effective.localeCompare(b.effective));
  const history = (id: number) => byProject.get(id) ?? [];
  // An explicit rounding rule is independent of the date. Inherited
  // rounding can change on any effective date in the default history.
  const resolved = new Map<BillingTerms, ReturnType<typeof resolvePolicy>>();
  return {
    history,
    at(id: number, day: string) {
      const terms = effectiveSorted(byProject.get(id), day)?.terms ?? initialTerms;
      if (!terms.rounding && defaults?.length)
        return { ...terms, rounding: effectiveSorted(defaults, day)?.rounding ?? exact };
      let policy = resolved.get(terms);
      if (!policy) {
        policy = { ...terms, rounding: terms.rounding ?? exact };
        resolved.set(terms, policy);
      }
      return policy;
    },
  };
}
export function rounded(ms: number, rounding: Rounding) {
  if (rounding.mode === 'off') return ms;
  const step = rounding.increment * minute;
  const round = rounding.mode === 'nearest' ? Math.round : rounding.mode === 'up' ? Math.ceil : Math.floor;
  return round(ms / step) * step;
}

const digits = new Map<string, number>();
export function currencyDigits(currency: string) {
  if (!digits.has(currency)) {
    digits.set(
      currency,
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits!,
    );
  }
  return digits.get(currency)!;
}
// Use the currency's actual minor unit. Round once per billing row so the
// amount on each CSV line adds up to the amount in any longer report.
export function price(ms: number, rate: number, currency: string) {
  const numerator = BigInt(ms) * BigInt(Math.round(rate * 10000)) * 10n ** BigInt(currencyDigits(currency));
  const denominator = BigInt(hour * 10000);
  const amount = Number((numerator + denominator / 2n) / denominator);
  if (!Number.isSafeInteger(amount)) throw Error('Amount exceeds the supported range.');
  return amount;
}
export type Money = Record<string, number>;
export function credit(amounts: Money, currency: string, amount: number) {
  const total = (amounts[currency] ?? 0) + amount;
  if (!Number.isSafeInteger(total)) throw Error('Amount exceeds the supported range.');
  amounts[currency] = total;
}

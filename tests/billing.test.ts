import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { schema } from '../src/validation';
import { dayStart, addDays, type Data, type Entry, type State, type Project } from '../src/model';
import { initialTerms, emptyBilling, exact, type BillingTerms, type Budget } from '../src/billing-model';
import {
  hasBillableProject,
  dateKey,
  budgetPeriod,
  monthStart,
  policyAt,
  price,
  credit,
  rounded,
  hour,
} from '../src/billing';
import { minute } from '../src/duration';
import { historyStart, ledger } from '../src/ledger';
import { report, reportRows, loadPeriod, type BillingQuery } from '../src/billing-report';
import { billingCsv, reportCsv, reportCsvBlocks } from '../src/billing-csv';
import {
  budgetAlerts,
  budgetTime,
  claimAlerts,
  loadMeters,
  nextBudgetCheck,
  usage,
  type BudgetUpdate,
} from '../src/budget';
import { BudgetMonitor } from '../src/budget-monitor';

const day = new Date(2026, 11, 14).getTime();
const now = day + 22 * hour;
const earlier = addDays(day, -1);
const month: BillingQuery = { day, period: 'month' };
const rule = { mode: 'up', scope: 'entry', increment: 30 } as const;
const allowance: Budget = {
  basis: 'billable',
  minutes: 1200,
  overage: 'review',
  period: 'month',
  thresholds: [90, 80, 100],
  desktop: false,
};
const terms: BillingTerms = { ...initialTerms, billable: true, rate: 100, rounding: rule, budget: allowance };
const project = (id = 1): Project => ({
  id,
  name: 'Project ' + id,
  color: 0,
  icon: 0,
  pinned: false,
  archived: false,
});
const policy = (terms: BillingTerms, projectId = 1, effective = '2025-01-01') => ({
  projectId,
  effective,
  terms,
});
const entry = (start: number, minutes: number, id = 1, projectId = 1): Entry => ({
  id,
  projectId,
  start,
  end: start + minutes * minute,
  note: 'Private details',
});
const fixture = (entries: Entry[], values: Partial<BillingTerms> = {}): Data => ({
  settings: { seconds: true, sundayStart: false, shortcuts: false },
  projects: [project()],
  entries,
  billing: { ...emptyBilling, policies: [policy({ ...terms, ...values })] },
});
const calls = [
  entry(day, 19 * 60),
  ...[1, 2, 3].map((i) => entry(day + 19 * hour + i * 10 * minute, 6, i + 1)),
];
const csv = (d: Data, q = month, hidden = false): Record<string, string>[] =>
  parse(billingCsv(d, q, now, hidden), { bom: true, columns: true });

test('round exact intervals once, including halfway, hidden seconds, custom steps and zero', () => {
  for (const increment of [1, 5, 6, 10, 15, 30, 60, 77, 1440]) {
    const step = increment * minute;
    for (const mode of ['up', 'nearest', 'down', 'off'] as const) {
      const rounding = { ...rule, increment, mode };
      assert.equal(rounded(0, rounding), 0);
      assert.equal(rounded(step * 2, rounding), step * 2);
      assert.equal(rounded(step / 2, rounding), mode === 'off' ? step / 2 : mode === 'down' ? 0 : step);
      assert.equal(rounded(step / 2 - 1, rounding), mode === 'off' ? step / 2 - 1 : mode === 'up' ? step : 0);
      assert.equal(rounded(step + 1, rounding), mode === 'up' ? step * 2 : mode === 'off' ? step + 1 : step);
    }
  }
  assert.equal(rounded(6 * minute, { ...rule, mode: 'nearest', increment: 10 }), 10 * minute);
  assert.equal(rounded(5 * minute, { ...rule, mode: 'down' }), 0);
  assert.equal(rounded(5 * minute, rule), 30 * minute);
  assert.equal(price(hour / 2, 0.01, 'USD'), 1);
  assert.equal(price(hour / 2, 125, 'JPY'), 63);
  assert.equal(price(hour, 10.1234, 'KWD'), 10123);
  assert.throws(() => price(Number.MAX_SAFE_INTEGER, 1000000, 'USD'), /range/);
  assert.throws(() => credit({ USD: Number.MAX_SAFE_INTEGER }, 'USD', 1), /range/);
  assert.deepEqual(policyAt(undefined, 1, dateKey(day)), { ...initialTerms, rounding: exact });
});

test('project days, individual calls, manual exceptions and weekly rollup', () => {
  const pieces = [entry(day, 5), entry(day + hour, 6, 2), entry(day + 2 * hour, 15, 3)];
  const data = fixture(pieces);
  assert.equal(report(data, month, now).totals.billable, 90 * minute);
  data.billing!.policies[0].terms.rounding = null;
  data.billing!.defaults = [{ effective: '2026-12-01', rounding: { ...rule, scope: 'day' } }];
  const result = report(data, { day, period: 'day' }, now);
  assert.equal(result.totals.tracked, 26 * minute);
  assert.equal(result.totals.billable, 30 * minute);
  assert.deepEqual(result.entries, {});
  assert.equal(result.projects[0].daily?.groupSize, 3);
  assert.equal(result.projects[0].daily?.tracked, 26 * minute);
  pieces[0].billableMinutes = 45;
  pieces[1].billableMinutes = 0;
  const manual = report(data, { day, period: 'day' }, now);
  assert.equal(manual.totals.billable, 75 * minute);
  assert.equal(manual.projects[0].daily?.groupSize, 1);
  assert.equal(manual.projects[0].daily?.tracked, 15 * minute);
  assert.equal(manual.projects[0].daily?.billable, 30 * minute);
  assert.equal(manual.entries[1].method, 'override');
  assert.equal(manual.entries[2].tracked, 6 * minute);
  assert.equal(manual.entries[2].billable, 0);
  data.entries.push(entry(addDays(day, 1), 1, 4));
  const week = report(data, { day, period: 'week' }, addDays(now, 1));
  assert.equal(week.totals.billable, 105 * minute);
  assert.deepEqual(
    week.projects[0].days.map((d) => d.billable),
    [75 * minute, 30 * minute],
  );
  assert.deepEqual(week.totals.earnings, { USD: 17500 });
});

test('weekly bars agree with daily reports across midnight, overrides, holds, caps and local week starts', () => {
  const tomorrow = addDays(day, 1);
  const stamped = tomorrow + 4 * hour;
  const data = fixture(
    [
      entry(tomorrow - 5 * minute, 10),
      entry(tomorrow + hour, 31, 2),
      entry(day, 5, 3, 2),
      entry(day + hour, 6, 4, 2),
      { ...entry(day + 2 * hour, 15, 5, 2), billableMinutes: 0 },
      { ...entry(stamped - 4 * minute, 1, 6, 2), end: null },
    ],
    { budget: { ...allowance, minutes: 45, overage: 'cap' } },
  );
  data.projects.push(project(2));
  data.billing!.policies.push(
    policy(
      {
        ...terms,
        currency: 'EUR',
        rounding: { ...rule, scope: 'day' },
        budget: { ...allowance, minutes: 15 },
      },
      2,
    ),
  );
  for (const sunday of [false, true]) {
    data.settings.sundayStart = sunday;
    const { week, totals } = report(data, { day, period: 'week' }, stamped);
    assert.equal(week.length, 7);
    assert.equal(week[0].day, sunday ? earlier : day);
    assert.deepEqual(week[Number(sunday)], {
      day,
      tracked: 31 * minute,
      billable: hour,
      earnings: { USD: 5000, EUR: 2500 },
      byProject: {
        1: { tracked: 5 * minute, billable: 30 * minute, earnings: { USD: 5000 } },
        2: { tracked: 26 * minute, billable: 30 * minute, earnings: { EUR: 2500 } },
      },
    });
    assert.deepEqual(week[Number(sunday) + 1], {
      day: tomorrow,
      tracked: 40 * minute,
      billable: 15 * minute,
      earnings: { USD: 2500 },
      byProject: {
        1: { tracked: 36 * minute, billable: 15 * minute, earnings: { USD: 2500 } },
        2: { tracked: 4 * minute, earnings: {} },
      },
    });
    assert.deepEqual(totals.earnings, { USD: 7500, EUR: 2500 });
    assert.equal(totals.pending, 15 * minute);
    assert.equal(totals.capped, 45 * minute);
    for (const [index, point] of week.entries()) {
      assert.equal(point.day, addDays(week[0].day, index));
      const daily = report(data, { day: point.day, period: 'day' }, stamped);
      const { tracked, billable, earnings } = daily.totals;
      const { byProject, ...dayTotals } = point;
      assert.deepEqual(dayTotals, { day: point.day, tracked, billable, earnings });
      assert.equal(Object.keys(byProject).length, daily.projects.length);
      for (const row of daily.projects) {
        const item = byProject[row.projectId];
        assert.equal(item.tracked, row.tracked);
        assert.equal(item.billable ?? 0, row.billable);
        assert.deepEqual(item.earnings, row.earnings);
      }
    }
  }
  assert.deepEqual(report(data, month, stamped).week, []);
});

test('entries minutes apart on opposite sides of local midnight stay on separate days', () => {
  const midnight = new Date(2026, 11, 15).getTime();
  const data = fixture([entry(midnight - 7 * minute, 5), entry(midnight + minute, 3, 2)], {
    budget: null,
    rounding: exact,
  });
  const { week } = report(data, { day: midnight, period: 'week' }, addDays(midnight, 1));
  assert.equal(week[0].billable, 5 * minute);
  assert.equal(week[1].billable, 3 * minute);
});

test('a weekly bar spans the full local day even through daylight saving changes', () => {
  for (const sunday of [
    new Date(2026, 2, 8),
    new Date(2026, 3, 5),
    new Date(2026, 9, 4),
    new Date(2026, 10, 1),
  ]) {
    const start = dayStart(sunday.getTime());
    const end = addDays(start, 1);
    const data = fixture([{ ...entry(start, 1), end }], { budget: null, rounding: exact });
    data.settings.sundayStart = true;
    const { week } = report(data, { day: start, period: 'week' }, end);
    assert.equal(week[0].day, start);
    assert.equal(week[0].tracked, end - start);
    assert.equal(week[1].day, end);
    assert.equal(week[1].tracked, 0);
  }
});

test('four concurrent projects reconcile to 65h 07m tracked, 60h 30m billable and USD 6,975', () => {
  const data = fixture(
    [entry(earlier, 1032), entry(earlier, 1960, 2, 2), entry(earlier, 555, 3, 3), entry(day, 360, 4, 4)],
    { rate: 125, rounding: { ...rule, increment: 60 } },
  );
  data.projects.push(project(2), project(3), project(4));
  data.billing!.policies.push(
    policy({ ...terms, budget: { ...allowance, minutes: 3000 } }, 2),
    policy({ ...terms, budget: null, rate: 150 }, 3),
  );
  const view = report(data, month, now);
  assert.equal(view.totals.tracked, 3907 * minute);
  assert.equal(view.totals.billable, 3630 * minute);
  assert.equal(view.totals.eligible, 3630 * minute);
  assert.deepEqual(view.totals.earnings, { USD: 697500 });
  assert.equal(view.elapsed, 1960 * minute);
  assert.deepEqual(
    view.projects.map((p) => p.earnings),
    [{ USD: 330000 }, { USD: 225000 }, { USD: 142500 }, {}],
  );
  assert.equal(
    csv(data).reduce((sum, r) => sum + Number(r['Estimated amount']), 0),
    6975,
  );
});

test('the 20-hour example separates billable excess, tracked reviews and caps', () => {
  const data = fixture(calls);
  const review = report(data, month, now);
  const item = review.projects[0];
  assert.equal(item.tracked, 1158 * minute);
  assert.equal(item.meter?.used, 1230 * minute);
  assert.equal(item.billable, 1230 * minute);
  assert.equal(item.eligible, 20 * hour);
  assert.equal(item.pending, 30 * minute);
  assert.deepEqual(item.earnings, { USD: 200000 });
  assert.deepEqual(item.held, { USD: 5000 });
  assert.deepEqual(review.projection, { USD: 200000 });
  const key = item.overages[0].reviewKey!;
  const decision = { projectId: 1, key, decision: 'bill' as const };
  schema.parse({ kind: 'reviewBilling', ...decision });
  data.billing!.reviews = [decision];
  assert.deepEqual(report(data, month, now).totals.earnings, { USD: 205000 });
  data.billing!.reviews[0].decision = 'exclude';
  const excluded = report(data, month, now).totals;
  assert.deepEqual(excluded.earnings, { USD: 200000 });
  assert.equal(excluded.pending, 0);
  assert.equal(excluded.excluded, 30 * minute);
  // A corrected duration changes the review identity.
  const corrected = {
    ...data,
    entries: data.entries.slice(0, 3).concat({ ...calls[3], end: calls[3].end! + 1 }),
  };
  assert.equal(report(corrected, month, now).totals.pending, 30 * minute);
  const capped = report(fixture(calls, { budget: { ...allowance, overage: 'cap' } }), month, now);
  assert.equal(capped.totals.capped, 30 * minute);
  assert.equal(capped.totals.billable, 20 * hour);
  assert.equal(capped.projects[0].meter?.used, 20.5 * hour);
  assert.equal(usage(capped.projects[0].meter!, now).percent, 102.5);
  assert.equal(usage({ ...capped.projects[0].meter!, used: 20 * hour - 1 }, now).percent, 99.9);
  const cappedCsv = csv(fixture(calls, { budget: { ...allowance, overage: 'cap' } }));
  assert.equal(
    cappedCsv.reduce((sum, r) => sum + Number(r['Calculated hours']), 0),
    20.5,
  );
  assert.equal(
    cappedCsv.reduce((sum, r) => sum + Number(r['Billable hours']), 0),
    20,
  );
  assert.equal(
    cappedCsv.reduce((sum, r) => sum + Number(r['Overage hours']), 0),
    0.5,
  );
  assert.equal(capped.totals.tracked, 1158 * minute);
  assert.deepEqual(capped.projection, { USD: 200000 });
  assert.equal(capped.projects[0].overages[0].reviewKey, undefined);
  const warn = report(fixture(calls, { budget: { ...allowance, overage: 'warn' } }), month, now);
  assert.equal(warn.totals.eligible, 1230 * minute);
  assert.deepEqual(warn.totals.earnings, { USD: 205000 });
  assert.equal(warn.projects[0].overages[0].status, 'warn');
  assert.equal(
    report(fixture(calls, { rounding: { ...rule, scope: 'day' } }), month, now).totals.billable,
    1170 * minute,
  );
  const tracked = fixture(calls, { budget: { ...allowance, basis: 'tracked' } });
  assert.equal(report(tracked, month, now).projects[0].meter?.used, 1158 * minute);
  tracked.billing!.policies[0].terms.budget!.minutes = 1155;
  const flagged = report(tracked, month, now);
  assert.equal(flagged.totals.flagged, 3 * minute);
  assert.equal(flagged.totals.pending, 0);
  assert.deepEqual(flagged.totals.earnings, { USD: 205000 });
  tracked.billing!.reviews = [{ ...decision, key: flagged.projects[0].overages[0].reviewKey! }];
  const reviewed = report(tracked, month, now);
  assert.equal(reviewed.projects[0].overages[0].status, 'reviewed');
  assert.equal(reviewed.totals.flagged, 0);
  assert.deepEqual(reviewed.totals.earnings, flagged.totals.earnings);
});

test('trend follows the same local-day split, caps and currency totals as each report', () => {
  const dec = monthStart(day);
  const data = fixture([
    entry(dec - 5 * minute, 10),
    entry(dec + hour, 31, 2),
    { ...entry(now - 5 * minute, 1, 3), end: null },
    entry(dec, 23, 4, 2),
  ]);
  data.projects.push(project(2));
  data.billing!.policies.push(
    policy(
      {
        ...terms,
        currency: 'EUR',
        budget: { ...allowance, overage: 'cap', minutes: 45 },
      },
      1,
      dateKey(dec),
    ),
  );
  const result = report(data, month, now);
  assert.equal(result.trend.length, 6);
  assert.deepEqual(result.trend.at(-3), {
    month: monthStart(dec, -2),
    byProject: {},
    tracked: 0,
    billable: 0,
    earnings: {},
  });
  assert.deepEqual(result.trend.at(-2), {
    month: monthStart(dec, -1),
    byProject: { 1: { tracked: 5 * minute, billable: 30 * minute, earnings: { USD: 5000 } } },
    tracked: 5 * minute,
    billable: 30 * minute,
    earnings: { USD: 5000 },
  });
  assert.deepEqual(result.trend.at(-1), {
    month: dec,
    byProject: {
      1: { tracked: 41 * minute, billable: 45 * minute, earnings: { EUR: 7500 } },
      2: { tracked: 23 * minute, earnings: {} },
    },
    tracked: 64 * minute,
    billable: 45 * minute,
    earnings: { EUR: 7500 },
  });
  for (const point of result.trend) {
    const { tracked, billable, earnings } = report(data, { ...month, day: point.month }, now).totals;
    assert.deepEqual({ ...point, tracked, billable, earnings }, point);
  }
  assert.deepEqual(result.budgets[0].days, [{ day: dec, used: hour }]);
  assert.equal(result.budgets[0].used, hour);
});

test('monthly project lines reconcile to the full currency totals even when a project disappears', () => {
  const dec = monthStart(day);
  const data = fixture([
    ...calls,
    entry(monthStart(day, -1), 45, 5, 2),
    entry(day, 62, 6, 3),
    entry(day, 21, 7, 4),
    entry(day, 10, 8, 5),
    entry(dec, 25, 9, 3),
    { ...entry(now - 10 * minute, 10, 10, 6), end: null },
  ]);
  data.projects.push({ ...project(2), archived: true }, project(3), project(4), project(5), project(6));
  data.billing!.policies.push(
    policy(terms, 2),
    policy({ ...terms, currency: 'EUR' }, 3),
    policy({ ...terms, rate: 125, budget: { ...allowance, overage: 'cap', minutes: 60 } }, 3, dateKey(day)),
    policy({ ...terms, rate: null }, 4),
    policy({ ...terms, rate: 0 }, 5),
    policy(terms, 6),
  );
  const result = report(data, month, now);
  assert.equal(result.totals.held.USD, 5000);
  const pricedProjects = (point: (typeof result.trend)[number]) =>
    Object.fromEntries(
      Object.entries(point.byProject)
        .filter(([, p]) => Object.keys(p.earnings).length)
        .map(([id, p]) => [id, p.earnings]),
    );
  assert.deepEqual(pricedProjects(result.trend.at(-2)!), { 2: { USD: 10000 } });
  assert.deepEqual(pricedProjects(result.trend.at(-1)!), {
    1: { USD: 200000 },
    3: { EUR: 5000, USD: 6250 },
    5: { USD: 0 },
  });
  for (const point of result.trend) {
    const { month: day, earnings, byProject } = point;
    const projectEarnings = pricedProjects(point);
    const monthly = report(data, { day, period: 'month' }, now);
    assert.equal(Object.keys(byProject).length, monthly.projects.length);
    for (const row of monthly.projects) {
      assert.equal(byProject[row.projectId].tracked, row.tracked);
      assert.equal(byProject[row.projectId].billable ?? 0, row.billable);
    }
    const priced = monthly.projects.filter((row) => Object.keys(row.earnings).length);
    assert.deepEqual(projectEarnings, Object.fromEntries(priced.map((p) => [p.projectId, p.earnings])));
    const sum = {};
    for (const amounts of Object.values(projectEarnings))
      for (const [currency, value] of Object.entries(amounts)) credit(sum, currency, value);
    assert.deepEqual(sum, earnings);
    assert.deepEqual(sum, monthly.totals.earnings);
  }
});

test('budget pace uses the actual reset day, pre-cap hours and earlier work across a month boundary', () => {
  const dec = monthStart(day);
  const first = addDays(dec, -1);
  const data = fixture(
    [
      entry(addDays(first, -1), 65),
      entry(first, 52, 2),
      entry(dec, 50, 3),
      entry(dec + 2 * hour, 10, 4),
      { ...entry(dec + 4 * hour, 60, 5), end: null },
    ],
    { budget: { ...allowance, minutes: 90, period: 'week', overage: 'cap', thresholds: [45, 68, 100] } },
  );
  const asOf = dec + 5 * hour;
  const result = report(data, month, asOf);
  const pace = result.budgets[0];
  assert.equal(pace.from, first);
  assert.deepEqual(pace.days, [
    { day: first, used: hour },
    { day: dec, used: 150 * minute },
  ]);
  assert.equal(pace.days.at(-1)!.used, result.projects[0].meter!.used);
  assert.equal(result.totals.billable, 30 * minute);
  assert.equal(result.totals.tracked, 120 * minute);
  data.settings.sundayStart = true;
  data.billing!.policies[0].terms.budget = { ...allowance, period: 'week', basis: 'tracked' };
  assert.deepEqual(
    report(data, month, asOf).budgets[0].days.map((d) => d.used / minute),
    [65, 117, 177],
  );
  assert.deepEqual(report(data, month, now).budgets[0].days, []);
  const daily = report(data, { day: dec, period: 'day' }, asOf);
  assert.deepEqual(daily.budgets, []);
  assert.deepEqual(daily.trend, []);
  assert.equal(daily.projects[0].meter?.used, 177 * minute);
  const weekly = report(data, { day: dec, period: 'week' }, asOf);
  assert.deepEqual(weekly.budgets, report(data, month, asOf).budgets);
  assert.deepEqual(weekly.trend, []);
});

test('weekly project details use the full allowance window and stop at the end of the selected week', () => {
  const first = monthStart(day);
  const start = addDays(day, -7);
  const data = fixture([entry(first, 35), entry(start, 20, 2), entry(day, 90, 3), entry(first, 21, 4, 2)]);
  data.projects.push(project(2));
  data.billing!.policies.push(policy(terms, 2));
  const weekly = report(data, { day: start, period: 'week' }, now);
  assert.equal(weekly.until, day);
  assert.deepEqual(
    weekly.projects.map((p) => p.projectId),
    [1],
  );
  assert.equal(weekly.totals.tracked, 20 * minute);
  assert.equal(weekly.totals.billable, 30 * minute);
  assert.deepEqual(weekly.budgets[0].days, [
    { day: first, used: hour },
    { day: start, used: 90 * minute },
  ]);
  assert.deepEqual(weekly.budgets[1].days, [{ day: first, used: 30 * minute }]);
  assert.equal(weekly.budgets[0].used, weekly.projects[0].meter?.used);
});

test('monthly budget charts include unused budgets, respect effective dates and keep lifetime history sparse', () => {
  const year = new Date(2026, 0, 1).getTime();
  const data = fixture([entry(year, 55), entry(earlier, 12, 2), entry(day, 13, 3)], {
    budget: { ...allowance, period: 'lifetime' },
  });
  data.projects.push(project(2), { ...project(3), archived: true }, project(4), project(5));
  data.billing!.policies.push(
    policy(terms, 2),
    policy(terms, 3),
    policy(terms, 4, '2027-01-01'),
    policy(
      { ...terms, budget: { ...allowance, period: 'custom', start: '2026-11-30', end: '2026-12-07' } },
      5,
    ),
  );
  const r = report(data, month, now);
  assert.deepEqual(
    r.projects.map((p) => p.projectId),
    [1],
  );
  assert.deepEqual(
    r.budgets.map((p) => p.projectId),
    [1, 2],
  );
  assert.deepEqual(r.budgets[1].days, []);
  assert.deepEqual(
    r.budgets[0].days.map((d) => d.used / minute),
    [60, 90, 120],
  );
  const nov = report(data, { ...month, day: monthStart(day, -1) }, now);
  assert.deepEqual(
    nov.budgets.map((p) => p.projectId),
    [1, 2, 5],
  );
  assert.deepEqual(nov.budgets[0].days, [{ day: year, used: hour }]);
});

test('partial caps and prior weeks carry into a new month without repricing earlier work', () => {
  const dec = monthStart(day);
  const data = fixture([entry(dec - hour, 60), entry(dec, 60, 2)], {
    rate: 75,
    budget: { ...allowance, minutes: 90, period: 'week', overage: 'cap' },
  });
  data.billing!.policies.push(policy({ ...data.billing!.policies[0].terms, rate: 125 }, 1, dateKey(dec)));
  const nov = report(data, { ...month, day: dec - 1 }, now);
  const result = report(data, month, now);
  assert.deepEqual(nov.totals.earnings, { USD: 7500 });
  assert.equal(nov.projection, undefined);
  assert.deepEqual(result.totals.earnings, { USD: 6250 });
  assert.deepEqual(
    result.trend.slice(-2).map((t) => t.earnings),
    [{ USD: 7500 }, { USD: 6250 }],
  );
  assert.equal(result.totals.capped, 30 * minute);
  const row = report(data, { day: dec, period: 'day' }, now);
  assert.equal(row.entries[2].eligible, 30 * minute);
  assert.equal(row.projects[0].meter?.used, 2 * hour);
  assert.equal(row.entries[2].amount, 6250);
  assert.equal(report(data, { day: dec, period: 'week' }, now).projects[0].rates.length, 2);
});

test('overnight entries belong to the start date while actual time crosses periods', () => {
  const dec = monthStart(day);
  const data = fixture([entry(dec - 5 * minute, 10)], { rate: 100, budget: null });
  data.billing!.policies.push(policy({ ...terms, currency: 'EUR', rate: 200 }, 1, dateKey(dec)));
  const first = report(data, { day: dec - 1, period: 'day' }, now);
  const next = report(data, { day: dec, period: 'day' }, now);
  assert.equal(first.totals.tracked, 5 * minute);
  assert.equal(next.totals.tracked, 5 * minute);
  assert.equal(first.totals.billable, 30 * minute);
  assert.equal(next.totals.billable, 0);
  assert.deepEqual(first.totals.earnings, { USD: 5000 });
  assert.deepEqual(next.totals.earnings, {});
  assert.equal(next.entries[1].method, 'continued');
  data.billing!.policies[0].terms.rounding = { ...rule, scope: 'day' };
  assert.deepEqual(report(data, month, now).totals.earnings, { EUR: 10000 });
  data.entries[0].billableMinutes = 40;
  assert.equal(report(data, month, now).totals.billable, 0);
  assert.equal(report(data, { ...month, day: dec - 1 }, now).totals.billable, 40 * minute);
  data.entries[0].billableMinutes = undefined;
  data.billing!.policies[0].terms.rounding = exact;
  assert.equal(report(data, { ...month, day: dec - 1 }, now).totals.billable, 5 * minute);
});

test('calendar periods reset on local boundaries, including midnight DST changes', () => {
  const period = (kind: Budget['period'], sunday = false) =>
    budgetPeriod({ ...allowance, period: kind }, day, sunday)!;
  assert.equal(dateKey(period('week').from), '2026-12-14');
  assert.equal(dateKey(period('week', true).from), '2026-12-13');
  assert.equal(dateKey(period('quarter').from), '2026-10-01');
  assert.equal(dateKey(period('quarter').until), '2027-01-01');
  assert.equal(dateKey(period('month').until), '2027-01-01');
  assert.deepEqual(period('lifetime'), { from: 0, until: Infinity });
  const custom = { ...allowance, period: 'custom', start: '2026-12-12', end: '2026-12-14' } as const;
  assert.equal(budgetPeriod(custom, addDays(day, 1), false), undefined);
  assert.equal(budgetPeriod(custom, now, false)?.until, addDays(day, 1));
  for (const [y, m, d] of [
    [2026, 2, 8],
    [2026, 10, 1],
    [2026, 8, 6],
    [2026, 9, 4],
    [2026, 3, 5],
  ]) {
    const from = new Date(y, m, d).getTime(),
      until = new Date(y, m, d + 1).getTime();
    const data = fixture([{ ...entry(from, 1), end: until }], { budget: null, rounding: exact });
    const totals = report(data, { day: from, period: 'day' }, until).totals;
    assert.equal(totals.tracked, until - from);
    assert.equal(totals.billable, until - from);
    assert.equal(dayStart(until), until);
  }
});

test('periods shared by local day keep project-specific custom dates and dated rules separate', () => {
  const data = fixture([]);
  const projects = [1, 2, 3, 4];
  data.projects = projects.map(project);
  data.entries = projects.flatMap((id) => [entry(earlier, 20, id, id), entry(day, 5, id + 4, id)]);
  data.billing!.policies = projects.map((id) =>
    policy(
      {
        ...terms,
        rounding: exact,
        budget:
          id > 2
            ? allowance
            : {
                ...allowance,
                period: 'custom',
                start: dateKey(id === 1 ? earlier : day),
                end: dateKey(day),
              },
      },
      id,
    ),
  );
  data.billing!.policies.push(policy({ ...terms, rounding: rule }, 4, dateKey(day)));
  const charges = ledger(data, earlier, addDays(day, 1), now);
  assert.deepEqual(
    projects.map((id) => charges.meter(id, now)!.used / minute),
    [25, 5, 25, 50],
  );
  assert.equal(charges.meter(2, earlier), undefined);
  assert.equal(charges.meter(1, addDays(day, 1)), undefined);
  assert.deepEqual(
    loadMeters(meterStore(data), now).map((m) => m.used / minute),
    [25, 5, 25, 50],
  );
  data.billing!.policies.pop();
  assert.equal(ledger(data, earlier, addDays(day, 1), now).meter(4, now)!.used, 25 * minute);
});

test('local history outside the live state contributes to current usage and reports', () => {
  const year = new Date(2026, 0, 1).getTime();
  const data = fixture([entry(day, 5)], { budget: { ...allowance, period: 'lifetime', minutes: 60 } });
  data.since = earlier;
  const store = {
    current: () => ({ ...data }),
    entriesBetween: (from: number, until: number) => {
      assert.ok(from <= 0);
      assert.ok(until > now);
      return [entry(year, 55, 2), ...data.entries];
    },
  };
  assert.equal(report(loadPeriod(store, month), month, now).totals.pending, 30 * minute);
  assert.equal(loadMeters(store, now)[0].used, 90 * minute);
  data.billing!.policies.push(policy(terms, 1, '2027-01-01'));
  assert.ok(historyStart(data, day, addDays(day, 1)) <= 0);
  // An old lifetime allowance must not force future reports to read every entry.
  data.billing!.policies.push(policy({ ...terms, budget: null }, 1, dateKey(day)));
  assert.equal(historyStart(data, day, addDays(day, 1)), day);
  assert.ok(historyStart(data, earlier, addDays(day, 1)) <= 0);
  data.billing!.policies = [policy({ ...terms, budget: null })];
  assert.equal(loadPeriod(store, { day, period: 'day' }).entries.length, 1);
  assert.deepEqual(loadMeters(store, now), []);
});

test('calendar pace is per project with future rates, no fictional revenue on archived or unpriced work', () => {
  const d = fixture([entry(day, 14 * 60)], { budget: null, rounding: exact });
  assert.deepEqual(report(d, month, now).projection, { USD: 310000 });
  d.billing!.policies.push(policy({ ...terms, rate: 125, budget: null }, 1, '2026-12-16'));
  assert.deepEqual(report(d, month, now).projection, { USD: 350000 });
  d.billing!.policies.push(policy({ ...terms, rate: null, budget: null }, 1, '2026-12-20'));
  assert.deepEqual(report(d, month, now).projection, { USD: 200000 });
  assert.equal(report(d, month, now).missingFutureRate, true);
  d.billing!.policies.push(policy(initialTerms, 1, '2026-12-16'));
  d.billing!.policies.splice(1, 1);
  assert.deepEqual(report(d, month, now).projection, { USD: 150000 });
  d.projects[0].archived = true;
  assert.deepEqual(report(d, month, now).projection, { USD: 140000 });
  assert.equal(report(d, month, now).missingFutureRate, false);
});

test('billing CSV reconciles to report lines, escapes names and strips every money field in hidden mode', () => {
  const data = fixture(calls);
  data.projects[0].name = ' =cmd()';
  data.projects.push(project(2), project(3), project(4), project(5));
  data.entries.push(entry(day, 15, 8, 2), entry(day, 15, 9, 3), entry(day, 25, 10, 4), {
    ...entry(day, 1, 11, 5),
    end: null,
  });
  data.billing!.policies.push(
    policy({ ...terms, currency: 'JPY', rate: 125 }, 2),
    policy({ ...terms, rate: null }, 3),
    policy({ ...terms, rounding: { ...rule, scope: 'day' } }, 5),
  );
  const result = report(data, month, now);
  assert.equal(result.elapsed, 22 * hour);
  assert.ok(result.elapsed < result.totals.tracked);
  assert.equal(result.totals.running, 22 * hour);
  assert.equal(result.totals.unpriced, 30 * minute);
  assert.deepEqual(result.totals.earnings, { USD: 200000, JPY: 63 });
  const lines = csv(data);
  assert.equal(lines.length, 8);
  assert.ok(lines.some((r) => r.Project === "' =cmd()"));
  assert.equal(lines.find((r) => r['Entry ID'] === '8')?.['Estimated amount'], '63');
  assert.equal(lines.find((r) => r['Entry ID'] === '9')?.['Hourly rate'], '');
  assert.equal(lines.find((r) => r['Entry ID'] === '10')?.Calculation, 'nonbillable');
  assert.equal(lines.find((r) => r['Entry ID'] === '11')?.Calculation, 'running');
  assert.equal(
    lines.filter((r) => r.Currency === 'USD').reduce((a, r) => a + Number(r['Estimated amount']), 0) * 100,
    result.totals.earnings.USD,
  );
  assert.equal(lines.reduce((a, r) => a + Number(r['Pending amount']), 0) * 100, result.totals.held.USD);
  for (const [key, column] of [
    ['billable', 'Billable hours'],
    ['tracked', 'Tracked hours'],
    ['eligible', 'Eligible hours'],
  ] as const)
    assert.equal(Math.round(lines.reduce((a, r) => a + Number(r[column]) * hour, 0)), result.totals[key]);
  assert.doesNotMatch(billingCsv(data, month, now), /Private details|reviewKey/);
  assert.doesNotMatch(billingCsv(data, month, now, true), /USD|JPY|amount|rate|Currency/);
  data.billing!.hideAmounts = true;
  assert.doesNotMatch(billingCsv(data, month, now), /USD|JPY|amount|rate|Currency/);
  assert.deepEqual(
    csv(data).map((r) => r['Billable hours']),
    lines.map((r) => r['Billable hours']),
  );
  const daily = fixture([entry(day, 6), entry(day + hour, 6, 2)], { rounding: { ...rule, scope: 'day' } });
  assert.equal(csv(daily).length, 1);
  assert.equal(csv(daily)[0].Calculation, 'daily');
  assert.equal(csv(daily)[0]['Entry ID'], '');
  assert.equal(reportRows(daily, month, now).rows[0].amount, 5000);
});

test('avoid rounding weekly totals a second time and reconcile partial pennies on each charge', () => {
  const d = fixture([entry(earlier, 5), entry(day, 5, 2)], { rounding: exact, rate: 101.2, budget: null });
  const amounts = ledger(d, earlier, addDays(day, 1), now).rows.map((r) => r.amount);
  assert.deepEqual(amounts, [843, 843]);
  assert.equal(report(d, month, now).totals.earnings.USD, 1686);
  const roundedDown = fixture([entry(day, 5)], { rounding: { ...rule, mode: 'down' } });
  assert.equal(report(roundedDown, month, now).totals.billable, 0);
  assert.equal(csv(roundedDown)[0]['Estimated amount'], '0.00');
});

function meterStore(data: Data) {
  return { current: () => ({ ...data, since: monthStart(day, -1) }), entriesBetween: () => data.entries };
}
test('a running timer only adds its incremental daily rounding and previews the next step', () => {
  const data = fixture([entry(day, 5), { ...entry(day + hour, 5, 2), end: null }], {
    rounding: { ...rule, scope: 'day' },
    budget: { ...allowance, minutes: 45 },
  });
  const meter = loadMeters(meterStore(data), day + hour)[0];
  assert.equal(meter.used, 30 * minute);
  const preview = usage(meter, day + hour + 10 * minute);
  assert.equal(preview.used, 30 * minute);
  assert.equal(preview.remaining, 15 * minute);
  assert.equal(preview.next, 30 * minute);
  assert.ok(preview.warning);
  assert.match(budgetAlerts(meter, day + hour)[0].message, /next .* increment/);
  assert.equal(usage(meter, day + hour + 25 * minute).used, 30 * minute);
  assert.equal(usage(meter, day + hour + 25 * minute + 1).used, 60 * minute);
  const completed = report(data, month, now);
  assert.equal(completed.totals.billable, 30 * minute);
  assert.equal(completed.totals.running, 21 * hour);
  assert.equal(completed.totals.pending, 0);
  assert.equal(
    usage(meter, now).remaining,
    45 * minute - rounded(21 * hour + 5 * minute, { ...rule, scope: 'day' }),
  );
});

test('overnight and concurrent live indicators follow each project independently', () => {
  const data = fixture(
    [
      { ...entry(earlier + 23 * hour + 50 * minute, 5), end: null },
      { ...entry(day, 5, 2, 2), end: null },
      { ...entry(day, 5, 3, 3), end: null },
      { ...entry(monthStart(day) - minute, 5, 4, 4), end: null },
      entry(earlier + hour, 15, 5),
    ],
    { rounding: { ...rule, scope: 'day' } },
  );
  data.projects.push(project(2), project(3), project(4), project(5), { ...project(6), archived: true });
  data.billing!.policies.push(
    policy(terms, 2),
    policy({ ...terms, budget: { ...allowance, basis: 'tracked' } }, 3),
    policy(terms, 4),
    policy(
      { ...terms, budget: { ...allowance, period: 'custom', start: '2025-01-01', end: '2025-01-02' } },
      5,
    ),
  );
  const meters = loadMeters(meterStore(data), day + minute);
  assert.equal(meters.length, 5);
  assert.equal(usage(meters[0], day + minute).used, 60 * minute);
  assert.equal(usage(meters[1], day + minute).used, 30 * minute);
  assert.equal(usage(meters[2], day + minute).used, minute);
  assert.equal(usage(meters[3], day + minute).used, 0);
  assert.equal(meters[3].active, undefined);
  assert.ok(meters[4].startPeriod);
  assert.equal(meters[4].until, monthStart(day));
  assert.ok(usage(meters[4], day + minute).used > 13 * 24 * hour);
  assert.match(budgetAlerts(meters[4], day + minute).at(-1)!.message, /Start date 2026-11-30/);
  for (const meter of meters.filter((m) => !m.startPeriod)) {
    const asOf = day + 35 * minute;
    const stopped = { ...data, entries: data.entries.map((e) => ({ ...e, end: e.end ?? asOf })) };
    assert.equal(
      usage(meter, asOf).used,
      loadMeters(meterStore(stopped), asOf).find((m) => m.projectId === meter.projectId)!.used,
    );
  }
});

test('live usage matches the eventual ledger across a month boundary and a change of terms', () => {
  const boundary = monthStart(day);
  const stop = boundary + 83 * minute;
  const agreements: BillingTerms[] = [
    terms,
    { ...terms, rounding: { ...rule, scope: 'day' } },
    { ...terms, rounding: exact, budget: { ...allowance, period: 'lifetime' } },
    { ...terms, budget: { ...allowance, basis: 'tracked', period: 'week' } },
    { ...initialTerms, budget: { ...allowance, basis: 'tracked' } },
  ];
  for (const original of agreements) {
    for (const replacement of agreements) {
      for (const elapsed of [18, 83, 84, 200, 2900]) {
        const start = stop - elapsed * minute;
        const data = fixture([entry(start - 20 * minute, 6), { ...entry(start, 1, 2), end: null }], original);
        data.billing!.policies.push(policy(replacement, 1, dateKey(boundary)));
        const preview = loadMeters(meterStore(data), stop);
        data.entries[1].end = stop;
        const saved = ledger(data, dayStart(start - 20 * minute), addDays(boundary, 1), stop);
        assert.ok(preview.length > 0);
        for (const m of preview) {
          const asOf = m.startPeriod ? start : stop;
          assert.equal(usage(m, stop).used, saved.meter(1, asOf)!.used);
        }
      }
    }
  }
});

test('claim each crossed threshold only once, combine jumps, and reset by period', () => {
  const meters = loadMeters(meterStore(fixture(calls)), now);
  const meter = meters[0];
  assert.deepEqual(budgetAlerts({ ...meter, used: 15 * hour }, now), []);
  assert.equal(budgetAlerts({ ...meter, used: 16 * hour }, now).length, 1);
  assert.equal(budgetAlerts({ ...meter, used: 18 * hour }, now).length, 2);
  assert.match(budgetAlerts({ ...meter, used: 20 * hour }, now).at(-1)!.message, /reached/);
  const seen = new Set<string>();
  const fresh = claimAlerts(meters, now, seen, (keys) => keys);
  assert.equal(seen.size, 4);
  assert.equal(fresh.length, 1);
  assert.match(fresh[0].message, /over budget/);
  assert.deepEqual(
    claimAlerts(meters, now, seen, () => assert.fail('stale receipts written twice')),
    [],
  );
  assert.deepEqual(
    claimAlerts(meters, now, new Set(), () => []),
    [],
  );
  assert.equal(claimAlerts([{ ...meter, from: meter.until }], now, seen, (keys) => keys).length, 1);
  const empty = { ...meter, budget: { ...meter.budget, thresholds: [] } };
  assert.equal(budgetAlerts(empty, now).length, 1);
});

test('adding 85% and 95% keeps existing alert receipts and fires at 17h and 19h', () => {
  const meter = loadMeters(meterStore(fixture(calls)), now)[0];
  const seen = new Set<string>();
  const notify = (used: number) => claimAlerts([{ ...meter, used }], now, seen, (keys) => keys);
  assert.match(notify(16 * hour)[0].message, /80% threshold/);
  meter.budget = { ...meter.budget, thresholds: [80, 85, 90, 95, 100] };
  for (const [hours, percentage] of [
    [17, 85],
    [18, 90],
    [19, 95],
  ]) {
    assert.deepEqual(notify(hours * hour - 1), []);
    const fresh = notify(hours * hour);
    assert.equal(fresh.length, 1);
    assert.ok(fresh[0].message.includes(percentage + '% threshold'));
    assert.deepEqual(notify(hours * hour), []);
  }
  assert.match(notify(20 * hour)[0].message, /Limit reached/);
  assert.match(notify(20 * hour + 1)[0].message, /over budget/);
});

test('a new allowance announces the most urgent crossing once and keeps later thresholds armed', () => {
  const original = { ...allowance, basis: 'tracked' as const, minutes: 180 };
  const meter = loadMeters(meterStore(fixture([entry(day, 205)], { budget: original })), now)[0];
  const receipts = new Set<string>();
  const notify = (minutes: number, used = 205, desktop = true) => {
    const budget = { ...original, minutes, desktop };
    return claimAlerts([{ ...meter, budget, used: used * minute }], now, new Set(), (keys) =>
      keys.filter((key) => !receipts.has(key) && receipts.add(key)),
    );
  };
  assert.equal(notify(180, 205, false).length, 1);
  assert.deepEqual(notify(180), []);
  const reduced = notify(1);
  assert.equal(reduced.length, 1);
  assert.equal(reduced[0].desktop, true);
  assert.match(reduced[0].message, /over budget/);
  assert.deepEqual(notify(1, 206), []);
  assert.deepEqual(notify(300), []);
  assert.deepEqual(notify(300, 240 - 1 / minute), []);
  assert.match(notify(300, 240)[0].message, /80% threshold/);
  assert.match(notify(300, 270)[0].message, /90% threshold/);
  assert.match(notify(300, 300)[0].message, /Limit reached/);
  assert.match(notify(300, 301)[0].message, /over budget/);
  assert.deepEqual(notify(300, 305), []);
  assert.deepEqual(notify(300, 250), []);
});

test('short tracked budgets wake on the crossing, distinguish reaching from exceeding, and ignore late repeats', async () => {
  const budget = { ...allowance, minutes: 1, basis: 'tracked' as const, desktop: true };
  const data = fixture([{ ...entry(day, 1), end: null }], { budget });
  const events: BudgetUpdate[] = [];
  let time = day,
    delay: number | undefined;
  const monitor = new BudgetMonitor({
    snapshot: () => ({ ...data, revision: 0, pending: null }),
    load: async () => loadMeters(meterStore(data), time),
    clock: () => time,
    publish: (event) => events.push(event),
    claim: (keys) => keys,
    schedule: (ms) => {
      delay = ms;
    },
  });
  const check = async (ms: number) => {
    time = day + ms;
    await monitor.tick();
    return events.flatMap((e) => e.alerts.map((a) => a.message));
  };
  assert.deepEqual(await check(0), []);
  assert.equal(delay, 5000);
  assert.deepEqual(await check(45000), []);
  assert.equal(delay, 3000);
  assert.deepEqual(await check(47999), []);
  assert.equal(delay, 1);
  assert.match((await check(48001))[0], /48s of 1 min tracked · 80% threshold · 12s left/);
  assert.equal((await check(53999)).length, 1);
  assert.match((await check(54002))[1], /54s of 1 min tracked · 90% threshold · 6s left/);
  assert.equal((await check(59999)).length, 2);
  assert.match((await check(60002))[2], /Limit reached/);
  assert.equal((await check(60999)).length, 3);
  assert.match((await check(65002))[3], /1 min 5s of 1 min tracked · 5s over budget/);
  assert.equal((await check(125000)).length, 4);
  assert.equal(data.entries[0].end, null);
  assert.equal(usage(monitor.current!.meters[0], day + 60002).used, 60002);
  assert.match(
    budgetAlerts({ ...monitor.current!.meters[0], used: 60002, active: undefined }, time).at(-1)!.message,
    /< 1s over budget/,
  );
  assert.equal(budgetTime(0), '0 min');
});

test('schedule the incremental daily or per-entry rounding boundary and honor overage-only alerts', () => {
  for (const mode of ['up', 'nearest', 'down'] as const) {
    for (const scope of ['day', 'entry'] as const) {
      const budget = { ...allowance, minutes: 15, thresholds: [] };
      const started = day + hour;
      const data = fixture([{ ...entry(started, 5), end: null }], {
        rounding: { ...rule, mode, scope },
        budget,
      });
      const [meter] = loadMeters(meterStore(data), started);
      const step = mode === 'up' ? 1 : mode === 'nearest' ? 15 * minute : 30 * minute;
      assert.equal(nextBudgetCheck([meter], started), step);
      assert.equal(nextBudgetCheck([meter], started + step - 1), 1);
      assert.deepEqual(budgetAlerts(meter, started + step - 1), []);
      assert.match(budgetAlerts(meter, started + step)[0].message, /15 min over budget/);
      assert.equal(nextBudgetCheck([meter], started + step), Infinity);
    }
  }
  const data = fixture([entry(day, 5), { ...entry(day + hour, 5, 2), end: null }], {
    rounding: { ...rule, scope: 'day' },
    budget: { ...allowance, minutes: 45 },
  });
  const [daily] = loadMeters(meterStore(data), day + hour);
  assert.equal(nextBudgetCheck([daily], day + hour), 25 * minute + 1);
  const seen = new Set<string>();
  const take = (at: number) => claimAlerts([daily], at, seen, (keys) => keys);
  assert.match(take(day + hour)[0].message, /next 30 min increment/);
  assert.deepEqual(take(day + hour + 25 * minute), []);
  assert.match(take(day + hour + 25 * minute + 1)[0].message, /over budget/);
  assert.deepEqual(take(day + 2 * hour), []);
});

test('monitor discards stale work, retries errors, stops on close and handles day rollover', async () => {
  const state: State = { ...fixture(calls), revision: 1, pending: null };
  const events: BudgetUpdate[] = [];
  let clock = now,
    loads = 0,
    claims = 0;
  const monitor = new BudgetMonitor({
    snapshot: () => state,
    clock: () => clock,
    claim: (keys) => {
      claims++;
      return keys;
    },
    publish: (v) => events.push(v),
    load: async () => {
      loads++;
      if (loads === 1) state.revision++;
      if (loads === 3) return;
      return loadMeters(meterStore(state), clock);
    },
  });
  const first = monitor.tick();
  await monitor.tick();
  await first;
  await new Promise((r) => setImmediate(r));
  assert.equal(events.length, 1);
  assert.equal(events[0].revision, 2);
  assert.equal(claims, 1);
  await monitor.tick();
  assert.equal(loads, 2);
  clock = monthStart(now, 1) + minute;
  await monitor.tick();
  assert.ok(monitor.current?.failed);
  await monitor.tick();
  assert.equal(monitor.current?.meters[0].used, 0);
  assert.equal(events.at(-1)?.alerts.length, 0);
  state.billing = undefined;
  await monitor.tick();
  assert.equal(monitor.current, undefined);
  monitor.close();
  await monitor.tick();
  assert.equal(loads, 4);
});

test('monitor backs off exponentially on repeated failures and ledger guards against huge spans', async () => {
  const state: State = { ...fixture(calls), revision: 1, pending: null };
  const delays: (number | undefined)[] = [];
  let fail = true;
  const monitor = new BudgetMonitor({
    snapshot: () => state,
    clock: () => now,
    claim: (keys) => keys,
    publish: () => {},
    schedule: (ms) => delays.push(ms),
    load: async () => (fail ? undefined : loadMeters(meterStore(state), now)),
  });
  await monitor.tick();
  await monitor.tick();
  await monitor.tick();
  assert.deepEqual(delays, [5000, 10000, 20000]);
  fail = false;
  await monitor.tick();
  assert.equal(delays.at(-1), 5000);
  // Non-budgeted projects skip pre-chargeFrom history while huge multi-project spans trip maxPieces.
  const huge = fixture(
    Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      projectId: i + 1,
      start: 0,
      end: now,
      note: '',
    })),
    { budget: { ...allowance, period: 'lifetime' } },
  );
  huge.projects = Array.from({ length: 30 }, (_, i) => project(i + 1));
  huge.billing!.policies = huge.projects.map((p) =>
    policy({ ...terms, budget: { ...allowance, period: 'lifetime' } }, p.id),
  );
  assert.throws(() => ledger(huge, 0, now, now), /exceeds supported limit/);
});

test('Billing views follow active, effective policies without changing history', () => {
  const data = fixture([]);
  assert.equal(hasBillableProject({ projects: data.projects }, now), false);
  data.billing!.policies = [
    policy(terms, 1, '2026-12-16'),
    policy(initialTerms, 1, '2026-12-14'),
    policy(terms),
  ];
  assert.equal(hasBillableProject(data, earlier), true);
  assert.equal(hasBillableProject(data, now), false);
  assert.equal(hasBillableProject(data, addDays(day, 2)), true);
  data.projects[0].archived = true;
  assert.equal(hasBillableProject(data, earlier), false);
  data.projects.push(project(2));
  data.billing!.policies.push(policy({ ...initialTerms, budget: { ...allowance, basis: 'tracked' } }, 2));
  assert.equal(hasBillableProject(data, now), false);
  data.billing!.policies.push(policy({ ...initialTerms, billable: true }, 2, '2026-12-12'));
  assert.equal(hasBillableProject(data, now), true);
});

test('time-only budgets across midnight omit the previous billable alert and preserve the start-date charge', () => {
  const boundary = monthStart(day);
  const start = boundary - 5 * minute;
  const stop = boundary + 5 * minute;
  const data = fixture([{ ...entry(start, 10), end: null }]);
  data.billing!.policies.push(
    policy(
      {
        ...initialTerms,
        budget: { ...allowance, basis: 'tracked', minutes: 5 },
      },
      1,
      dateKey(boundary),
    ),
  );
  const meters = loadMeters(meterStore(data), stop);
  assert.deepEqual(
    meters.map((m) => m.budget.basis),
    ['tracked'],
  );
  assert.equal(usage(meters[0], stop).used, 5 * minute);
  assert.match(budgetAlerts(meters[0], stop).at(-1)!.message, /tracked/);
  data.entries[0].end = stop;
  const before = report(data, { period: 'day', day: start }, stop).totals;
  const after = report(data, { period: 'day', day: stop }, stop).totals;
  assert.deepEqual([before.tracked, after.tracked], [5 * minute, 5 * minute]);
  assert.deepEqual([before.billable, after.billable], [30 * minute, 0]);
});

test('report CSV streams quoted and private data across block boundaries', () => {
  const name = '=SUM("A,B")';
  const data = fixture(
    Array.from({ length: 1024 }, (_, i) => entry(day + i * minute, 1, i + 1)),
    {
      rate: 60,
      rounding: exact,
      budget: null,
    },
  );
  data.projects[0].name = name;
  const blocks = [...reportCsvBlocks(data, month, now, false)];
  assert.deepEqual(
    blocks.map((text) => text.split('\r\n').length - 1),
    [512, 512, 1],
  );
  const text = blocks.join('');
  assert.equal(text.split('\uFEFF').length, 2);
  assert.ok(text.startsWith('\uFEFF"Project","Local date"'));
  const hours = 0.0166666667;
  const expected = stringify(
    data.entries.map(({ id }) => [
      "'" + name,
      dateKey(day),
      id,
      'entry',
      hours,
      hours,
      hours,
      hours,
      '',
      0,
      '',
      60,
      'USD',
      '1.00',
      '0.00',
      'unbilled',
    ]),
    { record_delimiter: 'windows', quoted_string: true },
  );
  assert.equal(text.slice(text.indexOf('\r\n') + 2), expected);
  assert.doesNotMatch(text, /Private details/);
  const privateCsv = [...reportCsvBlocks(data, month, now, true)].join('');
  assert.doesNotMatch(privateCsv, /USD|Hourly rate|Estimated amount|Pending amount|Private details/);
  const timeOnly = [...reportCsvBlocks(data, month, now, false, true)].join('');
  assert.equal(
    timeOnly,
    stringify(
      [
        ['Project', 'Local date', 'Tracked hours'],
        ["'" + name, dateKey(day), 17.0666666667],
      ],
      { bom: true, record_delimiter: 'windows', quoted_string: true },
    ),
  );
});

test('Time-only report CSV totals match the local work days and contain no historical charges', () => {
  const data = fixture([entry(day - 5 * minute, 10), entry(day + hour, 21, 2), entry(day + 2 * hour, 4, 3)]);
  data.billing!.policies.push(policy(initialTerms, 1, '2026-12-01'));
  const csv = reportCsv(data, month, now, false);
  const asRows = (text: string) => parse<Record<string, string>>(text, { bom: true, columns: true });
  const rows = asRows(csv);
  assert.deepEqual(Object.keys(rows[0]), ['Project', 'Local date', 'Tracked hours']);
  assert.deepEqual(
    rows.map((r) => [r['Local date'], Math.round(Number(r['Tracked hours']) * 60)]),
    [
      [dateKey(earlier), 5],
      [dateKey(day), 30],
    ],
  );
  assert.doesNotMatch(csv, /bill|rate|currency|amount|override|USD|Private details/i);
  assert.deepEqual(asRows(reportCsv(data, { period: 'day', day }, now, true)), rows.slice(1));
  data.billing!.policies.pop();
  assert.match(reportCsv(data, month, now, false), /Estimated amount/);
  assert.doesNotMatch(reportCsv(data, month, now, true), /Estimated amount/);
  assert.equal(reportCsv(data, month, now, false, true), csv);
});

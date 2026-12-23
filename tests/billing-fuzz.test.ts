// Random work, rules and edits against independent references. Money must never
// depend on the computer's time zone, and billed work must never change.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { Backups, readBackup } from '../src/backups';
import { currencyDigits, dateKey, rounded } from '../src/billing';
import { calendarFor, budgetWeek, localCalendar, type WeekChange } from '../src/billing-calendar';
import { billingCsv, reportCsv } from '../src/billing-csv';
import { exact, type BillingQuery, type BillingTerms, type Budget } from '../src/billing-model';
import { loadPeriod, report, reportRows, type BillingReport } from '../src/billing-report';
import { loadMeters, usage } from '../src/budget';
import { minute } from '../src/duration';
import type { Charge, LedgerData } from '../src/ledger';
import { addDays, dayStart, type Action, type Entry } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const hour = 60 * minute;
function random(seed: number) {
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const between = (a: number, b: number) => a + Math.floor(next() * (b - a + 1));
  return { next, between, pick: <T>(items: readonly T[]) => items[between(0, items.length - 1)] };
}
type Random = ReturnType<typeof random>;

// Node applies a change to TZ to Date and Intl at once.
function useZone(t: TestContext) {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  return (zone: string) => {
    process.env.TZ = zone;
  };
}

function randomTerms({ next, between, pick }: Random, base: number): BillingTerms {
  const billable = next() < 0.85;
  const basis = billable ? pick(['tracked', 'billable'] as const) : 'tracked';
  const period = pick(['week', 'week', 'month', 'quarter', 'custom', 'lifetime'] as const);
  const start = between(-60, 20);
  const overages: Budget['overage'][] = basis === 'tracked' ? ['warn', 'review'] : ['warn', 'review', 'cap'];
  return {
    billable,
    rate: pick([null, 0, 99.99, 120.1234]),
    currency: pick(['USD', 'JPY', 'KWD']),
    rounding: pick([
      null,
      {
        mode: pick(['up', 'nearest', 'down', 'off'] as const),
        increment: pick([6, 15, 60]),
        scope: pick(['day', 'entry'] as const),
      },
    ]),
    budget:
      next() < 0.8
        ? {
            minutes: between(60, 3000),
            period,
            basis,
            overage: pick(overages),
            thresholds: [80, 100],
            desktop: false,
            ...(period === 'custom' && {
              start: dateKey(addDays(base, start)),
              end: dateKey(addDays(base, start + between(0, 60))),
            }),
          }
        : null,
  };
}

const project = { color: 0, icon: 0 };
function profile(seed: number, days = 50) {
  const rnd = random(seed);
  const { next, between, pick } = rnd;
  const base = Date.parse(
    pick(['2026-03-31T15:20', '2026-11-04T08:00', '2026-04-08T23:50', '2026-10-28T00:10']),
  );
  const clock = { now: base };
  const store = new Tracker(':memory:', () => clock.now);
  if (next() < 0.5) store.commit({ kind: 'settings', key: 'sundayStart', value: true });
  for (let id = 1; id <= 3; id++) {
    const rule = (from: number, to: number) => ({
      effective: dateKey(addDays(base, -between(from, to))),
      terms: randomTerms(rnd, base),
    });
    store.commit({
      kind: 'create',
      name: 'P' + id,
      ...project,
      start: false,
      billing: rule(days, days + 20),
    });
    if (next() < 0.6) store.commit({ kind: 'update', id, name: 'P' + id, ...project, billing: rule(0, 30) });
  }
  store.commit({
    kind: 'rounding',
    effective: dateKey(addDays(base, -between(0, days))),
    rounding: { mode: 'up', increment: 15, scope: pick(['day', 'entry']) },
  });
  for (let projectId = 1; projectId <= 3; projectId++) {
    let t = addDays(base, -days) + between(0, 86400) * 1000;
    while (true) {
      const start = t + between(0, 50 * 60) * minute + between(0, 59999);
      const end = start + between(1, pick([90, 600, 1700])) * minute;
      if (end >= base) break;
      const billableMinutes = next() < 0.1 ? between(0, 200) : undefined;
      store.commit({ kind: 'save', projectId, start, end, note: '', billableMinutes });
      t = end;
    }
  }
  return { rnd, store, clock, base };
}
type Profile = ReturnType<typeof profile>;
const live = (store: Tracker) => ({
  current: () => store.reportData(store.currentSince()),
  entriesBetween: store.entriesBetween.bind(store),
  trackedUsage: store.trackedUsage.bind(store),
  billedCharges: store.billedCharges.bind(store),
  projectTimes: store.projectTimes.bind(store),
  workDigest: store.workDigest.bind(store),
});
const periods = ['day', 'week', 'month'] as const;
function view({ store, clock }: Profile, day: number, period: (typeof periods)[number]) {
  const query = { day, period };
  return report(loadPeriod(live(store), query, 'report', clock.now), query, clock.now);
}
// Every saved charge and entry at once, without the windows a report loads.
function complete(store: Tracker, { billed }: LedgerData): LedgerData {
  const data = store.snapshot();
  const ids = data.billing?.locks?.map((lock) => lock.id) ?? [];
  if (!ids.length) return data;
  return {
    ...data,
    billed: { charges: store.billedCharges(ids), ids: new Set(ids), changes: billed?.changes },
  };
}

function omit<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}
const dated = (t: number) => (t > 0 && t < Infinity ? dateKey(t) : t);
// Name every date, so that reports from two computers can be compared.
function named(source: BillingReport) {
  const value = omit(source, 'zone');
  const days = <T extends { day: number }>(items: T[]) => items.map((d) => ({ ...d, day: dated(d.day) }));
  const range = <T extends { from: number; until: number }>(m: T) => ({
    ...m,
    from: dated(m.from),
    until: dated(m.until),
  });
  return {
    ...range(value),
    trend: value.trend.map((m) => ({ ...m, month: dated(m.month) })),
    week: days(value.week),
    budgets: value.budgets.map((b) => ({ ...range(b), days: days(b.days) })),
    projects: value.projects.map((p) => ({
      ...p,
      meter: p.meter && range(p.meter),
      overages: days(p.overages),
      daily: p.daily && days([p.daily]),
      days: days(p.days),
    })),
    entries: days(Object.values(value.entries)),
  };
}
// The same report without the marks of what has been billed.
function unmarked(value: BillingReport) {
  const plain = (row: Charge) => omit(row, 'reviewKey', 'billed');
  return {
    ...value,
    projects: value.projects.map((p) => ({
      ...omit(p, 'billed'),
      overages: p.overages.map(plain),
      ...(p.daily && { daily: plain(p.daily) }),
    })),
    entries: Object.values(value.entries).map(plain),
  };
}

// Bill parts of the last weeks, as far as reviews and timers allow.
function mark(p: Profile, times: number) {
  const { store, rnd, clock, base } = p;
  const calendar = calendarFor(store.snapshot().billing!.zone);
  let marked = 0;
  for (let i = 0; i < times; i++) {
    const first = rnd.between(0, 45);
    const [from, to] = [first, rnd.between(0, first)].map((n) => calendar.dateKey(addDays(base, -n)));
    for (const id of [1, 2, 3]) {
      const attempt = () => {
        try {
          store.commit({ kind: 'markBilled', projectIds: [id], from, to });
          marked++;
        } catch (error) {
          assert.match(String(error), /no unbilled|Review the overages|Stop the timer/);
          return /Review/.test(String(error));
        }
      };
      if (!attempt()) continue;
      for (let day = addDays(base, -47); day <= clock.now; day = addDays(day, 1)) {
        const item = view(p, day, 'day').projects.find((item) => item.projectId === id);
        for (const { reviewKey: key } of item?.overages ?? [])
          if (key)
            store.commit({
              kind: 'reviewBilling',
              projectId: id,
              key,
              decision: rnd.pick(['bill', 'exclude']),
            });
      }
      attempt();
    }
  }
  return marked;
}

const zones = [
  'America/New_York',
  'Europe/Berlin',
  'Pacific/Auckland',
  'America/Santiago',
  'Asia/Kolkata',
  'Pacific/Apia',
];
const machines = [
  'America/Los_Angeles',
  'Asia/Tokyo',
  'Africa/Cairo',
  'Pacific/Kiritimati',
  'Pacific/Pago_Pago',
  'UTC',
];

test('a calendar for another zone matches Date in that zone, including days without a midnight', (t) => {
  const setZone = useZone(t);
  for (const zone of [...zones, 'Asia/Beirut', 'America/Havana', 'Australia/Lord_Howe']) {
    setZone('UTC');
    const calendar = calendarFor(zone);
    assert.ok(calendar.zoned);
    setZone(zone);
    assert.equal(calendarFor(zone), localCalendar);
    for (let at = Date.UTC(2010, 0, 1); at < Date.UTC(2027, 0, 1); at += 31 * hour + 7 * minute) {
      const day = dayStart(at);
      const key = dateKey(at);
      const actual = [
        calendar.dayStart(at),
        calendar.dateKey(at),
        calendar.addDays(day, 1),
        calendar.monthStart(at, -1),
        calendar.weekStart(at, true),
        calendar.parse(key),
        calendar.fromLocal(at),
        calendar.toLocal(day),
      ];
      const month = localCalendar.monthStart(at, -1);
      assert.deepEqual(
        actual,
        [day, key, addDays(day, 1), month, localCalendar.weekStart(at, true), day, day, day],
        zone + ' ' + key,
      );
    }
  }
});

test('weekly budgets change their first day once, at the next new-style week', () => {
  const { between, next } = random(8);
  const start = Date.parse('2026-01-01T00:00');
  for (let i = 0; i < 60; i++) {
    const weeks: WeekChange[] = [{ effective: '1970-01-01', sunday: next() < 0.5 }];
    const dates = new Set(
      Array.from({ length: between(1, 5) }, () => dateKey(addDays(start, between(5, 60)))),
    );
    for (const effective of [...dates].sort()) weeks.push({ effective, sunday: next() < 0.5 });
    // Walk one day at a time. The latest setting waits for its own first
    // weekday, and the running week ends there.
    let { sunday } = weeks[0];
    let from = localCalendar.weekStart(start, sunday);
    const starts = new Map<number, number>();
    for (let day = start; day < addDays(start, 80); day = addDays(day, 1)) {
      const wanted = weeks.findLast((w) => w.effective <= dateKey(day))!.sunday;
      const weekday = new Date(day).getDay();
      if (weekday === (wanted ? 0 : 1)) sunday = wanted;
      if (weekday === (sunday ? 0 : 1)) from = day;
      starts.set(day, from);
    }
    for (const [day, from] of starts) {
      if (day > addDays(start, 70)) break;
      let until = addDays(day, 1);
      while (starts.get(until) === from) until = addDays(until, 1);
      const period = budgetWeek(day + 5 * hour, weeks, localCalendar);
      assert.deepEqual(period, { from, until }, JSON.stringify([weeks, dateKey(day)]));
    }
  }
});

test('reports, meters and CSV files match the billing zone from any computer', (t) => {
  const setZone = useZone(t);
  for (let seed = 1; seed <= 12; seed++) {
    const zone = zones[seed % zones.length];
    setZone(zone);
    const p = profile(seed);
    const { store, clock, rnd } = p;
    // The zone was recorded with the first billable project.
    assert.equal(calendarFor(store.snapshot().billing!.zone), localCalendar);
    if (rnd.next() < 0.6) store.commit({ kind: 'settings', key: 'sundayStart', value: rnd.next() < 0.5 });
    mark(p, rnd.between(1, 3));
    if (rnd.next() < 0.7) store.commit({ kind: 'start', id: rnd.between(1, 3) });
    clock.now += rnd.between(1, 40) * hour;
    const meters = () =>
      loadMeters(live(store), clock.now).map((meter) => ({
        ...omit(meter, 'from', 'until', 'instants'),
        dates: [dated(meter.from), dated(meter.until)],
      }));
    const dates = [0, 1, 9, 33].map((n) => dateKey(addDays(p.base, -n)));
    const all = () =>
      dates.flatMap((date) =>
        periods.map((period) => {
          const query = { day: Date.parse(date + 'T00:00'), period };
          const data = loadPeriod(live(store), query, 'export', clock.now);
          return [named(view(p, query.day, period)), reportCsv(data, query, clock.now, false)];
        }),
      );
    const expected = all();
    const expectedMeters = meters();
    for (const machine of [machines[seed % 6], machines[(seed + 3) % 6]]) {
      setZone(machine);
      const context = JSON.stringify({ seed, zone, machine });
      assert.deepEqual(meters(), expectedMeters, context);
      for (const [i, value] of all().entries()) assert.deepEqual(value, expected[i], context + i);
    }
    store.close();
  }
});

test('custom dates and chosen projects add up to the same charges as every other report', (t) => {
  const setZone = useZone(t);
  for (let seed = 1; seed <= 24; seed++) {
    setZone(zones[seed % zones.length]);
    const p = profile(seed);
    const { store, clock, rnd, base } = p;
    mark(p, rnd.between(0, 2));
    if (rnd.next() < 0.5) store.commit({ kind: 'start', id: rnd.between(1, 3) });
    clock.now += rnd.between(1, 30) * hour;
    if (rnd.next() < 0.5) setZone(machines[seed % machines.length]);
    const custom = (query: BillingQuery) => {
      const view = report(loadPeriod(live(store), query, 'report', clock.now), query, clock.now);
      const data = loadPeriod(live(store), query, 'export', clock.now);
      const rows = parse<Record<string, string>>(billingCsv(data, query, clock.now), {
        bom: true,
        columns: true,
      });
      return { view, rows };
    };
    for (let i = 0; i < 6; i++) {
      const [a, b, c] = Array.from({ length: 3 }, () => rnd.between(0, 60)).sort((a, b) => b - a);
      const date = (back: number) => dateKey(addDays(base, -back));
      const context = JSON.stringify({ seed, i, dates: [a, b, c].map(date) });
      const range = { period: 'custom', from: date(a), to: date(c) } as const;
      const all = custom(range);

      // Two ranges that meet hold the rows of the range that covers both.
      const parts = [custom({ ...range, to: date(b) })];
      if (b > c) parts.push(custom({ ...range, from: date(b - 1) }));
      assert.deepEqual(
        parts.flatMap((part) => part.rows),
        all.rows,
        context,
      );

      const projects = [1, 2, 3].filter(() => rnd.next() < 0.5);
      if (!projects.length) projects.push(rnd.between(1, 3));
      const some = custom({ ...range, projects });
      assert.deepEqual(
        some.view.projects,
        all.view.projects.filter((item) => projects.includes(item.projectId)),
        context,
      );
      const names = projects.map((id) => 'P' + id);
      assert.deepEqual(
        some.rows,
        all.rows.filter((row) => names.includes(row.Project)),
        context,
      );
      for (const { view, rows } of [all, some]) {
        const sum = (name: string) => {
          const totals: Record<string, number> = {};
          for (const row of rows)
            if (Number(row[name]))
              totals[row.Currency] =
                (totals[row.Currency] ?? 0) +
                Math.round(Number(row[name]) * 10 ** currencyDigits(row.Currency));
          return totals;
        };
        const paid = (money: Record<string, number>) =>
          Object.fromEntries(Object.entries(money).filter(([, amount]) => amount));
        assert.deepEqual(sum('Estimated amount'), paid(view.totals.earnings), context);
        assert.deepEqual(sum('Pending amount'), paid(view.totals.held), context);
        const time = rows.reduce((total, row) => total + Number(row['Tracked hours']), 0);
        assert.ok(Math.abs(time * hour - view.totals.tracked) < 1000, context);
      }
    }
    // One day and one calendar month give the totals of those periods.
    const month = dateKey(base).slice(0, 7);
    const last = dateKey(addDays(localCalendar.monthStart(base, 1), -1));
    for (const [period, from, to] of [
      ['day', dateKey(base), dateKey(base)],
      ['month', month + '-01', last],
    ] as const) {
      const { view: same } = custom({ period: 'custom', from, to });
      assert.deepEqual(same.totals, view(p, Date.parse(from + 'T00:00'), period).totals, period + seed);
    }
    store.close();
  }
});

// The tracked time that no lock covers, straight from the entries.
function outside(entries: Entry[], locks: { projectId: number; from: number; until: number }[], now: number) {
  let total = 0;
  for (const { projectId, start, end } of entries) {
    const stop = end ?? now;
    total += stop - start;
    for (const lock of locks)
      if (lock.projectId === projectId)
        total -= Math.max(0, Math.min(stop, lock.until) - Math.max(start, lock.from));
  }
  return total;
}
const sumTracked = (rows: { tracked: number }[]) => rows.reduce((ms, row) => ms + row.tracked, 0);

test('billed work keeps its charges through any later change and can be recalculated', (t) => {
  const setZone = useZone(t);
  let locked = 0,
    changed = 0;
  for (let seed = 1; seed <= 24; seed++) {
    setZone(zones[seed % zones.length]);
    const p = profile(100 + seed, 45);
    const { store, rnd, clock, base } = p;
    const { next, between, pick } = rnd;
    const context = (label: string) => label + ' ' + JSON.stringify({ seed });
    locked += mark(p, 2);
    const { billing, ...plain } = store.snapshot();
    const locks = billing!.locks ?? [];
    const charges = store.billedCharges(locks.map(({ id }) => id));
    // Marking alone changes nothing but the marks.
    const rules = omit(billing!, 'locks');
    for (const period of periods)
      for (const n of [0, 3, 20, 40]) {
        const query = { day: addDays(dayStart(base), -n), period };
        assert.deepEqual(
          unmarked(view(p, query.day, period)),
          unmarked(report({ ...plain, billing: rules }, query, clock.now)),
          context('marked ' + period + n),
        );
      }
    for (let step = 0; step < 6; step++) {
      const kind = between(0, 6);
      const id = between(1, 3);
      const entry = pick(store.snapshot().entries.filter((e) => e.end !== null));
      if (kind === 0)
        store.commit({
          kind: 'update',
          id,
          name: 'P' + id,
          ...project,
          billing: { effective: dateKey(addDays(base, -between(0, 60))), terms: randomTerms(rnd, base) },
        });
      else if (kind === 1)
        store.commit({
          kind: 'rounding',
          effective: dateKey(addDays(base, -between(0, 60))),
          rounding: { mode: pick(['up', 'down']), increment: 30, scope: pick(['day', 'entry']) },
        });
      else if (kind === 2) store.commit({ kind: 'billingZone', zone: pick([...zones, ...machines]) });
      else if (kind === 3) {
        store.commit({ kind: 'settings', key: 'sundayStart', value: next() < 0.5 });
        clock.now += between(0, 5) * 24 * hour;
      } else if (kind === 4) store.commit({ kind: 'delete', id: entry.id });
      else if (kind === 5) {
        const length = between(1, Math.max(1, Math.floor((entry.end! - entry.start) / minute)));
        store.commit({ ...entry, kind: 'save', end: entry.start + length * minute });
      } else setZone(pick(machines));
    }
    const data = store.snapshot();
    assert.deepEqual(data.billing!.locks ?? [], locks, context('locks'));
    assert.deepEqual(store.billedCharges(locks.map(({ id }) => id)), charges, context('charges'));
    for (const a of locks)
      for (const b of locks)
        if (a.id < b.id && a.projectId === b.projectId)
          assert.ok(a.until <= b.from || b.until <= a.from, context('overlap'));

    // Billed and unbilled time add up to everything tracked, exactly once.
    let tracked = 0;
    for (let day = addDays(dayStart(base), -48); day <= addDays(clock.now, 1); day = addDays(day, 1)) {
      const query = { day, period: 'day' } as const;
      const loaded = loadPeriod(live(store), query, 'report', clock.now);
      const daily = report(loaded, query, clock.now);
      assert.deepEqual(daily, report(complete(store, loaded), query, clock.now), context(dateKey(day)));
      tracked += daily.totals.tracked;
      for (const { billed, earnings, projectId } of daily.projects) {
        if (!billed) continue;
        const sum = { ...billed.open.earnings };
        for (const { amount, currency, ...c } of charges)
          if (c.projectId === projectId && c.date === dateKey(day) && amount !== null)
            sum[currency] = (sum[currency] ?? 0) + amount;
        const sorted = (money: typeof sum) => Object.entries(money).sort();
        assert.deepEqual(sorted(earnings), sorted(sum), context('amounts'));
      }
    }
    const expected = sumTracked(charges) + outside(data.entries, locks, clock.now);
    assert.equal(tracked, expected, context('tracked'));

    const monthly = [0, -1, -2].map((n) => view(p, localCalendar.monthStart(base, n), 'month'));
    const changes = new Map(
      monthly.flatMap((m) => m.projects.flatMap((item) => item.billed?.periods ?? [])).map((b) => [b.id, b]),
    );
    for (const lock of locks) {
      const times = store.projectTimes(lock.projectId, lock.from, lock.until);
      const now = sumTracked(
        times.map((e) => ({ tracked: Math.min(e.end!, lock.until) - Math.max(e.start, lock.from) })),
      );
      const difference = now - sumTracked(charges.filter((c) => c.lockId === lock.id));
      const { change } = changes.get(lock.id) ?? {};
      if (changes.has(lock.id)) assert.equal(change?.tracked ?? 0, difference, context('change'));
      if (change) changed++;
    }
    const current = view(p, dayStart(clock.now), 'week').budgets;
    for (const meter of loadMeters(live(store), clock.now)) {
      const same = current.find((b) => b.projectId === meter.projectId && b.from === meter.from);
      if (same && !meter.startPeriod) assert.equal(usage(meter, clock.now).used, same.used, context('meter'));
    }
    // What unmarking brings back is the calculation without any locks.
    if (locks.length) store.commit({ kind: 'unmarkBilled', ids: locks.map(({ id }) => id) });
    assert.equal(store.snapshot().billing!.locks, undefined);
    store.close();
  }
  assert.ok(locked > 20 && changed > 10, JSON.stringify({ locked, changed }));
});

// Every tracked millisecond is billed, unbilled or in a billed period's change
// line, and never in two of them. Everything the app saves must also pass the
// checks of its own backups.
test('random timers, edits, undo, clock changes and billing count all time exactly once', (t) => {
  const setZone = useZone(t);
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-fuzz-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { marked: 0, changed: 0, undone: 0, overnight: 0, clockBack: 0, crossing: 0, budgets: 0 };
  const roundings = [
    null,
    { mode: 'off', increment: 15, scope: 'entry' },
    { mode: 'up', increment: 60, scope: 'entry' },
    { mode: 'up', increment: 60, scope: 'day' },
  ] as const;
  const budget = {
    ...{ minutes: 60_000_000, period: 'lifetime', basis: 'billable', overage: 'warn' },
    ...{ thresholds: [], desktop: false },
  } as Budget;
  for (let seed = 1; seed <= 60; seed++) {
    setZone(zones[seed % zones.length]);
    const { next, between, pick } = random(1000 + seed);
    const clock = { now: Date.parse('2026-03-25T09:00') + between(0, 12) * hour, steady: 0 };
    const store = new Tracker(
      ':memory:',
      () => clock.now,
      () => clock.steady,
    );
    const service = new Service(
      store,
      () => {},
      undefined,
      undefined,
      () => clock.now,
    );
    const backups = new Backups(join(dir, String(seed)), store, () => clock.now + clock.steady);
    const rounding = pick([...roundings]);
    const log: string[] = [];
    const context = (label: string) =>
      label + ' ' + JSON.stringify({ seed, rounding }) + '\n' + log.join('\n');
    const act = (action: Action) => {
      const { revision } = service.snapshot();
      log.push(new Date(clock.now).toString().slice(4, 24) + ' ' + JSON.stringify(action));
      try {
        service.dispatch(revision, action);
        return true;
      } catch (error) {
        log.push('  ' + (error as Error).message);
        // Only refusals meant for the user, never a failed check or a crash.
        assert.match(
          (error as Error).message,
          /already|future|after the start|clock|no unbilled|Stop the timer|through today|no longer|running/,
          context('refusal'),
        );
        return false;
      }
    };
    act({
      ...{ kind: 'create', name: 'Client', color: 0, icon: 0, start: false },
      billing: {
        effective: '2026-01-01',
        terms: { billable: true, rate: 100, currency: 'USD', rounding, budget },
      },
    });
    const pass = (ms: number) => {
      clock.now += ms;
      clock.steady += ms;
    };
    const dates = (first: number, last: number) => ({
      from: dateKey(addDays(clock.now, -Math.max(first, last))),
      to: dateKey(addDays(clock.now, -Math.min(first, last))),
    });
    const check = (backup: boolean) => {
      const data = store.snapshot();
      // A timer inside billed time has no length yet while the clock is behind.
      const timer = data.entries.find((e) => e.end === null);
      if (timer && data.billing!.locks?.some((l) => l.until > Math.max(timer.start, clock.now))) return;
      const range = {
        period: 'custom',
        from: dateKey(addDays(clock.now, -60)),
        to: dateKey(addDays(clock.now, 40)),
      } as const;
      const loaded = loadPeriod(live(store), range, 'report', clock.now);
      const { projects } = report(loaded, range, clock.now);
      const { rows } = reportRows(loaded, range, clock.now);
      const locks = data.billing!.locks ?? [];
      const charges = store.billedCharges(locks.map(({ id }) => id));
      const open = rows.filter((row) => row.billed === undefined);
      const changes = projects.flatMap((p) => p.billed?.periods.flatMap((b) => b.change ?? []) ?? []);
      seen.changed += changes.length;
      const total = (items: { tracked: number; billable: number }[], name: 'tracked' | 'billable') =>
        items.reduce((sum, item) => sum + item[name], 0);
      const all = [...charges, ...open, ...changes];
      const worked = data.entries.reduce((ms, e) => ms + Math.max(0, (e.end ?? clock.now) - e.start), 0);
      assert.equal(total(all, 'tracked'), worked, context('tracked'));
      for (const row of open)
        if (row.method !== 'daily')
          for (const lock of locks)
            assert.ok(row.end <= lock.from || row.start >= lock.until, context('billed and unbilled'));
      if (!timer) {
        // Each part outside billed time is charged like an entry of its own.
        let expected = 0;
        for (const entry of data.entries) {
          let { start } = entry;
          const around = locks.toSorted((a, b) => a.from - b.from);
          for (const lock of [...around, { from: entry.end!, until: Infinity }]) {
            if (lock.until <= start) continue;
            const length = Math.min(lock.from, entry.end!) - start;
            if (length > 0) expected += rounded(length, rounding ?? exact);
            start = Math.max(start, lock.until);
          }
        }
        const manual = data.entries.some((e) => e.billableMinutes !== undefined);
        if (rounding?.scope !== 'day' && !manual)
          assert.equal(total(open, 'billable'), expected, context('unbilled'));
        // Without rounding, billing in parts comes to the same as billing once.
        if (rounding?.mode !== 'up') {
          const { rows: plain } = reportRows(
            { ...data, billing: omit(data.billing!, 'locks') },
            range,
            clock.now,
          );
          assert.equal(total(all, 'billable'), total(plain, 'billable'), context('billable'));
        }
      }
      // A budget counts the same work through today, with a timer as if it stopped now.
      const tomorrow = addDays(dayStart(clock.now), 1);
      if ([...data.entries, ...charges].every((e) => (e.end ?? e.start) <= tomorrow)) {
        const stopped = loaded.entries.map((e) => ({ ...e, end: e.end ?? clock.now }));
        const { rows } = reportRows({ ...loaded, entries: stopped }, range, clock.now);
        const done = [...charges, ...rows.filter((row) => row.billed === undefined)];
        const [meter] = loadMeters(store, clock.now);
        assert.equal(usage(meter, clock.now).used, total(done, 'billable'), context('budget'));
        seen.budgets++;
      }
      if (!backup) return;
      const { file } = backups.create('manual');
      assert.deepEqual(readBackup(join(backups.folder, file)).data, data, context('backup'));
      rmSync(join(backups.folder, file));
    };
    let fresh = false;
    for (let step = 0; step < 30; step++) {
      const { entries, undo } = service.snapshot();
      const closed = entries.filter((e) => e.end !== null);
      // Bill, undo and correct finished work soon after it stops.
      const kinds = entries.some((e) => e.end === null)
        ? 'stop stop stop edit mark back forward'
        : fresh
          ? 'undo undo extend extend extend manual start back'
          : 'start start mark mark mark undo undo add edit edit delete unmark back';
      const kind = pick(kinds.split(' '));
      fresh = false;
      const manual = next() < 0.3 ? between(0, 300) : undefined;
      if (kind === 'start') act({ kind: 'start', id: 1 });
      else if (kind === 'stop') act({ kind: 'stop', id: 1 });
      else if (kind === 'undo' && undo) seen.undone += +act({ kind: 'undo', id: undo.id });
      else if (kind === 'add') {
        const start = clock.now - between(0, 6 * 24 * 60) * minute;
        const end = start + between(1, 900) * minute;
        act({ kind: 'save', projectId: 1, start, end, note: '', billableMinutes: manual });
      } else if (kind === 'edit' && closed.length) {
        const entry = next() < 0.6 ? closed[0] : pick(closed);
        const [a, b] = [between(-300, 300), between(-300, 400)].map((n) => (next() < 0.5 ? n * minute : 0));
        act({
          ...entry,
          kind: 'save',
          start: entry.start + a,
          end: entry.end! + b,
          ...(next() < 0.4 && { billableMinutes: manual ?? null }),
        });
      } else if (kind === 'extend' && closed.length)
        act({
          ...closed[0],
          kind: 'save',
          end: Math.min(clock.now, closed[0].end! + between(1, 600) * minute),
        });
      else if (kind === 'manual') {
        // Start inside billed time and end after it.
        const { until } = pick(store.snapshot().billing!.locks!);
        const start = until - between(1, 300) * minute;
        const end = Math.min(clock.now, until + between(1, 300) * minute);
        act({ kind: 'save', projectId: 1, start, end, note: '', billableMinutes: between(0, 300) });
      } else if (kind === 'delete' && closed.length) act({ kind: 'delete', id: pick(closed).id });
      else if (kind === 'mark') {
        const chosen = dates(between(0, 4), pick([0, 0, 0, 1, between(0, 4)]));
        if (act({ kind: 'markBilled', projectIds: [1], ...chosen })) {
          seen.marked++;
          check(true);
          // The dates hold no further charge, and nothing changed yet.
          assert.equal(act({ kind: 'markBilled', projectIds: [1], ...chosen }), false, context('again'));
          fresh = true;
        }
      } else if (kind === 'unmark') {
        const lock = store.snapshot().billing!.locks?.at(-1);
        if (lock) act({ kind: 'unmarkBilled', ids: [lock.id] });
      } else if (kind === 'back') {
        clock.now -= pick([1000, 3000, 20 * minute, 3 * hour, 26 * hour]);
        seen.clockBack++;
      } else if (kind === 'forward') pass(between(1, 40) * hour);
      pass(pick([0, 1000, between(1, 600) * minute]));
      const { billing } = store.snapshot();
      for (const e of store.snapshot().entries) {
        if (dateKey(e.start) !== dateKey((e.end ?? clock.now) - 1)) seen.overnight++;
        if (billing!.locks?.some((l) => e.start < l.until && (e.end ?? clock.now) > l.until)) seen.crossing++;
      }
      check(step % 10 === 0);
    }
    store.close();
  }
  assert.ok(
    Object.values(seen).every((n) => n > 40),
    JSON.stringify(seen),
  );
});

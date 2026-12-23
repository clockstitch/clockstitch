import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Backups, readBackup } from '../src/backups';
import { dateKey, hasBillableProject, hasBillingIn, hour, openToRoutine, type Period } from '../src/billing';
import { calendarFor, savedZone, systemZone } from '../src/billing-calendar';
import { reportCsv } from '../src/billing-csv';
import { initialTerms, type BillingTerms, type Budget } from '../src/billing-model';
import { loadPeriod, report } from '../src/billing-report';
import { claimAlerts, loadMeters, usage } from '../src/budget';
import { BudgetMonitor } from '../src/budget-monitor';
import { minute } from '../src/duration';
import { ledger } from '../src/ledger';
import { migrate, schemaVersion } from '../src/migrations';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const budget: Budget = {
  minutes: 120,
  period: 'week',
  basis: 'billable',
  overage: 'review',
  thresholds: [],
  desktop: false,
};
const daily = { mode: 'up', increment: 60, scope: 'day' } as const;
const perEntry = { ...daily, scope: 'entry' } as const;
const terms: BillingTerms = { billable: true, rate: 100, currency: 'USD', rounding: daily, budget };
const create = { kind: 'create', name: 'Client', color: 0, icon: 0, start: false } as const;
const update = { kind: 'update', id: 1, name: 'Client', color: 0, icon: 0 } as const;

// These cases use instants with an offset, so the machine zone never matters.
function setZone(t: TestContext, zone: string) {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = zone;
}
function profile(t: TestContext, values: Partial<BillingTerms> = {}, at = '2026-06-10T12:00:00Z') {
  setZone(t, 'America/New_York');
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-locks-'));
  const path = join(dir, 'clockstitch.sqlite');
  const clock = { now: Date.parse(at) };
  const store = new Tracker(path, () => clock.now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const billing = (values: Partial<BillingTerms>, effective = '2026-01-01') => ({
    effective,
    terms: { ...terms, ...values },
  });
  store.commit({ ...create, billing: billing(values) });
  const save = (start: string, end: string, projectId = 1) => {
    return store.commit({
      kind: 'save',
      projectId,
      start: Date.parse(start + '-04:00'),
      end: Date.parse(end + '-04:00'),
      note: 'Private',
    })!.changed[0];
  };
  const view = (date = '2026-05-10', period: Period = 'month') => {
    const query = { day: Date.parse(date + 'T00:00'), period };
    const data = loadPeriod(store, query, 'report', clock.now);
    return { ...report(data, query, clock.now), csv: reportCsv(data, query, clock.now, false) };
  };
  const mark = (from: string, to: string, projectIds = [1]) =>
    store.commit({ kind: 'markBilled', from, to, projectIds });
  const locks = () => store.snapshot().billing!.locks ?? [];
  return { store, clock, path, dir, save, view, mark, locks, billing };
}
type Profile = ReturnType<typeof profile>;
function decide({ store, view }: Profile, decision: 'bill' | 'exclude' = 'bill') {
  for (const { projectId, overages } of view().projects)
    for (const { reviewKey: key } of overages)
      if (key) store.commit({ kind: 'reviewBilling', projectId, key, decision });
}
const figures = ({ totals }: ReturnType<Profile['view']>) => ({
  billable: totals.billable / hour,
  earned: (totals.earnings.USD ?? 0) / 100,
  pending: totals.pending / hour,
});
function work({ save }: Profile) {
  save('2026-05-05T17:00', '2026-05-05T17:40');
  save('2026-05-05T19:30', '2026-05-05T19:50');
  save('2026-05-06T10:00', '2026-05-06T12:00');
}

test('an approved overage keeps its amount after a move to another time zone and a new week start', (t) => {
  const p = profile(t);
  work(p);
  assert.deepEqual(figures(p.view()), { billable: 3, earned: 200, pending: 1 });
  decide(p);
  const billed = { billable: 3, earned: 300, pending: 0 };
  assert.deepEqual(figures(p.view()), billed);
  assert.equal(p.view().zone, undefined);
  p.store.commit({ kind: 'settings', key: 'sundayStart', value: true });
  assert.deepEqual(figures(p.view()), billed);
  for (const zone of ['Europe/Berlin', 'Asia/Tokyo', 'Pacific/Pago_Pago']) {
    process.env.TZ = zone;
    assert.deepEqual(figures(p.view()), billed, zone);
    assert.equal(dateKey(p.view().from), '2026-05-01');
    assert.ok(p.view().zone);
  }
  // Only an explicit change of the billing time zone moves work between days.
  p.store.commit({ kind: 'billingZone', zone: 'Europe/Berlin' });
  assert.equal(figures(p.view()).billable, 4);
  p.store.commit({ kind: 'billingZone', zone: 'America/New_York' });
  assert.deepEqual(figures(p.view()), billed);
  assert.throws(() => p.store.commit({ kind: 'billingZone', zone: 'Mars/Olympus' }));
  assert.throws(() => p.store.commit({ kind: 'billingZone', zone: '../etc' }));
});

test('a new week start keeps past budget weeks and shortens the running one', (t) => {
  const p = profile(t);
  // A Wednesday. The next Sunday-first week starts on June 14.
  const weeks = () => p.store.snapshot().billing!.weeks;
  const week = (at: string) => {
    const meter = loadMeters(p.store, Date.parse(at + 'T12:00'))[0];
    return [meter.from, meter.until].map(dateKey);
  };
  const set = (value: boolean) => p.store.commit({ kind: 'settings', key: 'sundayStart', value });
  assert.deepEqual(week('2026-06-10'), ['2026-06-08', '2026-06-15']);
  assert.equal(set(true), undefined, 'the dated history needs a complete snapshot');
  assert.deepEqual(weeks(), [
    { effective: '1970-01-01', sunday: false },
    { effective: '2026-06-10', sunday: true },
  ]);
  assert.deepEqual(week('2026-06-01'), ['2026-06-01', '2026-06-08']);
  assert.deepEqual(week('2026-06-10'), ['2026-06-08', '2026-06-14']);
  assert.deepEqual(week('2026-06-14'), ['2026-06-14', '2026-06-21']);
  // Changing back before it starts leaves no trace.
  set(false);
  assert.equal(weeks(), undefined);
  set(true);
  p.clock.now = Date.parse('2026-06-24T12:00');
  set(false);
  assert.deepEqual(
    weeks()!.map((w) => w.effective),
    ['1970-01-01', '2026-06-10', '2026-06-24'],
  );
  assert.deepEqual(week('2026-06-24'), ['2026-06-21', '2026-06-28']);
  assert.deepEqual(week('2026-06-28'), ['2026-06-28', '2026-06-29']);
  assert.deepEqual(week('2026-06-30'), ['2026-06-29', '2026-07-06']);
});

test('profiles without billing keep following the computer and store no history', (t) => {
  setZone(t, 'Europe/Berlin');
  const store = new Tracker(':memory:');
  t.after(() => store.close());
  store.commit(create);
  assert.ok(store.commit({ kind: 'settings', key: 'sundayStart', value: true })?.setting);
  store.commit({ kind: 'rounding', effective: '2026-01-01', rounding: daily });
  assert.equal(store.snapshot().billing!.zone, undefined);
  const tracked = { ...initialTerms, budget: { ...budget, basis: 'tracked' as const } };
  store.commit({ ...update, billing: { effective: '2026-01-01', terms: tracked } });
  assert.equal(store.snapshot().billing!.zone, 'Europe/Berlin');
  assert.equal(store.snapshot().billing!.weeks, undefined);
});

test('an upgrade and an old backup keep decisions stored under local midnights', (t) => {
  const p = profile(t);
  work(p);
  const [{ reviewKey }] = p.view().projects[0].overages;
  const parts = reviewKey!.split('|');
  assert.deepEqual([parts[0], parts[1], parts[4]], ['2026-05-04', '2026-05-11', '2026-05-06']);
  // The keys of a version that used local timestamps, decided in this zone or another.
  const legacy = (offset: string) =>
    parts.map((part) => (/^\d{4}-/.test(part) ? Date.parse(part + 'T00:00' + offset) : part)).join('|');
  const lifetime =
    '0|Infinity|billable|60|' +
    parts
      .slice(4)
      .join('|')
      .replace('2026-05-06', String(Date.parse('2026-05-06T00:00-04:00')));
  for (const [offset, decision] of [
    ['-04:00', 'bill'],
    ['+02:00', 'bill'],
    ['+13:00', 'bill'],
    ['-10:00', 'exclude'],
  ] as const) {
    const db = new DatabaseSync(p.path);
    db.exec('DELETE FROM billing_reviews; DELETE FROM billing_zone; PRAGMA user_version=6');
    const add = db.prepare('INSERT INTO billing_reviews VALUES(1,?,?)');
    add.run(legacy(offset), decision);
    add.run(lifetime, 'exclude');
    add.run('unrelated', 'bill');
    db.close();
    const saved = p.store.snapshot();
    const upgraded = new Tracker(p.path, () => p.clock.now);
    try {
      const { zone, reviews } = upgraded.snapshot().billing!;
      assert.equal(zone, 'America/New_York');
      assert.deepEqual(
        reviews.map((r) => r.key).sort(),
        [reviewKey, 'lifetime|lifetime|billable|60|' + parts.slice(4).join('|'), 'unrelated'].sort(),
      );
      assert.deepEqual(figures(p.view()), {
        billable: 3,
        earned: decision === 'bill' ? 300 : 200,
        pending: 0,
      });
      // Restoring a backup in an older format converts the same way.
      upgraded.replace(saved, p.clock.now, true);
      assert.equal(figures(p.view()).pending, 0);
    } finally {
      upgraded.close();
    }
  }
  // Different work never inherits a decision, however it was stored.
  const [, , entry] = p.store.snapshot().entries.toSorted((a, b) => a.start - b.start);
  p.store.commit({ ...entry, kind: 'save', end: entry.end! + minute });
  assert.equal(figures(p.view()).pending, 2);
});

test('billed charges ignore later rates, rounding, time zones, week starts and entries', (t) => {
  const p = profile(t);
  work(p);
  assert.throws(() => p.mark('2026-05-01', '2026-05-31'), /Review the overages for Client/);
  decide(p);
  const before = p.view();
  p.mark('2026-05-01', '2026-05-31');
  const [lock] = p.locks();
  assert.deepEqual(
    [lock.start, lock.end, lock.from, lock.until],
    ['2026-05-01', '2026-05-31', Date.parse('2026-05-01T00:00-04:00'), Date.parse('2026-06-01T00:00-04:00')],
  );
  const marked = p.view();
  assert.deepEqual(marked.totals, before.totals);
  assert.deepEqual(marked.trend, before.trend);
  assert.deepEqual(marked.budgets, before.budgets);
  assert.deepEqual(marked.projects[0].billed, {
    periods: [{ id: 1, start: '2026-05-01', end: '2026-05-31', created: p.clock.now }],
    open: { count: 0, billable: 0, earnings: {} },
  });
  assert.equal(marked.projects[0].overages[0].reviewKey, undefined);
  assert.equal(marked.csv, before.csv.replaceAll('"unbilled"', '"billed"'));
  assert.doesNotMatch(marked.csv, /Private/);

  p.store.commit({ ...update, billing: p.billing({ rate: 250, currency: 'EUR', rounding: null }) });
  p.store.commit({ kind: 'billingZone', zone: 'Asia/Tokyo' });
  p.store.commit({ kind: 'settings', key: 'sundayStart', value: true });
  p.store.commit({ kind: 'archive', id: 1, archived: true });
  assert.deepEqual(p.view().totals, before.totals);
  assert.equal(p.view().csv, marked.csv);
  assert.equal(p.view().projects[0].billed!.periods[0].change, undefined, 'only entries count as changes');
  p.store.commit({ kind: 'archive', id: 1, archived: false });
  p.store.commit({ kind: 'billingZone', zone: 'America/New_York' });
  p.store.commit({ ...update, billing: p.billing({}) });

  // A note is not a change, and undoing a deletion restores the same work.
  const [first] = p.store.snapshot().entries;
  p.store.commit({ ...first, kind: 'save', note: 'Edited' });
  assert.equal(p.view().projects[0].billed!.periods[0].change, undefined);
  p.store.commit({ kind: 'delete', id: first.id });
  const deleted = p.view();
  assert.deepEqual(deleted.totals, before.totals);
  assert.deepEqual(deleted.projects[0].billed!.periods[0].change, {
    tracked: -2 * hour,
    billable: -2 * hour,
    earnings: { USD: -20000 },
  });
  assert.match(deleted.csv, /"billed-changed"/);
  p.store.commit({ kind: 'save', projectId: 1, start: first.start, end: first.end, note: '' });
  assert.equal(p.view().projects[0].billed!.periods[0].change, undefined);

  // New work inside the billed dates is reported as a difference, even on a day
  // that had none, and only counts once the period is unmarked.
  p.save('2026-05-20T09:00', '2026-05-20T10:30');
  const added = p.view('2026-05-20', 'day');
  assert.equal(added.totals.billable, 0);
  assert.deepEqual(added.projects[0].billed!.periods[0].change, {
    tracked: 1.5 * hour,
    billable: 2 * hour,
    earnings: { USD: 20000 },
  });
  assert.throws(() => p.mark('2026-05-20', '2026-05-20'), /no unbilled charges/);
  p.store.commit({ kind: 'unmarkBilled', ids: [1] });
  assert.deepEqual(figures(p.view()), { billable: 5, earned: 500, pending: 0 });
  assert.throws(() => p.store.commit({ kind: 'unmarkBilled', ids: [1] }), /no longer marked/);
});

test('deleting an empty project says how much billed work goes with it and removes all of it', (t) => {
  const p = profile(t);
  const entry = p.save('2026-05-04T09:00', '2026-05-04T10:00');
  p.mark('2026-05-01', '2026-05-31');
  p.store.commit({ kind: 'delete', id: entry.id });
  assert.deepEqual(p.store.projectUse(1), { entries: false, billed: 1, billedMs: hour });
  assert.equal(p.store.projectUse(2).billed, 0);
  p.store.commit({ kind: 'deleteProject', id: 1 });
  assert.equal(p.store.snapshot().projects.length, 0);
  p.store.close();
  const db = new DatabaseSync(p.path, { readOnly: true });
  for (const table of ['billing_locks', 'billing_charges', 'billing_policies', 'billing_reviews'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n, 0, table);
  db.close();
});

test('marking covers finished work up to now, fills gaps and never locks a timer or an empty period', (t) => {
  const p = profile(t, { budget: null });
  work(p);
  p.save('2026-06-10T07:00', '2026-06-10T07:40');
  p.store.commit({ kind: 'start', id: 1 });
  p.clock.now += minute;
  assert.throws(() => p.mark('2026-06-01', '2026-06-10'), /Stop the timer for Client/);
  // A timer started today does not hold up last month.
  p.mark('2026-05-06', '2026-05-06');
  p.mark('2026-05-01', '2026-05-31');
  assert.deepEqual(
    p.locks().map((lock) => [lock.start, lock.end]),
    [
      ['2026-05-06', '2026-05-06'],
      ['2026-05-01', '2026-05-05'],
    ],
    'the empty part after May 6 stays open',
  );
  assert.throws(() => p.mark('2026-05-01', '2026-05-31'), /no unbilled/);
  assert.throws(() => p.mark('2026-06-01', '2026-06-11'), /through today/);
  assert.throws(() => p.mark('2026-06-02', '2026-06-01'), /through today/);
  assert.throws(() => p.mark('2026-05-01', '2026-05-31', [9]), /no longer exists/);
  p.clock.now += 4 * minute;
  p.store.commit({ kind: 'stop', id: 1 });
  p.mark('2026-06-01', '2026-06-10');
  assert.equal(p.locks()[2].until, p.clock.now);
  // Later work today stays open. The day still rounds up to the hour only once.
  p.store.commit({ kind: 'start', id: 1 });
  p.clock.now += 15 * minute;
  assert.equal(p.view('2026-06-10', 'day').totals.running, 15 * minute);
  p.store.commit({ kind: 'stop', id: 1 });
  let today = p.view('2026-06-10', 'day');
  assert.equal(today.totals.tracked, hour);
  assert.equal(today.totals.billable, hour);
  assert.equal(today.projects[0].billed!.open.billable, 0);
  p.store.commit({ kind: 'start', id: 1 });
  p.clock.now += minute;
  p.store.commit({ kind: 'stop', id: 1 });
  today = p.view('2026-06-10', 'day');
  assert.deepEqual(today.projects[0].billed!.open, { count: 1, billable: hour, earnings: { USD: 10000 } });
  const billing = { ...p.store.snapshot().billing!, locks: undefined };
  const query = { day: p.clock.now, period: 'day' } as const;
  const unlocked = report({ ...p.store.snapshot(), billing }, query, p.clock.now);
  assert.equal(today.totals.billable, unlocked.totals.billable);
  // The database refuses an overlap even if a caller skips the plan.
  const db = new DatabaseSync(p.path);
  try {
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO billing_locks(projectId,start,end,opens,closes,created,entries) SELECT projectId,start,end,opens,closes,1,'x' FROM billing_locks WHERE id=1",
          )
          .run(),
      /UNIQUE/,
    );
  } finally {
    db.close();
  }
  assert.throws(() => ledger(p.store.snapshot(), 0, p.clock.now, p.clock.now), /not loaded/);
});

test('an overnight entry is billed once across the edge of billed work, even after new rounding rules', (t) => {
  for (const [first, second] of [
    [perEntry, daily],
    [daily, perEntry],
    [perEntry, perEntry],
  ]) {
    for (const [from, to] of [
      ['2026-05-01', '2026-05-31'],
      ['2026-06-01', '2026-06-02'],
    ]) {
      const p = profile(t, { budget: null, rounding: first });
      p.save('2026-05-31T22:00', '2026-06-01T02:00');
      p.save('2026-06-02T09:00', '2026-06-02T10:00');
      p.mark(from, to);
      p.store.commit({ ...update, billing: p.billing({ budget: null, rounding: second }) });
      const billable = ['2026-05-31', '2026-06-01'].map((day) => p.view(day, 'day').totals.billable / hour);
      // The whole entry is billed with its first date. Marking only its last
      // date leaves it unbilled, under the current rules.
      const whole = first === perEntry && (from === '2026-05-01' || second === perEntry);
      const expected = whole ? [4, 0] : [2, 2];
      assert.deepEqual(billable, expected, JSON.stringify([first.scope, second.scope, from]));
      p.mark('2026-05-01', '2026-06-02');
      assert.deepEqual(
        ['2026-05-31', '2026-06-01'].map((day) => p.view(day, 'day').totals.billable / hour),
        expected,
      );
      assert.equal(p.view('2026-06-02', 'day').totals.billable, hour);
    }
  }
});

test('billed hours count toward a budget exactly as billed, and live timers continue from them', (t) => {
  const p = profile(t, { budget: { ...budget, period: 'month', minutes: 300, overage: 'cap' } });
  p.save('2026-06-01T09:00', '2026-06-01T12:00');
  p.mark('2026-06-01', '2026-06-05');
  const capped = p.billing({ rounding: { ...daily, increment: 1440 }, budget: null });
  // A later daily increment of 24 hours would use up the whole budget.
  p.store.commit({
    ...update,
    billing: {
      ...capped,
      terms: { ...capped.terms, budget: { ...budget, period: 'month', minutes: 300, overage: 'cap' } },
    },
  });
  assert.equal(loadMeters(p.store, p.clock.now)[0].used, 3 * hour);
  assert.equal(p.view('2026-06-05').budgets[0].used, 3 * hour);
  p.store.commit({
    ...update,
    billing: p.billing({ budget: { ...budget, period: 'month', minutes: 300, overage: 'cap' } }),
  });
  p.store.commit({ kind: 'start', id: 1 });
  p.clock.now += 2.5 * hour;
  assert.equal(usage(loadMeters(p.store, p.clock.now)[0], p.clock.now).used, 6 * hour);
  p.store.commit({ kind: 'stop', id: 1 });
  assert.equal(loadMeters(p.store, p.clock.now)[0].used, 6 * hour);
  const june = p.view('2026-06-10');
  assert.equal(june.totals.eligible, 5 * hour);
  assert.equal(june.totals.capped, hour);
  assert.deepEqual(june.projects[0].billed!.open.earnings, { USD: 20000 });
  p.mark('2026-06-01', '2026-06-10');
  assert.equal(p.view('2026-06-10').totals.capped, hour);
  // A tracked allowance adds up saved and open time the same way.
  p.store.commit({
    ...update,
    billing: p.billing({ budget: { ...budget, basis: 'tracked', period: 'lifetime' } }),
  });
  p.store.commit({ kind: 'delete', id: 1 });
  assert.equal(loadMeters(p.store, p.clock.now)[0].used, 5.5 * hour);
  assert.equal(p.view('2026-06-10', 'day').projects[0].meter!.used, 5.5 * hour);
});

test('reports and exports show billing for the dates it applied to', (t) => {
  const p = profile(t, { budget: null });
  work(p);
  const shown = (day: string, period: Period = 'month') =>
    hasBillingIn(p.store.snapshot(), { day: Date.parse(day + 'T00:00'), period });
  assert.match(p.view().csv, /Estimated amount/);
  const { csv } = p.view();
  p.store.commit({ kind: 'archive', id: 1, archived: true });
  assert.equal(hasBillableProject(p.store.snapshot(), p.clock.now), false);
  assert.equal(shown('2026-05-01'), true);
  assert.equal(p.view().csv, csv);
  p.store.commit({ kind: 'archive', id: 1, archived: false });
  p.store.commit({ ...update, billing: { effective: '2026-05-20', terms: initialTerms } });
  assert.equal(hasBillableProject(p.store.snapshot(), p.clock.now), false);
  assert.equal(p.view().csv, csv);
  assert.equal(shown('2026-05-19', 'day'), true);
  assert.equal(shown('2026-05-20', 'day'), false);
  assert.equal(shown('2026-05-20', 'week'), true);
  assert.equal(shown('2026-06-01'), false);
  assert.equal(shown('2025-12-31'), false);
  assert.match(p.view('2026-06-01').csv, /^\uFEFF"Project","Local date","Tracked hours"/);
  // Billed work stays visible after its terms are gone.
  p.mark('2026-05-01', '2026-05-06');
  p.store.commit({ ...update, billing: { effective: '2026-01-01', terms: initialTerms } });
  assert.equal(shown('2026-05-01'), true);
  assert.equal(shown('2026-05-05', 'day'), true);
  assert.equal(shown('2026-04-01'), false);
  assert.equal(p.view().totals.earnings.USD, 30000);
  assert.equal(hasBillingIn({ settings: p.store.snapshot().settings }, { day: 0, period: 'day' }), false);
});

test('a currency missing from this app version can be read, kept and priced, but not newly chosen', (t) => {
  const p = profile(t);
  work(p);
  const db = new DatabaseSync(p.path);
  db.exec("UPDATE billing_policies SET terms=replace(terms,'USD','DEM')");
  db.close();
  assert.equal(Intl.supportedValuesOf('currency').includes('DEM'), false);
  const service = new Service(p.store, () => {});
  assert.equal(service.snapshot().billing!.policies[0].terms.currency, 'DEM');
  assert.equal(p.view().totals.earnings.DEM, 20000);
  const change = p.billing({ currency: 'DEM', rate: 90 });
  p.store.commit({ ...update, billing: change });
  assert.equal(p.view().totals.earnings.DEM, 18000);
  assert.throws(() => p.store.commit({ ...create, name: 'New', billing: change }), /supported currency/);
  assert.throws(
    () => p.store.commit({ ...update, billing: p.billing({ currency: 'XQQ' }) }),
    /supported currency/,
  );
  assert.throws(() => p.store.commit({ ...update, billing: p.billing({ currency: 'usd' }) }));
  const backups = new Backups(p.dir, p.store, () => p.clock.now);
  const { file } = backups.create('manual');
  assert.deepEqual(readBackup(join(backups.folder, file)).data, p.store.snapshot());
});

test('a saved amount keeps its value when a currency changes its decimal places', (t) => {
  const p = profile(t, { budget: null });
  work(p);
  p.mark('2026-05-01', '2026-05-31');
  const db = new DatabaseSync(p.path);
  db.exec('UPDATE billing_charges SET digits=0, amount=amount/100');
  db.close();
  assert.equal(p.view().totals.earnings.USD, 30000);
});

test('automatic assistant changes ask before touching billed days', (t) => {
  const p = profile(t, { budget: { ...budget, overage: 'warn' } });
  work(p);
  p.save('2026-06-09T09:00', '2026-06-09T10:00');
  const open = (day: string) => openToRoutine(p.store.snapshot(), 1, Date.parse(day + 'T12:00'), p.clock.now);
  assert.equal(open('2026-06-09'), true);
  assert.equal(open('2026-05-06'), false, 'an earlier budget week has ended');
  p.mark('2026-06-08', '2026-06-09');
  assert.equal(open('2026-06-09'), false);
  assert.equal(open('2026-06-10'), true);
});

test('budget checks also start a new day in the billing time zone', async (t) => {
  const p = profile(t);
  process.env.TZ = 'Asia/Tokyo';
  p.clock.now = Date.parse('2026-06-10T23:59:00-04:00');
  let loads = 0;
  const monitor = new BudgetMonitor({
    clock: () => p.clock.now,
    snapshot: () => ({ ...p.store.current(), revision: 1, pending: null }),
    load: async (now) => {
      loads++;
      return loadMeters(p.store, now);
    },
    claim: (keys) => keys,
    publish: () => {},
  });
  await monitor.tick();
  await monitor.tick();
  assert.equal(loads, 1);
  p.clock.now += 2 * minute;
  await monitor.tick();
  assert.equal(loads, 2);
  const [meter] = monitor.current!.meters;
  assert.equal(dateKey(meter.from), '2026-06-08');
  assert.equal(meter.instants!.from, Date.parse('2026-06-08T00:00-04:00'));
  monitor.close();
  // The receipt for a crossing does not depend on the computer either.
  const alert = (zone: string) => {
    process.env.TZ = zone;
    const [meter] = loadMeters(p.store, p.clock.now);
    return claimAlerts([{ ...meter, used: 3 * hour }], p.clock.now, new Set(), (keys) =>
      p.store.claimBudgetAlerts(keys),
    ).length;
  };
  assert.deepEqual(['America/New_York', 'Asia/Tokyo', 'UTC'].map(alert), [1, 0, 0]);
});

// Everything a new profile can hold, for the backup checks below.
function complete(t: TestContext) {
  const p = profile(t);
  work(p);
  decide(p);
  p.save('2026-05-31T22:00', '2026-06-01T02:00');
  p.store.commit({ ...create, name: 'Second', billing: p.billing({ budget: null, rounding: perEntry }) });
  p.save('2026-05-31T22:00', '2026-06-01T02:00', 2);
  p.save('2026-06-09T22:00', '2026-06-09T23:00', 2);
  p.store.commit({ kind: 'settings', key: 'sundayStart', value: true });
  p.mark('2026-05-01', '2026-05-10');
  p.mark('2026-05-01', '2026-05-31', [2]);
  p.mark('2026-06-01', '2026-06-10', [2]);
  const backups = new Backups(p.dir, p.store, () => p.clock.now++);
  return { ...p, backups };
}
const chargesOf = (store: Tracker) =>
  store.billedCharges((store.snapshot().billing?.locks ?? []).map((lock) => lock.id));

test('format 4 restores billed work, the time zone and dated weeks on another computer', (t) => {
  const p = complete(t);
  const { store, backups } = p;
  const before = store.snapshot();
  const charges = chargesOf(store);
  const view = p.view();
  assert.equal(p.locks().length, 3);
  assert.equal(backups.automatic(before), true);
  assert.equal(backups.automatic(store.snapshot()), false);
  assert.equal(new Backups(p.dir, store, () => p.clock.now++).automatic(store.current()), false);
  const { file, checksum, created } = backups.create('manual');
  const path = join(backups.folder, file);
  const raw = new DatabaseSync(path, { readOnly: true });
  const rows = raw.prepare('SELECT * FROM billing_charges ORDER BY lockId,n').all();
  assert.equal(raw.prepare('PRAGMA user_version').get()!.user_version, 4);
  raw.close();
  const { projects, entries, settings, billing } = before;
  const { seconds, shortcuts, sundayStart } = settings;
  const stream = [4, created, 'manual', projects, entries, seconds, shortcuts, sundayStart, billing, rows];
  assert.equal(checksum, createHash('sha256').update(JSON.stringify(stream)).digest('hex'));
  assert.deepEqual(readBackup(path).data, before);
  // A change to a saved charge alone needs a new automatic backup.
  store.commit({ kind: 'unmarkBilled', ids: [3] });
  assert.equal(backups.automatic(store.current()), true);

  process.env.TZ = 'Asia/Tokyo';
  const state = { revision: 1, pending: null };
  backups.restore(backups.select(file, state).token, true, state);
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(chargesOf(store), charges);
  assert.deepEqual(p.view().totals, view.totals);
  assert.equal(p.view().csv, view.csv);
  // IDs are never reused for new billed work.
  assert.equal(calendarFor(store.snapshot().billing!.zone).zoned, true);
  store.commit({ kind: 'unmarkBilled', ids: [3] });
  p.mark('2026-06-01', '2026-06-10', [2]);
  assert.equal(p.locks().at(-1)!.id, 4);
});

test('a custom project order and plain profiles keep the oldest format that holds them', (t) => {
  const { store, backups, path } = complete(t);
  const version = () => {
    const copy = new DatabaseSync(join(backups.folder, backups.create('manual').file), { readOnly: true });
    try {
      const names = copy.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
      return [
        copy.prepare('PRAGMA user_version').get()!.user_version,
        names.filter((row) => /^billing_/.test(String(row.name))).length,
      ];
    } finally {
      copy.close();
    }
  };
  assert.deepEqual(version(), [4, 8]);
  store.commit({ kind: 'reorder', ids: [2, 1] });
  const { file } = backups.create('manual');
  assert.deepEqual(readBackup(join(backups.folder, file)).data, store.snapshot());
  assert.deepEqual(version(), [4, 8]);
  const db = new DatabaseSync(path);
  db.exec('DELETE FROM billing_locks; DELETE FROM billing_weeks; DELETE FROM billing_zone');
  assert.deepEqual(version(), [3, 4]);
  db.exec('UPDATE projects SET position=id');
  assert.deepEqual(version(), [2, 4]);
  db.exec('DELETE FROM billing_policies; DELETE FROM billing_reviews');
  assert.deepEqual(version(), [1, 0]);
  db.close();
});

test('format 4 rejects damaged, overlapping, orphaned and invalid billed work under a forged checksum', (t) => {
  const { store, backups } = complete(t);
  const before = store.snapshot();
  const tamper = (sql: string) => {
    const { file, created } = backups.create('manual');
    const path = join(backups.folder, file);
    const copy = new DatabaseSync(path, { enableForeignKeyConstraints: false });
    try {
      copy.exec(sql);
      try {
        const data = Tracker.readData(copy);
        const { seconds, shortcuts, sundayStart } = data.settings;
        const rows = copy.prepare('SELECT * FROM billing_charges ORDER BY lockId,n').all();
        const { projects, entries, billing } = data;
        const stream = [
          4,
          created,
          'manual',
          projects,
          entries,
          seconds,
          shortcuts,
          sundayStart,
          billing,
          rows,
        ];
        const checksum = createHash('sha256').update(JSON.stringify(stream)).digest('hex');
        copy.prepare('UPDATE clockstitch_backup SET checksum=?').run(checksum);
      } catch {
        // Some damage already fails to load. The backup reader must refuse it too.
      }
    } finally {
      copy.close();
    }
    return () => readBackup(path);
  };
  assert.deepEqual(tamper('SELECT 1')().data, before, 'the forged checksum itself is accepted');
  const bare = (table: string) =>
    `CREATE TABLE temp_copy AS SELECT * FROM ${table}; DROP TABLE ${table};
     ALTER TABLE temp_copy RENAME TO ${table};`;
  for (const sql of [
    "UPDATE billing_zone SET zone='../../etc'",
    bare('billing_zone') + "INSERT INTO billing_zone VALUES(2,'UTC')",
    bare('billing_zone') + "INSERT INTO billing_zone VALUES(1,'UTC')",
    'DELETE FROM billing_zone',
    'DROP TABLE billing_zone',
    'DROP TABLE billing_charges',
    'PRAGMA user_version=3; UPDATE clockstitch_backup SET version=3',
    bare('billing_weeks') + 'UPDATE billing_weeks SET sunday=2',
    bare('billing_weeks') + 'INSERT INTO billing_weeks SELECT * FROM billing_weeks',
    "UPDATE billing_weeks SET effective='tomorrow' WHERE sunday=1",
    'UPDATE billing_locks SET projectId=9 WHERE id=1',
    // Lock 3 starts where lock 2 ends.
    'UPDATE billing_locks SET opens=opens-1 WHERE id=3',
    bare('billing_locks') + 'INSERT INTO billing_locks SELECT * FROM billing_locks WHERE id=1',
    bare('billing_locks') + 'UPDATE billing_locks SET closes=opens WHERE id=1',
    "UPDATE billing_locks SET start='2026-04-20' WHERE id=1",
    "UPDATE billing_locks SET entries='none' WHERE id=1",
    'DELETE FROM billing_locks WHERE id=1',
    'DELETE FROM billing_charges WHERE lockId=1',
    'DELETE FROM billing_charges WHERE lockId=1 AND n=1',
    'UPDATE billing_charges SET lockId=8 WHERE lockId=1',
    bare('billing_charges') + 'INSERT INTO billing_charges SELECT * FROM billing_charges WHERE lockId=3',
    "UPDATE billing_charges SET date='2026-06-20' WHERE lockId=1",
    "UPDATE billing_charges SET currency='usd'",
    'UPDATE billing_charges SET amount=-1 WHERE amount IS NOT NULL',
    'UPDATE billing_charges SET amount=NULL',
    'UPDATE billing_charges SET rate=2000000 WHERE rate IS NOT NULL',
    'UPDATE billing_charges SET digits=9',
    'UPDATE billing_charges SET eligible=billable+1',
    'UPDATE billing_charges SET tracked=tracked+1 WHERE lockId=2',
    'UPDATE billing_charges SET tracked=0',
    'UPDATE billing_charges SET start=start-86400000',
    'UPDATE billing_charges SET entryId=1, groupSize=1 WHERE lockId=1',
    'UPDATE billing_charges SET status=NULL',
    'UPDATE billing_charges SET spans=1 WHERE lockId=1',
    bare('billing_charges') + "UPDATE billing_charges SET method='running'",
    bare('billing_charges') + "UPDATE billing_charges SET status='pending' WHERE status IS NOT NULL",
    bare('billing_charges') + "UPDATE billing_charges SET basis='other' WHERE basis IS NOT NULL",
    'ALTER TABLE billing_locks ADD COLUMN extra INTEGER',
    'CREATE INDEX extra ON billing_locks(created)',
    'CREATE TRIGGER t AFTER INSERT ON billing_locks BEGIN SELECT 1; END',
    bare('billing_zone') +
      "DROP TABLE billing_zone; CREATE TABLE billing_zone(id INTEGER CHECK(id=1 OR zone>''), zone TEXT)",
  ])
    assert.throws(tamper(sql), /intact/, sql);
  assert.deepEqual(store.snapshot(), before);
});

test('existing billing profiles record this computer when they upgrade', (t) => {
  const p = profile(t);
  work(p);
  const before = figures(p.view());
  const db = new DatabaseSync(p.path);
  db.exec(`DROP TABLE billing_charges; DROP TABLE billing_locks; DROP TABLE billing_weeks;
    DROP TABLE billing_zone; PRAGMA user_version=6`);
  db.close();
  process.env.TZ = 'Europe/Berlin';
  const upgraded = new Tracker(p.path, () => p.clock.now);
  try {
    assert.equal(upgraded.snapshot().billing!.zone, systemZone());
    assert.equal(upgraded.snapshot().billing!.zone, 'Europe/Berlin');
    assert.equal(upgraded.snapshot().billing!.weeks, undefined);
    process.env.TZ = 'America/New_York';
    assert.notDeepEqual(figures(p.view()), before, 'billing now stays in Berlin');
    const [item] = new Backups(p.dir, upgraded).status().items;
    assert.equal(readBackup(join(p.dir, 'Backups', item.file)).data.billing!.zone, undefined);
  } finally {
    upgraded.close();
  }
});

test('an upgrade that runs out of disk space says so, changes nothing and works on the next launch', (t) => {
  const p = profile(t);
  work(p);
  const db = new DatabaseSync(p.path);
  try {
    db.exec(`DROP TABLE billing_charges; DROP TABLE billing_locks; DROP TABLE billing_weeks;
      DROP TABLE billing_zone; PRAGMA user_version=6; VACUUM`);
    const pages = db.prepare('PRAGMA page_count').get()!.page_count;
    db.exec('PRAGMA max_page_count=' + pages);
    const schema = () => db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all();
    const before = schema();
    assert.throws(() => migrate(db, p.path), /The disk is full.*Nothing was changed.*Free up some space/);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(schema(), before);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 6);
    db.exec('PRAGMA max_page_count=100000');
    migrate(db, p.path);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, schemaVersion);
  } finally {
    db.close();
  }
  assert.equal(p.store.snapshot().billing!.zone, 'America/New_York');
});

test('a clock that was set back can move a start into billed time without changing what was billed', (t) => {
  setZone(t, 'America/New_York');
  // Just after midnight. Yesterday is billed to its end.
  let wall = Date.parse('2026-06-11T00:05:00-04:00');
  let steady = 0;
  const store = new Tracker(
    ':memory:',
    () => wall,
    () => steady,
  );
  t.after(() => store.close());
  const terms = { ...initialTerms, billable: true, rate: 100 };
  store.commit({ ...create, billing: { effective: '2026-01-01', terms } });
  store.commit({ kind: 'save', projectId: 1, start: wall - hour, end: wall - 30 * minute, note: '' });
  store.commit({ kind: 'markBilled', projectIds: [1], from: '2026-06-10', to: '2026-06-10' });
  const { locks } = store.snapshot().billing!;
  const charges = store.billedCharges([1]);
  const pass = (ms: number) => {
    wall += ms;
    steady += ms;
  };
  pass(minute);
  store.commit({ kind: 'start', id: 1 });
  pass(20 * minute);
  wall -= 15 * minute;
  pass(5 * minute);
  store.commit({ kind: 'stop', id: 1 });
  const [entry] = store.snapshot().entries;
  assert.equal(entry.end! - entry.start, 25 * minute);
  assert.ok(entry.start < locks![0].until && entry.end! > locks![0].until);
  assert.deepEqual(store.snapshot().billing!.locks, locks);
  assert.deepEqual(store.billedCharges([1]), charges);
  const query = { day: wall, period: 'week' } as const;
  const { projects, totals } = report(loadPeriod(store, query, 'report', wall), query, wall);
  const inside = locks![0].until - entry.start;
  assert.equal(projects[0].billed!.periods[0].change!.tracked, inside);
  assert.equal(totals.tracked, 30 * minute + 25 * minute - inside);
});

const unbilled = ({ projects }: ReturnType<Profile['view']>) => {
  const { count, billable, earnings } = projects[0].billed!.open;
  return { count, billable: billable / hour, earned: (earnings.USD ?? 0) / 100 };
};
const changesOf = ({ projects }: ReturnType<Profile['view']>) =>
  projects[0].billed!.periods.map(({ change }) => change);

test('work marked after the clock was set back is billed once, to its end', (t) => {
  for (const back of [3000, hour, 9 * hour, 16 * hour]) {
    const p = profile(t, { budget: null }, '2026-06-10T16:00:00-04:00');
    p.save('2026-06-10T14:00', '2026-06-10T16:00');
    p.clock.now -= back;
    p.mark('2026-06-10', '2026-06-10');
    assert.equal(p.locks()[0].until, Date.parse('2026-06-10T16:00:00-04:00'));
    assert.deepEqual(unbilled(p.view('2026-06-10', 'day')), { count: 0, billable: 0, earned: 0 });
    assert.throws(() => p.mark('2026-06-10', '2026-06-10'), /no unbilled charges/);
    const backups = new Backups(p.dir, p.store, () => p.clock.now);
    const { file } = backups.create('manual');
    assert.deepEqual(readBackup(join(backups.folder, file)).data, p.store.snapshot());
    // Later work on the same date stays unbilled.
    p.clock.now = Date.parse('2026-06-10T18:00:00-04:00');
    p.save('2026-06-10T16:00', '2026-06-10T17:00');
    const view = p.view('2026-06-10', 'day');
    assert.deepEqual(unbilled(view), { count: 1, billable: 1, earned: 100 });
    assert.deepEqual(changesOf(view), [undefined]);
  }
});

test('a billed period that ends before its charge can be backed up and restored, and is repaired', (t) => {
  const p = profile(t, { budget: null }, '2026-06-10T16:00:00-04:00');
  p.save('2026-06-10T14:00', '2026-06-10T16:00');
  p.mark('2026-06-10', '2026-06-10');
  const [saved] = p.locks();
  const shorten = (hours: number) => {
    const db = new DatabaseSync(p.path);
    db.prepare('UPDATE billing_locks SET closes=? WHERE id=1').run(saved.until - hours * hour);
    db.close();
  };
  shorten(1);
  assert.equal(p.locks()[0].until, saved.until - hour);
  const backups = new Backups(p.dir, p.store, () => p.clock.now++);
  const { file } = backups.create('manual');
  assert.equal(readBackup(join(backups.folder, file)).data.billing!.locks![0].until, saved.until - hour);
  const state = { revision: 1, pending: null };
  backups.restore(backups.select(file, state).token, true, state);
  assert.deepEqual(p.locks(), [saved]);
  shorten(1);
  new Tracker(p.path, () => p.clock.now).close();
  assert.deepEqual(p.locks(), [saved]);
  // The hour after the short period may already be billed again. Keep both.
  p.store.commit({ kind: 'unmarkBilled', ids: [1] });
  p.mark('2026-06-10', '2026-06-10');
  const db = new DatabaseSync(p.path);
  db.exec(`UPDATE billing_locks SET closes=closes-${hour};
    INSERT INTO billing_locks SELECT 9,projectId,start,end,closes,closes+${hour},created,entries FROM billing_locks;
    INSERT INTO billing_charges SELECT 9,n,date,entryId,groupSize,method,start+${hour},end,tracked-${hour},
      billable,eligible,over,currency,digits,rate,amount,basis,status,spans FROM billing_charges`);
  db.close();
  const locks = p.locks();
  assert.equal(locks.length, 2);
  new Tracker(p.path, () => p.clock.now).close();
  assert.deepEqual(p.locks(), locks);
  assert.deepEqual(readBackup(join(backups.folder, backups.create('manual').file)).data, p.store.snapshot());
});

test('time added to a billed entry is unbilled once, after an edit or an undone stop', (t) => {
  for (const rounding of [null, perEntry, daily])
    for (const [start, stop, end, billed, open] of [
      ['2026-06-01T22:00', '2026-06-02T01:00', '2026-06-02T05:00', 3, 4],
      ['2026-06-02T09:00', '2026-06-02T10:00', '2026-06-02T12:00', 1, 2],
    ] as const)
      for (const undo of [false, true]) {
        const at = (date: string) => Date.parse(date + ':00-04:00');
        const p = profile(t, { budget: null, rounding }, start + ':00-04:00');
        const service = new Service(
          p.store,
          () => {},
          undefined,
          undefined,
          () => p.clock.now,
        );
        const act = (action: Parameters<Service['dispatch']>[1]) =>
          service.dispatch(service.snapshot().revision, action);
        const label = JSON.stringify({ rounding, start, undo });
        act({ kind: 'start', id: 1 });
        p.clock.now = at(stop);
        act({ kind: 'stop', id: 1 });
        p.clock.now += 1000;
        act({ kind: 'markBilled', projectIds: [1], from: '2026-06-01', to: '2026-06-02' });
        const charges = chargesOf(p.store);
        // Marking work as billed leaves the earlier Stop available to undo.
        if (undo) act({ kind: 'undo', id: service.snapshot().undo!.id });
        p.clock.now = at(end);
        if (undo) act({ kind: 'stop', id: 1 });
        else act({ ...p.store.snapshot().entries[0], kind: 'save', end: at(end) });
        const view = p.view('2026-06-02', 'week');
        assert.deepEqual(chargesOf(p.store), charges, label);
        assert.deepEqual(unbilled(view), { count: 1, billable: open, earned: open * 100 }, label);
        assert.deepEqual(changesOf(view), [undefined], label);
        assert.equal(view.totals.tracked, (billed + open) * hour, label);
        assert.equal(view.totals.billable, (billed + open) * hour, label);
        act({ kind: 'markBilled', projectIds: [1], from: '2026-06-01', to: '2026-06-02' });
        assert.equal(p.view('2026-06-02', 'week').totals.billable, (billed + open) * hour, label);
        assert.throws(() => p.mark('2026-06-01', '2026-06-02'), /no unbilled charges/, label);
      }
});

test('manual minutes count once when an entry starts inside a period billed without it', (t) => {
  const p = profile(t, { budget: null, rounding: null });
  p.save('2026-06-05T09:00', '2026-06-05T10:00');
  p.mark('2026-06-05', '2026-06-05');
  const manual = (start: string, end: string) =>
    p.store.commit({
      kind: 'save',
      projectId: 1,
      start: Date.parse(start + '-04:00'),
      end: Date.parse(end + '-04:00'),
      note: '',
      billableMinutes: 30,
    });
  manual('2026-06-05T23:30', '2026-06-06T00:30');
  const view = p.view('2026-06-05', 'week');
  assert.deepEqual(unbilled(view), { count: 1, billable: 0.5, earned: 50 });
  // The half hour before midnight is only in the change line, without a charge.
  assert.deepEqual(changesOf(view), [{ tracked: 30 * minute, billable: 0, earnings: {} }]);
  assert.equal(view.totals.tracked, 1.5 * hour);
  p.mark('2026-06-05', '2026-06-06');
  assert.equal(p.view('2026-06-05', 'week').totals.billable, 1.5 * hour);
  // An entry entirely inside billed time has nowhere else to show its minutes.
  manual('2026-06-05T12:00', '2026-06-05T13:00');
  const inside = p.view('2026-06-05', 'week');
  assert.deepEqual(unbilled(inside), { count: 0, billable: 0, earned: 0 });
  assert.deepEqual(changesOf(inside)[0], {
    tracked: 1.5 * hour,
    billable: 30 * minute,
    earnings: { USD: 5000 },
  });
});

test('a budget keeps a timer’s time from before billed work', (t) => {
  const lifetime = { ...budget, period: 'lifetime', overage: 'warn' } as const;
  const p = profile(t, { budget: lifetime, rounding: null }, '2026-06-10T10:00:00-04:00');
  p.save('2026-06-10T09:00', '2026-06-10T10:00');
  p.mark('2026-06-10', '2026-06-10');
  p.store.commit({ kind: 'delete', id: 1 });
  p.clock.now = Date.parse('2026-06-09T23:00:00-04:00');
  p.store.commit({ kind: 'start', id: 1 });
  p.clock.now = Date.parse('2026-06-10T12:00:00-04:00');
  const used = () => usage(loadMeters(p.store, p.clock.now)[0], p.clock.now).used;
  assert.equal(used(), 4 * hour);
  p.store.commit({ kind: 'stop', id: 1 });
  assert.equal(used(), 4 * hour);
});

test('a system time zone without a usable name is saved as one that opens again', (t) => {
  for (const [tz, zone] of [
    ['GMT+3', 'Etc/GMT+3'],
    ['GMT-3', 'Etc/GMT-3'],
    ['EST5', 'Etc/GMT+5'],
    ['JST-9', 'Etc/GMT-9'],
    ['', 'UTC'],
  ]) {
    const p = profile(t);
    process.env.TZ = tz;
    const store = new Tracker(':memory:', () => p.clock.now);
    try {
      store.commit({ ...create, billing: p.billing({ budget: null }) });
      assert.equal(store.snapshot().billing!.zone, zone, tz);
      const midnight = new Date(2026, 5, 10).getTime();
      assert.equal(calendarFor(zone).dayStart(midnight), midnight, tz);
      assert.equal(calendarFor(zone).zoned, false, tz);
    } finally {
      store.close();
    }
  }
  // An offset with minutes needs a place that keeps it all year.
  for (const month of ['01', '07'])
    assert.equal(
      calendarFor(savedZone('-05:30')).dayStart(Date.parse(`2026-${month}-10T12:00:00Z`)),
      Date.parse(`2026-${month}-10T00:00:00+05:30`),
    );
  assert.equal(savedZone('America/New_York'), 'America/New_York');
});

test('a profile that saved an offset as its time zone opens with the real offset', (t) => {
  const p = profile(t);
  work(p);
  const db = new DatabaseSync(p.path);
  // Under TZ=GMT+3, three hours behind UTC, Intl reports +03:00.
  db.exec("UPDATE billing_zone SET zone='+03:00'");
  db.close();
  const store = new Tracker(p.path, () => p.clock.now);
  try {
    assert.equal(store.snapshot().billing!.zone, 'Etc/GMT+3');
    const backups = new Backups(p.dir, store, () => p.clock.now++);
    const { file } = backups.create('manual');
    assert.deepEqual(readBackup(join(backups.folder, file)).data, store.snapshot());
    const state = { revision: 1, pending: null };
    backups.restore(backups.select(file, state).token, true, state);
    assert.equal(store.snapshot().billing!.zone, 'Etc/GMT+3');
    store.commit({ kind: 'billingZone', zone: 'America/New_York' });
    assert.equal(store.snapshot().billing!.zone, 'America/New_York');
  } finally {
    store.close();
  }
});

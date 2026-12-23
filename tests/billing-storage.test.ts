import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Backups, readBackup } from '../src/backups';
import { type BillingChange, exact, initialTerms } from '../src/billing-model';
import { claimAlerts, loadMeters } from '../src/budget';
import { loadPeriod, report } from '../src/billing-report';
import { reportCsv } from '../src/billing-csv';
import { type Action, type Tool } from '../src/model';
import { Service } from '../src/service';
import { systemZone } from '../src/billing-calendar';
import { Tracker } from '../src/store';
import { exportCSV } from '../src/transfers';

const now = new Date(2026, 11, 14, 15).getTime();
const minute = 60000;
const project = { name: 'Studio', color: 1, icon: 2, pinned: false };
const create = { kind: 'create', ...project, start: false } as const;
const update = { kind: 'update', ...project, id: 1 } as const;
const entry = { kind: 'save', projectId: 1, start: now - 15 * minute, end: now, note: '' } as const;
const effective = '2026-12-01';
const rounding = { mode: 'up', increment: 30, scope: 'entry' } as const;
const billing: BillingChange = {
  effective,
  terms: {
    billable: true,
    rate: 123.45,
    currency: 'USD',
    rounding,
    budget: {
      period: 'month',
      basis: 'billable',
      overage: 'cap',
      minutes: 1200,
      thresholds: [80, 100],
      desktop: true,
    },
  },
};
const review = { kind: 'reviewBilling', projectId: 1, key: '2026-12:1|over', decision: 'exclude' } as const;

function profile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-billing-'));
  const path = join(dir, 'test.sqlite');
  const open = () => new Tracker(path, () => now);
  const store = open();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let timestamp = now;
  return { store, dir, path, open, backups: new Backups(dir, store, () => timestamp++) };
}

test('billing histories replace only the selected effective date and retain each project independently', (t) => {
  const { store, open } = profile(t);
  assert.equal(store.snapshot().billing, undefined);
  store.apply({ kind: 'hideAmounts', value: true });
  assert.equal(store.apply({ kind: 'hideAmounts', value: false }).billing, undefined);
  store.apply({ kind: 'rounding', effective, rounding });
  const earlier = '2026-10-01';
  store.apply({ kind: 'rounding', effective: earlier, rounding });
  store.apply({ kind: 'rounding', effective: earlier, rounding: exact });
  store.apply({ ...create, billing });
  store.apply({ ...create, name: 'Team', billing });
  store.apply({ ...update, billing: { effective: earlier, terms: initialTerms } });
  const changed = { ...billing.terms, rate: 90, rounding: null };
  store.apply({ ...update, billing: { effective, terms: changed } });
  store.apply({ ...update, pinned: true });
  store.apply(review);
  store.apply({ ...review, decision: 'bill' });
  assert.equal(store.snapshot().billing?.reviews[0].decision, 'bill');
  assert.deepEqual(store.apply({ ...review, decision: null }).billing?.reviews, []);
  assert.throws(() => store.apply({ ...review, projectId: 77 }), /no longer exists/);
  store.apply(review);
  store.apply({ kind: 'hideAmounts', value: true });
  assert.deepEqual(store.current().billing, {
    defaults: [
      { effective: earlier, rounding: exact },
      { effective, rounding },
    ],
    policies: [
      { projectId: 1, effective: earlier, terms: initialTerms },
      { projectId: 1, effective, terms: changed },
      { projectId: 2, ...billing },
    ],
    reviews: [{ projectId: 1, key: review.key, decision: 'exclude' }],
    hideAmounts: true,
    zone: systemZone(),
  });
  store.apply({ kind: 'start', id: 1 });
  const before = store.snapshot();
  assert.throws(() => store.apply({ ...create, name: 'More', start: true, billing }), /still running/);
  assert.deepEqual(store.snapshot(), before);
  const reopened = open();
  try {
    assert.deepEqual(reopened.snapshot(), before);
  } finally {
    reopened.close();
  }
});

test('pinning and changing project appearance leave the name index alone', (t) => {
  const { store, path } = profile(t);
  store.commit(create);
  store.commit({ ...create, name: 'Team' });
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE renames (name TEXT);
      CREATE TRIGGER track_renames AFTER UPDATE OF name ON projects
      BEGIN INSERT INTO renames VALUES (NEW.name); END`);
    const edit = { ...update, color: 2, icon: 5, pinned: true };
    assert.deepEqual(store.apply(edit).projects[0], {
      ...project,
      id: 1,
      color: 2,
      icon: 5,
      pinned: true,
      archived: false,
    });
    assert.equal(db.prepare('SELECT 1 FROM renames').get(), undefined);
    assert.throws(() => store.commit({ ...edit, name: 'TEAM' }), /already in use/);
    store.commit({ ...edit, name: 'STUDIO' });
    assert.equal(db.prepare('SELECT name FROM renames').get()!.name, 'STUDIO');
    assert.equal(store.projects()[0].name, 'STUDIO');
  } finally {
    db.close();
  }
});

test('note and billing edits leave indexed times alone and still publish the saved values', (t) => {
  const { store, path } = profile(t);
  store.commit(create);
  store.commit(entry);
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE intervals (start INTEGER);
      CREATE TRIGGER count_edits AFTER UPDATE OF projectId,start,end ON sessions
      BEGIN INSERT INTO intervals VALUES (NEW.start); END`);
    const edit = { ...entry, id: 1, note: 'Edited', billableMinutes: 0 };
    assert.deepEqual(
      { ...store.commit(edit)!.changed[0] },
      {
        id: 1,
        projectId: 1,
        start: entry.start,
        end: now,
        note: 'Edited',
        billableMinutes: 0,
      },
    );
    assert.equal(db.prepare('SELECT 1 FROM intervals').get(), undefined);
    const start = entry.start - minute;
    store.commit({ ...edit, start });
    assert.equal(db.prepare('SELECT start FROM intervals').get()!.start, start);
    assert.equal(store.entry(1)?.start, start);
  } finally {
    db.close();
  }
});

test('a zero override survives historical reads and ordinary edits until explicitly cleared', (t) => {
  const { store } = profile(t);
  store.apply(create);
  const old = {
    ...entry,
    note: 'Confidential',
    start: now - 40 * 86400000,
    end: now - 40 * 86400000 + 5 * minute,
  };
  const e = store.apply({ ...old, billableMinutes: 0 }).entries[0];
  assert.equal(e.billableMinutes, 0);
  assert.deepEqual(store.current().entries, []);
  assert.deepEqual(store.history(old.start, store.currentSince()), [e]);
  assert.deepEqual(store.entriesBetween(old.start, old.end), [e]);
  const [time] = store.entriesBetween(old.start, old.end, { omitNotes: true });
  assert.deepEqual({ ...time }, { ...e, note: '' });
  store.apply({ ...old, id: e.id, note: 'Edited' });
  assert.equal(store.entry(e.id)?.billableMinutes, 0);
  store.apply({ ...old, id: e.id, billableMinutes: 30 });
  assert.equal(store.entry(e.id)?.billableMinutes, 30);
  store.apply({ ...old, id: e.id, billableMinutes: null });
  assert.equal(Object.hasOwn(store.entry(e.id)!, 'billableMinutes'), false);
  for (const billableMinutes of [-1, 1.5, 60000001])
    assert.throws(() => store.apply({ ...old, id: e.id, billableMinutes }));
  const timer = store.apply({ kind: 'start', id: 1 }).entries[0];
  const edit = { ...timer, kind: 'save', start: now - 5 * minute, billableMinutes: 15 } as const;
  assert.throws(() => store.apply(edit), /Stop the timer/);
  assert.deepEqual(store.entry(timer.id), timer);
  store.apply({ ...edit, end: 'now' });
  assert.equal(store.current().entries[0].billableMinutes, 15);
  store.apply({ kind: 'delete', id: timer.id });
  assert.equal(store.entry(timer.id), undefined);
});

test('a lifetime budget reads earlier sessions only for the projects that need them', (t) => {
  const { store } = profile(t);
  const day = new Date(2026, 11, 14).getTime();
  const old = new Date(2025, 10, 1).getTime();
  const month = new Date(2026, 11, 1).getTime();
  const policy = { ...billing, effective: '2020-01-01' };
  store.commit({
    ...create,
    billing: {
      ...policy,
      terms: { ...policy.terms, budget: { ...policy.terms.budget!, period: 'lifetime' } },
    },
  });
  store.commit({ ...create, name: 'Monthly', billing: policy });
  store.commit({ ...create, name: 'Free' });
  const save = (projectId: number, start: number, end = start + minute) =>
    store.commit({ ...entry, projectId, start, end, note: 'Private' });
  for (const id of [1, 2, 3]) save(id, old);
  store.commit({ ...entry, projectId: 2, start: month, end: month + minute, billableMinutes: 0 });
  save(2, day - minute, day);
  save(1, day - minute, day + minute);
  save(3, day, day + minute);
  store.commit({ kind: 'start', id: 2 });
  const data = store.snapshot();
  const query = { day, period: 'day' } as const;
  const live = Object.freeze(store.current());
  const view = { current: () => live, entriesBetween: store.entriesBetween.bind(store) };
  const partial = loadPeriod(view, query);
  assert.deepEqual(partial.entries.map((e) => e.id).sort(), [1, 4, 5, 6, 7, 8]);
  assert.ok(partial.entries.every((e) => !e.note));
  assert.equal(partial.entries.find((e) => e.id === 4)?.billableMinutes, 0);
  assert.deepEqual(report(partial, query, now), report(data, query, now));
  const full = { current: () => ({ ...data, since: -Infinity }), entriesBetween: () => data.entries };
  assert.deepEqual(loadMeters(view, now), loadMeters(full, now));
  assert.deepEqual(live, store.current());
});

test('a shared lifetime budget window includes old sessions once and keeps live timers separate', (t) => {
  const { store } = profile(t);
  const old = new Date(2025, 10, 1).getTime();
  const lifetime = {
    effective: '2020-01-01',
    terms: { ...billing.terms, budget: { ...billing.terms.budget!, period: 'lifetime' as const } },
  };
  for (const id of [1, 2]) {
    store.commit({ ...create, name: 'Team ' + id, billing: lifetime });
    store.commit({ ...entry, projectId: id, start: old, end: old + minute });
  }
  store.commit(entry);
  store.commit({ kind: 'start', id: 2 });
  const data = store.snapshot();
  const query = { day: now, period: 'day' } as const;
  const partial = loadPeriod(store, query);
  assert.equal(partial.entries.length, data.entries.length);
  assert.deepEqual(report(partial, query, now + minute), report(data, query, now + minute));
  const full = { current: () => data, entriesBetween: () => assert.fail('unexpected read') };
  assert.deepEqual(loadMeters(store, now + minute), loadMeters(full, now + minute));
});

test('daily reports skip idle projects but longer reports include their budget pace', (t) => {
  const { store } = profile(t);
  const old = new Date(2025, 10, 1).getTime();
  for (const id of [1, 2]) {
    store.commit({
      ...create,
      name: 'Studio ' + id,
      billing: {
        effective: '2020-01-01',
        terms: { ...billing.terms, budget: { ...billing.terms.budget!, period: 'lifetime' } },
      },
    });
    store.commit({ ...entry, projectId: id, start: old, end: old + minute });
  }
  store.commit(entry);
  const data = store.snapshot();
  for (const period of ['day', 'week', 'month'] as const) {
    const query = { period, day: now };
    const partial = loadPeriod(store, query);
    assert.deepEqual(partial.entries.map((e) => e.id).sort(), period === 'day' ? [1, 3] : [1, 2, 3]);
    const view = report(partial, query, now);
    assert.deepEqual(view, report(data, query, now));
    if (period !== 'day') assert.equal(view.budgets.find((b) => b.projectId === 2)?.used, 30 * minute);
    const exported = loadPeriod(store, query, 'export');
    assert.deepEqual(exported.entries.map((e) => e.id).sort(), [1, 3]);
    assert.equal(reportCsv(exported, query, now, false), reportCsv(data, query, now, false));
    const tracked = loadPeriod(store, query, 'tracking');
    assert.deepEqual(
      tracked.entries.map((e) => e.id),
      [3],
    );
    assert.equal(reportCsv(tracked, query, now, false, true), reportCsv(data, query, now, false, true));
  }
  const empty = { day: now - 20 * 86400000, period: 'day' } as const;
  const partial = loadPeriod(store, empty);
  assert.deepEqual(partial.entries, []);
  assert.deepEqual(report(partial, empty, now), report(data, empty, now));
});

test('the reporting window includes running timers and explicit zeros without loading notes', (t) => {
  const { store } = profile(t);
  store.commit({ ...create, billing });
  store.commit({ ...create, name: 'Other', billing });
  store.commit({ ...entry, note: 'Private', billableMinutes: 0 });
  const since = store.currentSince();
  const full = store.snapshot();
  full.entries.push({ id: 2, projectId: 2, start: since - minute, end: null, note: 'Still running' });
  full.entries.push({ id: 3, projectId: 1, start: since - 2 * minute, end: since - minute, note: 'Older' });
  store.replace(full, now, true);
  const live = store.current();
  const window = store.reportData(since);
  assert.deepEqual(
    window.entries.toSorted((a, b) => a.id - b.id),
    live.entries.map((e) => ({ ...e, note: '' })).sort((a, b) => a.id - b.id),
  );
  assert.equal(window.entries.find((e) => e.id === 1)!.billableMinutes, 0);
  assert.equal(window.entries.find((e) => e.id === 2)!.end, null);
  assert.equal(store.entry(1)!.note, 'Private');
  const source = { current: () => window, entriesBetween: store.entriesBetween.bind(store) };
  assert.deepEqual(loadMeters(source, now), loadMeters(store, now));
  for (const period of ['day', 'week', 'month'] as const) {
    const q = { day: now, period };
    const periodData = loadPeriod(source, q);
    assert.deepEqual(report(periodData, q, now), report(store.snapshot(), q, now));
    assert.equal(reportCsv(periodData, q, now, false), reportCsv(store.snapshot(), q, now, false));
  }
});

test('billable projects keep their allowances without loading unrelated lifetime tracking rows', (t) => {
  const { store } = profile(t);
  const old = new Date(2023, 0, 1).getTime();
  const recent = new Date(2026, 11, 2).getTime();
  const budget = { ...billing.terms.budget!, basis: 'tracked', period: 'lifetime', overage: 'warn' } as const;
  store.commit({ ...create, billing: { effective: '2020-01-01', terms: { ...billing.terms, budget } } });
  store.commit({ ...create, name: 'Billable', billing });
  store.commit({ ...entry, start: old, end: old + 17 * minute, billableMinutes: 0 });
  store.commit({ ...entry, projectId: 2, start: recent, end: recent + minute });
  store.commit({ kind: 'start', id: 1 });
  const read = t.mock.method(store, 'entriesBetween');
  const totals = t.mock.method(store, 'trackedUsage');
  const meters = loadMeters(store, now + minute);
  const full = { current: () => store.snapshot(), entriesBetween: () => assert.fail('unexpected read') };
  assert.deepEqual(meters, loadMeters(full, now + minute));
  assert.deepEqual(
    meters.map((meter) => meter.used),
    [17 * minute, 30 * minute],
  );
  assert.equal(totals.mock.callCount(), 1);
  assert.deepEqual([...totals.mock.calls[0].arguments[0].keys()], [1]);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(read.mock.calls[0].result!.map((e) => e.id).sort(), [2, 3]);
});

test('daily reports carry forward tracked usage once across midnight and skip idle allowances', (t) => {
  const { store } = profile(t);
  const day = new Date(2026, 11, 14).getTime();
  const old = new Date(2023, 0, 1).getTime();
  const budget = {
    ...billing.terms.budget!,
    basis: 'tracked',
    period: 'lifetime',
    minutes: 20,
    overage: 'review',
  } as const;
  const tracked = { effective: '2020-01-01', terms: { ...billing.terms, budget } };
  store.commit({ ...create, billing: tracked });
  store.commit({ ...create, name: 'Idle', billing: tracked });
  store.commit({ ...create, name: 'Billable', billing });
  store.commit({ ...entry, start: old, end: old + 17 * minute, billableMinutes: 0 });
  store.commit({ ...entry, projectId: 2, start: old, end: old + minute });
  store.commit({
    ...entry,
    projectId: 3,
    start: new Date(2026, 11, 2).getTime(),
    end: new Date(2026, 11, 2, 0, 1).getTime(),
  });
  store.commit({ ...entry, start: day - 2 * minute, end: day + 3 * minute });
  store.commit({ ...entry, projectId: 3, start: day, end: day + minute, billableMinutes: 0 });
  store.commit({ ...entry, start: day + 5 * minute, end: day + 6 * minute });
  store.commit({ kind: 'start', id: 1 });
  const data = store.snapshot();
  const query = { day, period: 'day' } as const;
  const totals = t.mock.method(store, 'trackedUsage');
  const partial = loadPeriod(store, query);
  assert.deepEqual(partial.entries.map((e) => e.id).sort(), [3, 4, 5, 6, 7]);
  assert.equal(totals.mock.callCount(), 1);
  assert.deepEqual([...totals.mock.calls[0].arguments[0].keys()], [1]);
  assert.equal(totals.mock.calls[0].arguments[1], day);
  const actual = report(partial, query, now + minute);
  assert.deepEqual(actual, report(data, query, now + minute));
  assert.equal(actual.projects.find((p) => p.projectId === 1)?.meter?.used, 23 * minute);
  assert.equal(actual.projects.find((p) => p.projectId === 3)?.meter?.used, 30 * minute);
  const exported = loadPeriod(store, query, 'export');
  assert.equal(reportCsv(exported, query, now + minute, false), reportCsv(data, query, now + minute, false));
});

test('a concurrent edit cannot change the opening balance partway through a daily read', (t) => {
  const { store, open } = profile(t);
  const start = new Date(2023, 0, 1).getTime();
  const budget = { ...billing.terms.budget!, period: 'lifetime', basis: 'tracked', overage: 'warn' } as const;
  store.commit({ ...create, billing: { effective: '2020-01-01', terms: { ...billing.terms, budget } } });
  store.commit({ ...entry, start, end: start + minute });
  store.commit(entry);
  const data = store.snapshot();
  const query = { day: now, period: 'day' } as const;
  const writer = open();
  try {
    const source = {
      current: () => {
        const window = store.current();
        writer.commit({ ...entry, id: 1, start, end: start + 12 * minute });
        return window;
      },
      entriesBetween: store.entriesBetween.bind(store),
      trackedUsage: store.trackedUsage.bind(store),
    };
    const partial = store.readTransaction(() => loadPeriod(source, query));
    assert.deepEqual(report(partial, query, now), report(data, query, now));
    const next = report(loadPeriod(store, query), query, now);
    assert.equal(next.projects[0].meter?.used, 27 * minute);
  } finally {
    writer.close();
  }
});

test('tracked totals clip both boundaries and exclude running time regardless of overrides', (t) => {
  const { store } = profile(t);
  const month = new Date(2026, 11, 1).getTime();
  const day = new Date(2026, 11, 14).getTime();
  for (const period of ['month', 'lifetime', 'week'] as const) {
    const budget = { ...billing.terms.budget!, period, basis: 'tracked', overage: 'warn' } as const;
    store.commit({
      ...create,
      name: period,
      billing: { effective: '1970-01-01', terms: { ...billing.terms, budget } },
    });
  }
  store.commit({ ...entry, start: month - 2 * minute, end: month + minute, billableMinutes: 0 });
  store.commit({ ...entry, start: day - minute, end: day + 2 * minute });
  store.commit({ ...entry, projectId: 2, start: 0, end: 2 * 86400000 });
  store.commit({ kind: 'start', id: 2 });
  const data = store.snapshot();
  const full = { current: () => data, entriesBetween: () => assert.fail('unexpected read') };
  t.mock.method(store, 'entriesBetween', () => assert.fail('tracked totals must not fetch all rows'));
  for (const at of [day - minute, now + minute]) {
    const meters = loadMeters(store, at);
    assert.deepEqual(meters, loadMeters(full, at));
    assert.equal(meters[0].used, (at < day ? 2 : 4) * minute);
    assert.equal(meters[2].used, 0);
  }
});

test('edit bounds ignore the edited row, allow touching times and include historical and open neighbors', (t) => {
  const { store } = profile(t);
  const max = 8640000000000000;
  store.apply(create);
  store.apply({ ...create, name: 'Other' });
  store.apply({ ...entry, start: 30, end: 40 });
  store.apply({ ...entry, projectId: 2, start: 15, end: 50 });
  assert.deepEqual(store.editBounds(1, 1, 30, 40), { earliest: 0, latest: max });
  store.apply({ ...entry, start: 10, end: 30 });
  store.apply({ ...entry, start: 40, end: 45 });
  assert.deepEqual(store.editBounds(1, 1, 30, 40), { earliest: 30, latest: 40 });
  store.apply({ kind: 'start', id: 1 });
  assert.deepEqual(store.editBounds(1, 1, 50, now), { earliest: 45, latest: now });
  assert.deepEqual(store.editBounds(1, 1, 50, now + 1), { earliest: max, latest: now });
});

test('an assistant cannot undo a project policy or a subsequent manual billing override', (t) => {
  const { store } = profile(t);
  const source = { source: 'Helper', automatic: true };
  store.commit(create, { ...source, op: 'create' });
  assert.equal(store.connections.recent()[0].canUndo, true);
  store.apply({ ...update, billing });
  assert.throws(() => store.apply({ kind: 'undoAutomatic', id: 1 }), /no longer/);
  store.commit(entry, { ...source, op: 'add' });
  assert.equal(store.connections.recent()[0].canUndo, true);
  store.apply({ ...entry, id: 1, billableMinutes: 0 });
  assert.throws(() => store.apply({ kind: 'undoAutomatic', id: 2 }), /no longer/);
  assert.equal(store.entry(1)?.billableMinutes, 0);
});

test('authorized client edits preserve private billing, and reports and plain transfers expose only tracked time', async () => {
  const store = new Tracker(':memory:', () => now);
  const service = new Service(
    store,
    () => {},
    2000,
    undefined,
    () => now,
  );
  try {
    const act = (a: Action) => service.dispatch(service.snapshot().revision, a);
    act({ ...create, billing });
    act({ ...entry, start: now - 60 * minute, end: now - 45 * minute, billableMinutes: 37 });
    act({ kind: 'connect', name: 'Assistant', access: 'ask' });
    const tool = (input: Tool) =>
      service.tool('Local MCP', input, new AbortController().signal, service.connectionCode(1));
    const edit = tool({ op: 'edit', entryId: 1, minutes: 20 });
    const pending = service.snapshot().pending!;
    assert.doesNotMatch(JSON.stringify(pending), /billable|rate|budget/i);
    act({ kind: 'answer', request: pending.id, decision: 'allow' });
    const result = await edit;
    assert.equal(store.entry(1)?.billableMinutes, 37);
    const report = await tool({ op: 'report', period: 'today' });
    assert.equal((report as { projectMs: number }).projectMs, 20 * minute);
    assert.doesNotMatch(
      JSON.stringify([result, report, await tool({ op: 'projects' }), store.connections.recent()]),
      /billable|rate|budget|123\.45/i,
    );
    const data = store.snapshot();
    const plain = {
      ...data,
      billing: undefined,
      entries: data.entries.map((row) => ({ ...row, billableMinutes: undefined })),
    };
    assert.equal(exportCSV(data, now), exportCSV(plain, now));
  } finally {
    service.close();
  }
});

test('changing the current budget re-arms even an earlier limit and survives a restart', (t) => {
  const { store, open } = profile(t);
  const configure = (minutes: number, effective = '2026-12-14', rate = 125) =>
    store.commit({
      ...update,
      billing: {
        effective,
        terms: { ...billing.terms, rate, budget: { ...billing.terms.budget!, minutes } },
      },
    });
  const check = (db = store) =>
    claimAlerts(loadMeters(db, now), now, new Set(), (keys) => db.claimBudgetAlerts(keys));
  store.commit(create);
  store.commit(entry);
  configure(15);
  assert.equal(check().length, 1);
  configure(15, '2026-12-14', 130);
  assert.deepEqual(check(), []);
  configure(60, '2026-12-15');
  assert.deepEqual(check(), []);
  configure(10);
  assert.match(check()[0].message, /over budget/);
  configure(15);
  assert.equal(check().length, 1);
  const reopened = open();
  try {
    assert.deepEqual(check(reopened), []);
  } finally {
    reopened.close();
  }
});

test('scheduled limits re-arm on their start dates, including a return to the original allowance', (t) => {
  const { store } = profile(t);
  const schedule = (day: number, minutes: number, rate: number) =>
    store.commit({
      ...update,
      billing: {
        effective: '2026-12-' + day,
        terms: { ...billing.terms, rate, budget: { ...billing.terms.budget!, minutes } },
      },
    });
  const alerts = (day: number) => {
    const at = new Date(2026, 11, day, 15).getTime();
    return claimAlerts(loadMeters(store, at), at, new Set(), (keys) => store.claimBudgetAlerts(keys));
  };
  store.commit({
    ...create,
    billing: { ...billing, terms: { ...billing.terms, budget: { ...billing.terms.budget!, minutes: 15 } } },
  });
  store.commit(entry);
  assert.equal(alerts(14).length, 1);
  schedule(15, 60, 100);
  schedule(16, 15, 100);
  schedule(17, 15, 150);
  assert.equal(alerts(14).length, 0);
  assert.equal(alerts(15).length, 0);
  assert.equal(alerts(16).length, 1);
  assert.equal(alerts(16).length, 0);
  assert.equal(alerts(17).length, 0);
});

test('desktop alert receipts are atomic, deduplicated across connections and excluded from portable copies', (t) => {
  const { store, path, open, backups } = profile(t);
  const first = '1:2026-12:80',
    next = '1:2026-12:100';
  assert.deepEqual(store.claimBudgetAlerts([]), []);
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON budget_alerts
      WHEN (SELECT COUNT(*) FROM budget_alerts)=1 BEGIN SELECT RAISE(ABORT,'injected'); END`);
    assert.throws(() => store.claimBudgetAlerts([first, next]), /injected/);
    db.exec('DROP TRIGGER fail_second');
    assert.deepEqual(store.claimBudgetAlerts([first, first, next]), [first, next]);
  } finally {
    db.close();
  }
  const reopened = open();
  try {
    assert.deepEqual(reopened.claimBudgetAlerts([first, next, '2:2026-12:80', '1:2027-01:80']), [
      '2:2026-12:80',
      '1:2027-01:80',
    ]);
    assert.deepEqual(store.claimBudgetAlerts(['1:2027-01:80']), []);
  } finally {
    reopened.close();
  }
  const pathCopy = join(backups.folder, backups.create('manual').file);
  const copy = new DatabaseSync(pathCopy, { readOnly: true });
  try {
    assert.equal(copy.prepare("SELECT 1 FROM sqlite_schema WHERE name='budget_alerts'").get(), undefined);
    assert.equal(copy.prepare('PRAGMA user_version').get()!.user_version, 1);
  } finally {
    copy.close();
  }
});

test('schema 4 upgrades preserve historical undo fingerprints and the pre-billing safety copy', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-schema4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'legacy.sqlite');
  const old = new Tracker(file, () => now);
  old.apply(create);
  old.commit(entry, { source: 'Helper', automatic: true, op: 'add' });
  const before = old.snapshot();
  old.close();
  const db = new DatabaseSync(file);
  db.exec(`DROP TABLE billing_overrides; DROP TABLE billing_policies; DROP TABLE billing_defaults;
    DROP TABLE billing_reviews; DROP TABLE budget_alerts; DROP TABLE billing_charges;
    DROP TABLE billing_locks; DROP TABLE billing_weeks; DROP TABLE billing_zone; PRAGMA user_version=4;`);
  db.close();
  const upgraded = new Tracker(file, () => now);
  try {
    assert.deepEqual(upgraded.snapshot(), before);
    assert.equal(upgraded.connections.recent()[0].canUndo, true);
    const backups = new Backups(dir, upgraded);
    const [item] = backups.status().items;
    assert.equal(item.kind, 'upgrade');
    assert.deepEqual(readBackup(join(backups.folder, item.file)).data, before);
    upgraded.apply({ ...entry, id: 1, billableMinutes: 30 });
    assert.equal(upgraded.connections.recent()[0].canUndo, false);
  } finally {
    upgraded.close();
  }
});

test('verified snapshots round-trip default-only, override-only and full profiles, and old backups clear later rules', (t) => {
  const { store, backups, dir } = profile(t);
  const state = { revision: 1, pending: null };
  const restore = (file: string) => {
    backups.restore(backups.select(file, state).token, true, state);
    return store.snapshot();
  };
  assert.equal(backups.automatic(store.snapshot()), false);
  store.apply({ kind: 'hideAmounts', value: true });
  assert.equal(backups.automatic(store.current()), true);
  const [pref] = backups.status().items;
  assert.deepEqual(readBackup(join(backups.folder, pref.file)).data, store.snapshot());
  store.apply({ kind: 'hideAmounts', value: false });
  const plain = store.apply(create);
  const legacy = backups.create('manual');
  const override = store.apply({ ...entry, billableMinutes: 0 });
  const single = backups.create('manual');
  assert.deepEqual(readBackup(join(backups.folder, single.file)).data, override);
  store.apply({ ...update, billing });
  store.apply({ kind: 'rounding', rounding, effective });
  store.apply(review);
  const full = store.apply({ kind: 'hideAmounts', value: true });
  assert.equal(backups.automatic(store.current()), true);
  assert.equal(new Backups(dir, store, () => now + 100).automatic(full), false);
  const saved = backups.create('manual');
  assert.deepEqual(readBackup(join(backups.folder, saved.file)).data, full);
  store.apply({ ...entry, id: 1, billableMinutes: null });
  store.apply({ ...review, decision: null });
  store.apply({ ...update, billing: { effective, terms: initialTerms } });
  assert.deepEqual(restore(saved.file), full);
  assert.deepEqual(restore(legacy.file), plain);
  assert.deepEqual(restore(single.file), override);
});

test('automatic backups compare old edits and standalone overrides outside the live window', (t) => {
  const { store, backups, dir } = profile(t);
  const old = { ...entry, start: now - 41 * 86400000, end: now - 40 * 86400000 };
  store.commit(create);
  store.commit(old);
  t.mock.method(store, 'snapshot', () => assert.fail('automatic checks must stream old history'));
  assert.deepEqual(store.current().entries, []);
  assert.equal(backups.automatic(store.current()), true);
  assert.equal(backups.automatic(store.current()), false);
  store.commit({ ...old, id: 1, note: 'Corrected' });
  assert.equal(backups.automatic(store.current()), true);
  store.commit({ ...old, id: 1, note: 'Corrected', billableMinutes: 0 });
  assert.equal(backups.automatic(store.current()), true);
  const [latest] = backups.status().items;
  assert.equal(backups.select(latest.file, { revision: 1 }).sessions, 1);
  const copy = readBackup(join(backups.folder, latest.file));
  assert.equal(copy.data.entries[0].billableMinutes, 0);
  assert.equal(copy.data.entries[0].note, 'Corrected');
  assert.equal(new Backups(dir, store, () => now + 100).automatic(store.current()), false);
});

test('a damaged live profile can never produce a misleading plain backup', (t) => {
  const { path, store, backups } = profile(t);
  store.apply(create);
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    db.exec('INSERT INTO billing_overrides(entryId,minutes) VALUES(99,30)');
    assert.throws(() => backups.create('manual'), /intact/);
    db.exec('DROP TABLE billing_overrides');
    assert.throws(() => backups.create('manual'), /billing_overrides/);
    assert.deepEqual(backups.status().items, []);
  } finally {
    db.close();
  }
});

// Formats 2 and 3 only hold billing terms from before the time zone was saved.
function forgetZone(path: string) {
  const db = new DatabaseSync(path);
  db.exec('DELETE FROM billing_zone');
  db.close();
}

test('format 2 checksums match an explicit zero with and without project terms', (t) => {
  const { store, backups, path } = profile(t);
  store.apply(create);
  store.apply({ ...entry, billableMinutes: 0 });
  const check = () => {
    const { projects, entries, settings, billing } = store.snapshot();
    const saved = backups.create('manual');
    const original = JSON.stringify([
      2,
      saved.created,
      'manual',
      projects,
      entries,
      settings.seconds,
      settings.shortcuts,
      settings.sundayStart,
      ...(billing ? [billing] : []),
    ]);
    assert.equal(saved.checksum, createHash('sha256').update(original).digest('hex'));
  };
  assert.equal(store.snapshot().billing, undefined);
  check();
  store.apply({ ...update, billing });
  forgetZone(path);
  assert.equal(store.snapshot().billing?.policies.length, 1);
  check();
});

test('format 2 rejects damaged, orphaned, duplicate and invalid billing data even under a forged checksum', (t) => {
  const { store, backups, path } = profile(t);
  store.apply({ ...create, billing });
  store.apply({ ...entry, billableMinutes: 0 });
  store.apply({ kind: 'start', id: 1 });
  store.apply(review);
  store.apply({ kind: 'rounding', rounding, effective });
  forgetZone(path);
  const before = store.snapshot();
  const intact = join(backups.folder, backups.create('manual').file);
  assert.deepEqual(readBackup(intact).data, before);
  const tamper = (sql: string, forge = false) => {
    const original = backups.create('manual');
    const file = join(backups.folder, original.file);
    const copy = new DatabaseSync(file, { enableForeignKeyConstraints: false });
    try {
      copy.exec(sql);
      if (forge) {
        const data = Tracker.readData(copy);
        const checksum = createHash('sha256')
          .update(
            JSON.stringify([
              2,
              original.created,
              'manual',
              data.projects,
              data.entries,
              data.settings.seconds,
              data.settings.shortcuts,
              data.settings.sundayStart,
              data.billing,
            ]),
          )
          .digest('hex');
        copy.prepare('UPDATE clockstitch_backup SET checksum=?').run(checksum);
      }
    } finally {
      copy.close();
    }
    assert.throws(() => readBackup(file), /intact/, sql);
  };
  tamper("UPDATE billing_policies SET terms=json_set(terms,'$.rate',200)");
  tamper("UPDATE billing_policies SET terms=json_set(terms,'$.budget.basis','tracked')");
  tamper("UPDATE billing_defaults SET rounding='{}'");
  tamper("INSERT INTO preferences VALUES('hideAmounts',2)");
  tamper(
    "DROP TABLE preferences; CREATE TABLE preferences(key,value); INSERT INTO preferences VALUES('hideAmounts',1),('hideAmounts',0)",
  );
  tamper("UPDATE billing_reviews SET decision='bill'");
  tamper('UPDATE billing_overrides SET minutes=30');
  tamper('PRAGMA user_version=1; UPDATE clockstitch_backup SET version=1');
  tamper('DROP TABLE billing_defaults');
  tamper('UPDATE billing_overrides SET entryId=2', true);
  // Rebuild without constraints to make PRAGMA foreign_key_check insufficient.
  for (const table of ['billing_defaults', 'billing_policies', 'billing_reviews', 'billing_overrides']) {
    const weaken = `CREATE TABLE temp_copy AS SELECT * FROM ${table}; DROP TABLE ${table};
      ALTER TABLE temp_copy RENAME TO ${table};`;
    tamper(weaken + ` INSERT INTO ${table} SELECT * FROM ${table}`, true);
    if (table === 'billing_overrides') {
      // Zero-length sessions can repeat without triggering the overlap check.
      tamper(
        weaken +
          ' UPDATE sessions SET end=start WHERE id=1; INSERT INTO billing_overrides SELECT * FROM billing_overrides',
        true,
      );
    }
    if (table !== 'billing_defaults') {
      const foreign = table === 'billing_overrides' ? 'entryId' : 'projectId';
      tamper(weaken + ` UPDATE ${table} SET ${foreign}=99`, true);
    }
  }
  assert.deepEqual(store.snapshot(), before);
});

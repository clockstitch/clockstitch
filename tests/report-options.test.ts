import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'csv-parse/sync';
import { initialTerms, rangeProblem, type BillingQuery, type BillingTerms } from '../src/billing-model';
import { notedEntries, reportCsv } from '../src/billing-csv';
import { loadPeriod, report } from '../src/billing-report';
import { hasBillingIn, hour } from '../src/billing';
import { minute } from '../src/duration';
import { Tracker } from '../src/store';

test('a custom range explains what is wrong with its dates', () => {
  const problem = (from: string, to: string) => rangeProblem(from, to, '2026-12-15');
  assert.equal(problem('', '2026-12-01'), 'Choose a start date and an end date.');
  assert.equal(problem('2026-12-01', ''), 'Choose a start date and an end date.');
  assert.equal(problem('1969-12-31', '2026-12-01'), 'Choose dates from 1970 onward.');
  assert.equal(problem('2026-12-01', '12026-12-01'), 'Choose dates from 1970 onward.');
  assert.equal(problem('2026-12-02', '2026-12-01'), 'The end date must be on or after the start date.');
  assert.equal(problem('2026-12-16', '2026-12-20'), 'The start date must not be in the future.');
  assert.equal(problem('2025-01-01', '2026-01-02'), 'Choose at most 366 days.');
  for (const [from, to] of [
    ['2026-12-15', '2026-12-15'],
    ['2026-10-01', '2026-12-31'],
    ['2025-01-01', '2026-01-01'],
    ['2024-01-01', '2024-12-31'],
  ])
    assert.equal(problem(from, to), undefined);
});

const at = (value: string) => Date.parse(value);
function profile() {
  const clock = { now: at('2026-12-15T12:00') };
  const store = new Tracker(':memory:', () => clock.now);
  const create = (name: string, terms?: Partial<BillingTerms>) =>
    store.commit({
      kind: 'create',
      name,
      color: 0,
      icon: 0,
      start: false,
      ...(terms && {
        billing: {
          effective: '2020-01-01',
          terms: { ...initialTerms, billable: true, rate: 60, rounding: null, ...terms },
        },
      }),
    });
  const save = (projectId: number, start: string, minutes: number, note: string, billableMinutes?: number) =>
    store.commit({
      kind: 'save',
      projectId,
      start: at(start),
      end: at(start) + minutes * minute,
      note,
      billableMinutes,
    })!.changed[0];
  const csv = (query: BillingQuery, { notes = true, hidden = false, time = false } = {}) => {
    const data = loadPeriod(store, query, time ? 'tracking' : 'export', clock.now);
    const found = notes ? store.notes(notedEntries(data, query)) : undefined;
    const text = reportCsv(data, query, clock.now, hidden, time, found);
    return { text, rows: parse<Record<string, string>>(text, { bom: true, columns: true }) };
  };
  const view = (query: BillingQuery) =>
    report(loadPeriod(store, query, 'report', clock.now), query, clock.now);
  return { store, clock, create, save, csv, view };
}
const december = { period: 'custom', from: '2026-12-01', to: '2026-12-15' } as const;
const daily = { mode: 'up', increment: 60, scope: 'day' } as const;

test('each exported row holds the notes of the entries behind it', () => {
  const { store, create, save, csv, clock } = profile();
  create('Daily', { rounding: daily });
  create('Entry', {});
  save(1, '2026-12-01T13:00', 10, 'Second');
  save(1, '2026-12-01T09:00', 10, 'First, "quoted"\nline');
  save(1, '2026-12-01T15:00', 10, 'Second');
  save(1, '2026-12-01T16:00', 10, '');
  // A manual amount is charged on its own row, so its note stays out of the day's row.
  save(1, '2026-12-01T17:00', 10, 'By hand', 30);
  save(2, '2026-12-02T23:00', 120, 'Past midnight');
  save(2, '2026-12-04T09:00', 60, '=HYPERLINK("https://example.invalid")');
  save(1, '2026-12-05T09:00', 60, '@group');
  save(2, '2026-11-30T09:00', 60, 'Earlier work');
  save(2, '2026-12-06T09:00', 60, '');
  store.commit({ kind: 'start', id: 2, note: 'Running now' });
  clock.now += hour;
  const cells = (rows: Record<string, string>[]) =>
    rows.map((row) => [row.Project, row['Local date'].slice(-2), row.Calculation, row.Notes].filter(Boolean));
  const { rows, text } = csv(december);
  assert.deepEqual(cells(rows), [
    ['Daily', '01', 'daily', 'First, "quoted"\nline; Second'],
    ['Daily', '01', 'override', 'By hand'],
    ['Entry', '02', 'entry', 'Past midnight'],
    ['Entry', '03', 'entry', 'Past midnight'],
    ['Entry', '04', 'entry', '\'=HYPERLINK("https://example.invalid")'],
    ['Daily', '05', 'daily', "'@group"],
    ['Entry', '06', 'entry'],
    ['Entry', '15', 'running', 'Running now'],
  ]);
  assert.equal(Object.keys(rows[0]).at(-1), 'Notes');
  assert.doesNotMatch(text, /Earlier work/);

  // Hidden amounts and time-only files follow the same choice.
  const hidden = csv(december, { hidden: true });
  assert.deepEqual(cells(hidden.rows), cells(rows));
  assert.equal('Currency' in hidden.rows[0], false);
  const time = csv(december, { time: true });
  assert.deepEqual(Object.keys(time.rows[0]), ['Project', 'Local date', 'Tracked hours', 'Notes']);
  const first = time.rows.find((row) => row.Project === 'Daily')!;
  assert.equal(first.Notes, 'First, "quoted"\nline; Second; By hand');
  for (const options of [{}, { hidden: true }, { time: true }]) {
    const plain = csv(december, { ...options, notes: false });
    assert.equal('Notes' in plain.rows[0], false);
    assert.doesNotMatch(plain.text, /First|Second|By hand|midnight|HYPERLINK|Running/);
  }
});

test('billed rows list the notes entries have now, and a full cell says how many are left', () => {
  const { store, create, save, csv } = profile();
  create('Daily', { rounding: daily });
  create('Entry', {});
  const [kept, removed] = [
    save(1, '2026-12-01T09:00', 10, 'Kept'),
    save(2, '2026-12-01T09:00', 60, 'Removed'),
  ];
  store.commit({ kind: 'markBilled', projectIds: [1, 2], from: december.from, to: '2026-12-01' });
  store.commit({ ...kept, kind: 'save', end: kept.end!, note: 'Renamed' });
  store.commit({ kind: 'delete', id: removed.id });
  // Work after the billed dates gets a row of its own.
  save(1, '2026-12-02T09:00', 10, 'Next day');
  assert.deepEqual(
    csv(december).rows.map((row) => [row.Project, row['Billed status'], row.Notes]),
    [
      ['Daily', 'billed', 'Renamed'],
      ['Entry', 'billed-changed', ''],
      ['Daily', 'unbilled', 'Next day'],
    ],
  );
  for (let i = 0; i < 80; i++)
    save(
      1,
      '2026-12-03T' + String(9 + Math.floor(i / 60)).padStart(2, '0') + ':' + String(i % 60).padStart(2, '0'),
      1,
      String(i).padStart(500, 'n'),
    );
  const { Notes: cell } = csv({ ...december, from: '2026-12-03' }).rows[0];
  assert.ok(cell.length < 32767);
  assert.match(cell.slice(-20), /n62; and 17 more$/);
});

test('a project filter decides whether billing applies and includes archived projects', () => {
  const { store, create, save, csv, view } = profile();
  create('Client', {});
  create('Internal');
  save(1, '2026-12-01T09:00', 60, 'Work');
  save(2, '2026-12-01T09:00', 60, 'Chores');
  store.commit({ kind: 'archive', id: 1, archived: true });
  const chosen = (id: number) => ({ ...december, projects: [id] });
  assert.equal(hasBillingIn(store.snapshot(), chosen(1)), true);
  assert.equal(hasBillingIn(store.snapshot(), chosen(2)), false);
  assert.deepEqual(view(chosen(1)).totals.earnings, { USD: 6000 });
  assert.deepEqual(
    view(december).projects.map((p) => p.projectId),
    [1, 2],
  );
  assert.deepEqual(csv(chosen(2), { notes: false }).rows, [
    { Project: 'Internal', 'Local date': '2026-12-01', 'Tracked hours': '1' },
  ]);
  assert.equal(view(chosen(2)).elapsed, hour);
  // A project that no longer exists leaves nothing to report.
  assert.deepEqual(view(chosen(9)).projects, []);
});

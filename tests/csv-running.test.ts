import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Action } from '../src/model';
import { Tracker } from '../src/store';
import { exportCSV, planImport } from '../src/transfers';

const hour = 3600000;
function fixture(t: TestContext) {
  let now = Date.UTC(2026, 5, 10, 12);
  const store = new Tracker(':memory:', () => now);
  t.after(() => store.close());
  store.commit({ kind: 'create', name: 'A', color: 0, icon: 0, start: true });
  now += hour;
  const csv = exportCSV(store.snapshot(), now);
  const act = (action: Action) => store.commit(action);
  // The full list and the indexed reads used by the app must agree.
  const plan = (text = csv) => {
    const indexed = {
      projects: store.projects(),
      entries: (id: number, first: number, last: number) => store.importEntries(id, first, last),
    };
    const run = (source: typeof indexed | ReturnType<Tracker['snapshot']>) => {
      try {
        return planImport(text, source, now);
      } catch (error) {
        return (error as Error).message;
      }
    };
    const result = run(indexed);
    assert.deepEqual(run(store.snapshot()), result);
    return result;
  };
  return { store, csv, act, plan, advance: (ms: number) => (now += ms) };
}
const duplicate = { projects: [], entries: [], skipped: 1 };

test('an export taken while a timer ran imports again after the timer stopped', (t) => {
  const { act, plan, advance } = fixture(t);
  assert.deepEqual(plan(), duplicate);
  advance(hour);
  assert.deepEqual(plan(), duplicate, 'Still running');
  act({ kind: 'stop', id: 1 });
  assert.deepEqual(plan(), duplicate, 'Stopped later');
});

test('later entries inside the exported interval are kept and still compared', (t) => {
  const { store, csv, act, plan } = fixture(t);
  act({ kind: 'stop', id: 1 });
  const first = store.entry(1)!;
  act({ kind: 'save', ...first, end: first.start + 60000 });
  const later = { projectId: 1, start: first.start + 120000, end: first.start + 180000, note: 'Later' };
  act({ kind: 'save', ...later });
  assert.deepEqual(plan(), duplicate);
  const row = (start: number, end: number, note: string) =>
    ['A', new Date(start).toISOString(), new Date(end).toISOString(), note, 0, 0, 0, 0, 0].join(',') + '\r\n';
  assert.deepEqual(plan(csv + row(later.start, later.end, 'Later')), { ...duplicate, skipped: 2 });
  assert.match(
    String(plan(csv + row(later.start + 1000, later.end, 'Conflict'))),
    /^Overlapping time entries in A\. CSV record 2 \(.+ to .+\) overlaps an existing time entry \(.+ to .+\)\./,
  );
});

test('a changed start or note is still a conflict that names the row and dates', (t) => {
  const { store, act, plan, advance } = fixture(t);
  advance(hour);
  act({ kind: 'stop', id: 1 });
  act({ kind: 'save', ...store.entry(1)!, note: 'Changed' });
  const message = String(plan());
  assert.match(message, /Overlapping time entries in A\. .*CSV record 1 \(/);
  const shown = new Date(store.entry(1)!.start).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  assert.ok(message.includes(shown), message);
  assert.match(message, /Check running timers and CSV dates\.$/);
});

test('only running snapshots match by start, and conflicts can name two CSV rows', (t) => {
  const { csv, act, plan, advance } = fixture(t);
  advance(hour);
  act({ kind: 'stop', id: 1 });
  const closed = csv.replace(/,1\r\n$/, ',0\r\n');
  assert.notEqual(closed, csv);
  assert.match(String(plan(closed)), /Overlapping/);
  const rows =
    'Project,Start,End\nNew,2026-01-01T01:00:00Z,2026-01-01T02:00:00Z\nNew,2026-01-01T01:30:00Z,2026-01-01T03:00:00Z';
  assert.match(String(plan(rows)), /in New\. CSV record 2 \(.+\) overlaps CSV record 1 \(/);
});

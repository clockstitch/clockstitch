import test from 'node:test';
import assert from 'node:assert/strict';
import { fold, matchesName, searchWords, type SearchQuery } from '../src/entry-search';
import type { Action } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';
import { schema, searchSchema } from '../src/validation';

const minute = 60000;
function fixture(t: test.TestContext) {
  const now = 10_000 * minute;
  const tracker = new Tracker(':memory:', () => now);
  t.after(() => tracker.close());
  const project = (name: string) => {
    tracker.commit({ kind: 'create', name, color: 0, icon: 0, start: false });
    return tracker.projects().find((p) => p.name === name)!.id;
  };
  const add = (projectId: number, start: number, note: string, minutes = 5) =>
    tracker.commit({
      kind: 'save',
      projectId,
      start: start * minute,
      end: (start + minutes) * minute,
      note,
    })!.changed[0].id;
  const find = (query: Partial<SearchQuery> | string) =>
    tracker.readTransaction(() =>
      tracker.search({ text: '', limit: 100, ...(typeof query === 'string' ? { text: query } : query) }),
    );
  const notes = (query: Partial<SearchQuery> | string) => find(query).entries.map((e) => e.note);
  return { tracker, now, project, add, find, notes };
}

test('folding ignores case and accents in more than ASCII', () => {
  assert.equal(fold('RÉSUMÉ Zoë'), 'resume zoe');
  assert.equal(fold('Re\u0301sume\u0301'), 'resume');
  assert.equal(fold('STRASSE Straße'), 'strasse strasse');
  assert.equal(fold('Łódź Ærø İstanbul'), 'lodz aero istanbul');
  assert.equal(fold('ОБЗОР'), 'обзор');
  assert.equal(fold('ΟΔΟΣ'), fold('οδοσ'));
  // Vowel signs carry meaning in other scripts.
  assert.notEqual(fold('की'), fold('क'));
  assert.deepEqual(searchWords('  Café  cafe\tplan '), ['cafe', 'plan']);
  assert.ok(matchesName('Café redesign', searchWords('REDESIGN cafe')));
  assert.ok(!matchesName('Café redesign', searchWords('cafe site')));
});

test('search treats wildcard characters literally', (t) => {
  const { project, add, notes } = fixture(t);
  const id = project('Studio');
  add(id, 1, 'Done 100%');
  add(id, 10, 'Done 100 times');
  add(id, 20, 'snake_case');
  add(id, 30, 'snakeXcase');
  add(id, 40, 'C:\\temp');
  add(id, 50, 'C:/temp');
  assert.deepEqual(notes('100%'), ['Done 100%']);
  assert.deepEqual(notes('snake_case'), ['snake_case']);
  assert.deepEqual(notes('c:\\'), ['C:\\temp']);
  assert.deepEqual(notes('%'), ['Done 100%']);
  assert.deepEqual(notes("' OR 1=1 --"), []);
});

test('search finds accented and non-Latin notes and project names, archived or not', (t) => {
  const { tracker, project, add, notes } = fixture(t);
  const cafe = project('Café Zoë');
  const studio = project('Studio');
  add(cafe, 1, 'Menu');
  add(studio, 10, 'Résumé review');
  add(studio, 20, 'resume draft');
  add(studio, 30, 'Встреча с клиентом');
  tracker.commit({ kind: 'archive', id: cafe, archived: true });
  assert.deepEqual(notes('RESUME'), ['resume draft', 'Résumé review']);
  assert.deepEqual(notes('résumé'), ['resume draft', 'Résumé review']);
  assert.deepEqual(notes('ВСТРЕЧА'), ['Встреча с клиентом']);
  assert.deepEqual(notes('cafe zoe'), ['Menu']);
  // Words can match the project and the note separately, in any order.
  assert.deepEqual(notes('menu cafe'), ['Menu']);
  assert.deepEqual(notes('menu studio'), []);
  assert.deepEqual(notes({ text: 'resume', projectId: cafe }), []);
});

test('search pages through equal start times and totals every match', (t) => {
  const { tracker, now, project, add, find } = fixture(t);
  const ids = ['One', 'Two', 'Three'].map(project);
  for (let i = 0; i < 4; i++) for (const id of ids) add(id, i * 10, 'Work');
  tracker.commit({ kind: 'start', id: ids[0], note: 'Work now' });
  const override = add(ids[1], 100, 'Work billed');
  tracker.commit({
    kind: 'save',
    id: override,
    projectId: ids[1],
    start: 100 * minute,
    end: 105 * minute,
    note: 'Work billed',
    billableMinutes: 0,
  });
  const all = find('work');
  assert.deepEqual(all.totals, { count: 14, tracked: 13 * 5 * minute, running: [now] });
  assert.equal(all.more, false);
  assert.equal(all.entries.find((e) => e.id === override)!.billableMinutes, 0);
  assert.equal(all.entries[0].end, null);
  const seen = [];
  let page = find({ text: 'work', limit: 4 });
  assert.equal(page.totals!.count, 14);
  for (;;) {
    seen.push(...page.entries);
    if (!page.more) break;
    const { start, id } = page.entries.at(-1)!;
    page = find({ text: 'work', limit: 4, before: { start, id } });
    assert.equal(page.totals, undefined);
  }
  assert.deepEqual(seen, all.entries);
});

test('search dates include entries that start in the range', (t) => {
  const { project, add, find, notes } = fixture(t);
  const id = project('Studio');
  add(id, 90, 'Crosses in', 20);
  add(id, 110, 'First', 10);
  add(id, 190, 'Crosses out', 20);
  add(id, 210, 'After', 5);
  const range = { from: 100 * minute, until: 210 * minute };
  assert.deepEqual(notes(range), ['Crosses out', 'First']);
  assert.equal(find(range).totals!.tracked, 30 * minute);
  assert.deepEqual(find('missing'), {
    entries: [],
    more: false,
    totals: { count: 0, tracked: 0, running: [] },
  });
});

test('search requests are bounded', () => {
  const query = { text: 'a', limit: 100 };
  assert.ok(searchSchema.safeParse(query).success);
  for (const bad of [
    { ...query, text: 'a'.repeat(201) },
    { ...query, limit: 501 },
    { ...query, limit: 0 },
    { ...query, projectId: -1 },
    { ...query, before: { start: 1 } },
    { ...query, sql: '1' },
  ])
    assert.equal(searchSchema.safeParse(bad).success, false);
});

test('starting a timer again keeps the note and every start check', (t) => {
  const { tracker, now, project } = fixture(t);
  const [one, two] = ['One', 'Two'].map(project);
  tracker.commit({ kind: 'start', id: one, note: '  Homepage  ' });
  assert.deepEqual(
    { ...tracker.current().entries[0] },
    {
      id: 1,
      projectId: one,
      start: now,
      end: null,
      note: 'Homepage',
    },
  );
  // An ordinary start stays idempotent. One with a note must not lose it silently.
  tracker.commit({ kind: 'start', id: one });
  assert.throws(() => tracker.commit({ kind: 'start', id: one, note: 'Other' }), /already has a running/);
  assert.throws(() => tracker.commit({ kind: 'start', id: two, note: 'Other' }), /still running/);
  tracker.commit({ kind: 'start', id: two, note: 'Other', mode: 'switch' });
  tracker.commit({ kind: 'archive', id: one, archived: true });
  assert.throws(() => tracker.commit({ kind: 'start', id: one, note: '' }), /Restore this project/);
  assert.equal(schema.safeParse({ kind: 'start', id: two, note: 'x'.repeat(501) }).success, false);
});

test('only a project without entries can be deleted, with its billing and reviews', (t) => {
  const { tracker, project, add } = fixture(t);
  const used = project('Used');
  add(used, 1, 'Kept');
  const service = new Service(tracker, () => {});
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  const terms = {
    billable: true,
    currency: 'USD',
    rate: 10000,
    rounding: null,
    budget: null,
  };
  act({
    kind: 'create',
    name: 'Mistake',
    color: 0,
    icon: 0,
    start: false,
    billing: { effective: '2026-01-01', terms } as never,
  });
  const mistake = service.snapshot().projects.at(-1)!.id;
  act({ kind: 'reviewBilling', projectId: mistake, key: '1|2|3', decision: 'bill' } as never);
  assert.equal(service.projectUse(used).entries, true);
  assert.equal(service.projectUse(mistake).entries, false);
  assert.throws(() => service.projectUse(0), /Invalid project/);
  const before = tracker.snapshot();
  assert.equal(before.billing!.policies.length, 1);
  assert.throws(() => act({ kind: 'deleteProject', id: used }), /has time entries/);
  assert.throws(() => act({ kind: 'deleteProject', id: 99 }), /no longer exists/);
  assert.deepEqual(tracker.snapshot(), before);
  act({ kind: 'deleteProject', id: mistake });
  assert.deepEqual(
    service.snapshot().projects.map((p) => p.name),
    ['Used'],
  );
  const { policies, reviews } = service.snapshot().billing!;
  assert.deepEqual([policies, reviews], [[], []]);
  // The id is never reused for a new project.
  act({ kind: 'create', name: 'Mistake', color: 0, icon: 0, start: false });
  assert.ok(service.snapshot().projects.at(-1)!.id > mistake);
});

test('activity keeps the name of a deleted assistant project without offering undo', async (t) => {
  const { tracker } = fixture(t);
  const service = new Service(tracker, () => {});
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  act({ kind: 'connect', name: 'Helper', access: 'routine' });
  const code = service.connectionCode(service.snapshot().clients![0].id);
  await service.tool('Local MCP', { op: 'create', name: 'Suggested' }, new AbortController().signal, code);
  assert.equal(service.snapshot().activity![0].canUndo, true);
  act({ kind: 'deleteProject', id: service.snapshot().projects[0].id });
  const [row] = service.snapshot().activity!;
  assert.deepEqual([row.project, row.op, row.canUndo, row.undone], ['Suggested', 'create', false, false]);
  assert.throws(() => act({ kind: 'undoAutomatic', id: row.id }), /can no longer be undone/);
});

test('deleting a project drops the offer to restore its last entry', (t) => {
  const { tracker, project, add } = fixture(t);
  const id = project('Studio');
  const entry = add(id, 1, 'Only entry');
  const service = new Service(tracker, () => {});
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  const offer = act({ kind: 'delete', id: entry })!;
  assert.equal(service.snapshot().undo?.id, offer.id);
  act({ kind: 'deleteProject', id });
  assert.equal(service.snapshot().undo, undefined);
  assert.throws(() => act({ kind: 'undo', id: offer.id }), /can no longer be undone/);
});

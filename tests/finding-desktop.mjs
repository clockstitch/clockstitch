// Search, notes, clock formats, project cleanup and menus in the real app.
import assert from 'node:assert/strict';
import axe from 'axe-core';
import {
  actionTimeout,
  captureFailure,
  clean,
  click,
  desktopWindows,
  getState,
  openDesktop,
  saveWindowCoverage,
  tempHome,
  dialogsClosed,
} from './desktop-fixture.mjs';

const home = await tempHome();
let app;
try {
  const desktop = await openDesktop(home);
  app = desktop.app;
  const p = desktop.main;
  p.setDefaultTimeout(actionTimeout);
  // Nothing in this test may reach a browser or the Finder.
  await app.evaluate(({ shell }) => {
    globalThis.opened = [];
    shell.openExternal = async (url) => void globalThis.opened.push(url);
    shell.openPath = async () => '';
  });
  const errors = [];
  p.on('pageerror', (error) => errors.push(error.message));
  const go = (name) => click(p, name);
  const dialog = p.getByRole('dialog');
  const closed = () => dialogsClosed(p);
  const field = (name) => p.getByLabel(name, { exact: true });
  const focused = (locator) =>
    locator.evaluate(async (el) => {
      const limit = performance.now() + 3000;
      while (document.activeElement !== el && performance.now() < limit)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return document.activeElement === el;
    });
  const menu = (label) =>
    app.evaluate(({ Menu }, label) => {
      const items = Menu.getApplicationMenu().items.flatMap((item) => item.submenu?.items ?? []);
      items.find((item) => item.label === label).click();
    }, label);
  const act = (action, page = p) =>
    page.evaluate(async (action) => {
      const result = await window.clockstitch.dispatch((await window.clockstitch.get()).revision, action);
      if (result.error) throw Error(result.error);
    }, action);
  const setClock = async (clock) => {
    await p.evaluate((clock) => window.clockstitch.setDevice({ clock }), clock);
  };
  const audit = async (name) => {
    for (const colorScheme of ['light', 'dark']) {
      await p.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      for (const [width, height] of [
        [1024, 710],
        [680, 520],
        [340, 520],
      ]) {
        await p.setViewportSize({ width, height });
        const issues = await p.evaluate(async (source) => {
          if (!window.axe) (0, eval)(source);
          await document.fonts.ready;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const wide = [document.documentElement, ...document.querySelectorAll('main,dialog[open]')]
            .filter((el) => el.scrollWidth > el.clientWidth + 1)
            .map((el) => el.tagName + ' overflows');
          const result = await window.axe.run(document, {
            runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'],
          });
          return [
            ...wide,
            ...result.violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.failureSummary])]),
          ];
        }, axe.source);
        assert.deepEqual(issues, [], [name, colorScheme, width].join(' '));
      }
    }
    await p.setViewportSize({ width: 1024, height: 710 });
  };

  // The first project starts right away. Later ones start only when asked.
  await p.getByText(/its timer starts right away/).waitFor();
  await go('Create your first project');
  // The checked default alone is not unsaved work.
  await p.keyboard.press('Escape');
  await closed();
  await go('Create your first project');
  await field('Project name').fill('Studio');
  assert.ok(await field('Start timer now').isChecked());
  await go('Create project');
  await p.getByRole('button', { name: 'Stop Studio', exact: true }).waitFor();
  await menu('New project');
  await field('Project name').fill('Research');
  assert.equal(await field('Start timer now').isChecked(), false);
  await go('Create project');
  await closed();
  assert.equal((await getState(p)).entries.length, 1);
  console.log('First project starts by default OK');

  // Edit a running note in place. Clock ticks and other changes keep the draft.
  await go('Add note for Studio');
  const note = field('Note for Studio');
  assert.ok(await focused(note));
  await note.fill('Homepage draft');
  await act({ kind: 'create', name: 'Planning', color: 2, icon: 2, start: false });
  await p.getByText('Planning', { exact: true }).waitFor();
  const elapsed = p.locator('.timerow', { hasText: 'Studio' }).locator('.clock');
  const before = await elapsed.innerText();
  await p.waitForFunction(
    (before) =>
      [...document.querySelectorAll('.timerow')]
        .find((row) => row.textContent.includes('Studio'))
        .querySelector('.clock').innerText !== before,
    before,
  );
  assert.equal(await note.inputValue(), 'Homepage draft');
  assert.ok(await focused(note));
  await note.press('Escape');
  assert.ok(await focused(p.getByRole('button', { name: 'Add note for Studio' })));
  assert.equal((await getState(p)).entries[0].note, '');
  await go('Add note for Studio');
  await note.fill('Homepage plan');
  await note.press('Enter');
  const saved = p.getByRole('button', { name: 'Homepage plan, edit note for Studio' });
  assert.ok(await focused(saved));
  // A timer that stops elsewhere keeps the text until it is saved or canceled.
  await saved.click();
  await note.fill('Homepage plan and copy');
  const [running] = (await getState(p)).entries;
  await act({ kind: 'stop', id: 1 });
  await p.getByText('Timer stopped. Note not saved.').waitFor();
  assert.equal(await note.inputValue(), 'Homepage plan and copy');
  await note.press('Enter');
  await note.waitFor({ state: 'detached' });
  let entry = (await getState(p)).entries.find((e) => e.id === running.id);
  assert.equal(entry.note, 'Homepage plan and copy');
  assert.notEqual(entry.end, null);
  // Stop saves a note that is still open.
  await act({ kind: 'start', id: 2 });
  await go('Add note for Research');
  await field('Note for Research').fill('Interviews');
  await go('Stop Research');
  await p.getByRole('button', { name: 'Start Research', exact: true }).waitFor();
  entry = (await getState(p)).entries.find((e) => e.projectId === 2);
  assert.equal(entry.note, 'Interviews');
  assert.notEqual(entry.end, null);
  // The mini timer edits the same note.
  await act({ kind: 'start', id: 1, note: 'Homepage' });
  const { tray } = await desktopWindows(app);
  tray.setDefaultTimeout(actionTimeout);
  await tray.getByRole('button', { name: 'Homepage, edit note for Studio' }).click();
  await tray.getByLabel('Note for Studio').fill('Homepage launch');
  await tray.getByLabel('Note for Studio').press('Enter');
  await p.getByRole('button', { name: 'Homepage launch, edit note for Studio' }).waitFor();
  console.log('Running notes in both windows OK');

  // Past work for search. Noon avoids day boundaries in any time zone.
  const noon = await p.evaluate(() => new Date().setHours(12, 0, 0, 0));
  const day = (n) => p.evaluate(([t, n]) => new Date(t).setDate(new Date(t).getDate() - n), [noon, n]);
  await p.evaluate(async (noon) => {
    let { revision } = await window.clockstitch.get();
    for (let i = 0; i < 130; i++) {
      const start = new Date(noon);
      start.setDate(start.getDate() - 20 - i);
      const result = await window.clockstitch.dispatch(revision, {
        kind: 'save',
        projectId: 2 + (i % 2),
        start: +start,
        end: +start + 600000,
        note: i === 7 ? 'Résumé 100%' : i === 8 ? 'Resume 100 times' : 'Weekly check-in ' + i,
      });
      if (result.error) throw Error(result.error);
      ({ revision } = await window.clockstitch.get());
    }
  }, noon);
  await act({ kind: 'archive', id: 3, archived: true });

  await menu('Search time entries');
  const search = field('Search time entries');
  assert.ok(await focused(search));
  await p.getByText('Search notes and project names, or choose a project or dates.').waitFor();
  await audit('Empty search');
  await search.fill('weekly CHECK');
  await p.getByText('128 entries', { exact: true }).waitFor();
  const found = p.locator('.search .entry');
  assert.equal(await found.count(), 100);
  assert.equal(await p.locator('.search .groupname span').last().innerText(), '21h 20m tracked');
  await audit('Search results');
  await go('Show more');
  await p.waitForFunction(() => document.querySelectorAll('.search .entry').length === 128);
  assert.equal(await p.getByRole('button', { name: 'Show more' }).count(), 0);
  const order = await p.evaluate(() =>
    [...document.querySelectorAll('.search .name small')].map((el) =>
      Number(el.textContent.split(' ').at(-1)),
    ),
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    'Newest first',
  );
  // A change elsewhere refreshes the list without dropping rows already shown.
  await act({ kind: 'stop', id: 1 });
  await p.locator('.search [aria-busy=false]').waitFor();
  assert.equal(await found.count(), 128);
  await search.fill('resume 100');
  await p.getByText('2 entries', { exact: true }).waitFor();
  await search.fill('100%');
  await p.getByText('1 entry', { exact: true }).waitFor();
  assert.match(await found.innerText(), /Résumé 100%/);
  // Editing an old result uses the ordinary editor.
  await found.getByTitle(/time entry$/).click();
  await p.locator('textarea[name=note]').fill('Résumé 100% done');
  await go('Save');
  await closed();
  await found.getByText('Résumé 100% done').waitFor();
  await search.fill('nothing like this');
  await p.getByText('No matching time entries').waitFor();
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  // Archived projects can be searched, but not started.
  await p.locator('.search-filters select').selectOption({ label: 'Planning' });
  await p.getByText('65 entries', { exact: true }).waitFor();
  assert.equal(await p.getByRole('button', { name: /^Start again/ }).count(), 0);
  const [from, to] = await p.evaluate(
    (days) =>
      days.map((t) => {
        const d = new Date(t);
        return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
          .map((n) => String(n).padStart(2, '0'))
          .join('-');
      }),
    [await day(24), await day(20)],
  );
  await field('From').fill(from);
  await field('To').fill(to);
  await p.getByText('2 entries', { exact: true }).waitFor();
  await field('From').fill(to);
  await field('To').fill(from);
  await p.getByText('Choose a From date on or before the To date.').waitFor();
  await go('Clear filters');
  await p.getByText('Search notes and project names, or choose a project or dates.').waitFor();
  await search.press('Escape');
  await search.waitFor({ state: 'detached' });
  assert.ok(await focused(p.getByRole('button', { name: 'Search', exact: true })));
  console.log('Search, filters, paging and editing OK');

  // Start past work again with its note, after the usual question.
  await act({ kind: 'start', id: 1 });
  await menu('Search time entries');
  await search.fill('interviews');
  await go('Start again, Research');
  await dialog.waitFor();
  await dialog.getByRole('button', { name: /^Switch/ }).click();
  await closed();
  const toast = p.locator('.toasts [role=status] .toast');
  await toast.getByText('Switched to Research').waitFor();
  const live = (await getState(p)).entries.filter((e) => e.end === null);
  assert.deepEqual(
    live.map((e) => [e.projectId, e.note]),
    [[2, 'Interviews']],
  );
  assert.ok(await p.getByTitle('Start again when Research stops').first().isDisabled());
  // It is an ordinary start, so it can be undone and follows the start setting.
  await toast.getByRole('button', { name: 'Undo' }).click();
  await p.waitForFunction(async () => {
    const { entries } = await window.clockstitch.get();
    return entries.filter((e) => e.end === null).every((e) => e.projectId === 1);
  });
  await p.evaluate(() => window.clockstitch.setDevice({ onStart: 'parallel' }));
  await go('Start again, Research');
  await toast.getByText('Timer started').waitFor();
  assert.deepEqual(
    (await getState(p)).entries
      .filter((e) => e.end === null)
      .map((e) => [e.projectId, e.note])
      .sort(),
    [
      [1, ''],
      [2, 'Interviews'],
    ],
  );
  await p.evaluate(() => window.clockstitch.setDevice({ onStart: 'ask' }));
  await act({ kind: 'stopAll' });
  console.log('Start again OK');

  // End time and duration stay consistent on either clock, past midnight too.
  const past = await p.evaluate(
    (t) => {
      const d = new Date(t);
      return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
        .map((n) => String(n).padStart(2, '0'))
        .join('-');
    },
    await day(5),
  );
  for (const [clock, shown] of [
    ['12', /11:30\s*PM – .*12:15\s*AM/],
    ['24', /23:30 – .*00:15/],
  ]) {
    await setClock(clock);
    await menu('Add time');
    await go('Change day');
    await dialog.locator('input[type=date]').fill(past);
    await field('Hours').fill('1.5');
    await go('Set end time');
    await dialog.locator('[name=start]').fill('23:30');
    await dialog.locator('[name=end]').fill('00:15');
    await dialog.locator('[name=end]').blur();
    assert.equal(await field('Hours').inputValue(), '0');
    assert.equal(await field('Minutes').inputValue(), '45');
    assert.match(await dialog.locator('.time-summary').innerText(), shown);
    // A new duration moves the end and keeps the start.
    await field('Minutes').fill('20');
    // A native field always reports 24-hour values. A text field shows the chosen clock.
    const end = dialog.locator('[name=end]');
    const text = (await end.getAttribute('type')) === 'text';
    assert.match(await end.inputValue(), text && clock === '12' ? /^11:50\sPM$/ : /^23:50/);
    await dialog.locator('[name=end]').fill('00:15');
    if (clock === '12') await audit('Add time');
    await go('Cancel');
    await go('Discard changes');
    await closed();
  }
  // An end time or a note alone is unsaved work too.
  for (const [open, value, text] of [
    ['Set end time', '[name=end]', '09:30'],
    ['Add note', '[name=note]', 'Draft'],
  ]) {
    await menu('Add time');
    await go(open);
    await dialog.locator(value).fill(text);
    await p.keyboard.press('Escape');
    await p.getByRole('heading', { name: 'Discard your changes?' }).waitFor();
    await go('Discard changes');
    await closed();
  }
  await menu('Add time');
  await go('Change day');
  await dialog.locator('input[type=date]').fill(past);
  await field('Minutes').fill('45');
  await go('Set end time');
  await dialog.locator('[name=start]').fill('23:30');
  await dialog.locator('[name=end]').fill('00:15');
  await dialog.getByRole('button', { name: 'Add time', exact: true }).click();
  await closed();
  const late = (await getState(p)).entries.find((e) => e.end - e.start === 45 * 60000);
  assert.deepEqual(
    await p.evaluate(
      ({ start, end }) => [start, end].map((t) => new Date(t).toTimeString().slice(0, 5)),
      late,
    ),
    ['23:30', '00:15'],
  );
  // The clock applies to both windows without a restart.
  await act({ kind: 'start', id: 1 });
  await go('Timers');
  for (const [clock, pattern] of [
    ['12', /Running since \d{1,2}:\d\d\s*[AP]M/],
    ['24', /Running since \d\d:\d\d$/],
  ]) {
    await setClock(clock);
    await p.waitForFunction(
      (source) => new RegExp(source).test(document.querySelector('.timerow .name small')?.innerText ?? ''),
      pattern.source,
    );
  }
  // The running timer editor uses the chosen clock in its fields as well.
  for (const clock of ['12', '24']) {
    await setClock(clock);
    await p.getByTitle('Edit Studio time entry').click();
    await go('Stopped at…');
    const shown = await dialog.evaluate((el) =>
      [...el.querySelectorAll('input:not([type=hidden],[type=date])')].map(({ type, value }) => ({
        text: type === 'text',
        value,
      })),
    );
    assert.equal(shown.length, 2);
    for (const { text, value } of shown)
      assert.match(value, text && clock === '12' ? /[AP]M$/ : /T?\d\d:\d\d/);
    await go('Cancel');
    await closed();
  }
  await setClock('system');
  console.log('End time and clock formats OK');

  // Filter long project lists, and delete only projects without entries.
  for (let i = 0; i < 9; i++)
    await act({ kind: 'create', name: i ? 'Client ' + i : 'Café Zoë', color: i, icon: i, start: false });
  await menu('Projects');
  await field('Filter projects').fill('CAFE');
  await p.waitForFunction(() => document.querySelectorAll('main .project.entry').length === 1);
  await audit('Filtered projects');
  await p.getByTitle('Edit Café Zoë').last().click();
  await go('Delete');
  await p.getByText(/It has no time entries/).waitFor();
  await audit('Delete project');
  await go('Delete project');
  await closed();
  await p.getByText('Project deleted').waitFor();
  assert.ok(!(await getState(p)).projects.some((x) => x.name === 'Café Zoë'));
  await p.getByTitle('Edit Research').last().click();
  await go('Delete');
  await p.getByRole('heading', { name: 'This project has time entries' }).waitFor();
  assert.equal(await p.getByRole('button', { name: 'Delete project' }).count(), 0);
  await p.keyboard.press('Escape');
  await p.keyboard.press('Escape');
  await closed();
  // Billed work outlives its entries. Say how much of it goes with the project.
  const start5 = await day(5);
  await act({
    kind: 'create',
    name: 'Billed client',
    color: 1,
    icon: 1,
    start: false,
    billing: {
      effective: past,
      terms: { billable: true, rate: 100, currency: 'USD', rounding: null, budget: null },
    },
  });
  const client = (await getState(p)).projects.at(-1).id;
  await act({ kind: 'save', projectId: client, start: start5, end: start5 + 600000, note: '' });
  const work = (await getState(p)).entries.find((e) => e.projectId === client);
  await act({ kind: 'markBilled', from: past, to: past, projectIds: [client] });
  await act({ kind: 'delete', id: work.id });
  await p.getByTitle('Edit Billed client').last().click();
  await go('Delete');
  await dialog.getByText('This also deletes 0h 10m of billed work from 1 billed period.').waitFor();
  await audit('Delete billed project');
  await go('Delete project');
  await closed();
  const left = await getState(p);
  assert.ok(!left.projects.some((x) => x.id === client));
  assert.ok(!left.billing?.locks?.some((lock) => lock.projectId === client));
  console.log('Project filter and deletion OK');

  await p.evaluate(() => window.clockstitch.miniShortcut('Control+Alt+M'));
  await menu('Keyboard shortcuts');
  await p.getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor();
  await p.getByRole('heading', { name: 'In any app' }).waitFor();
  assert.match(
    await dialog.locator('.shortcuts').last().innerText(),
    /mini timer\s+(Control|Ctrl)\s+(Option|Alt)\s+M/,
  );
  await audit('Keyboard shortcuts');
  await p.keyboard.press('Escape');
  await closed();
  await menu('User guide');
  await menu('Report a problem');
  assert.deepEqual(await app.evaluate(() => globalThis.opened), [
    'https://github.com/clockstitch/clockstitch/blob/main/docs/guide.md',
    'https://github.com/clockstitch/clockstitch/issues/new/choose',
  ]);
  // Number hints follow the setting and stay out of the accessible names.
  await go('Timers');
  const start = p.getByRole('button', { name: 'Start Research', exact: true });
  assert.equal(await start.getAttribute('aria-keyshortcuts'), '2');
  assert.equal(await p.locator('.shortcut-hint').count(), 9);
  await audit('Timers with notes');
  await act({ kind: 'settings', key: 'shortcuts', value: false });
  await p.locator('.shortcut-hint').first().waitFor({ state: 'detached' });
  assert.equal(await start.getAttribute('aria-keyshortcuts'), null);
  // Forced colors keep the note field and its focus visible.
  await p.emulateMedia({ forcedColors: 'active' });
  await p.locator('button.timer-note').first().click();
  const outline = await p
    .locator('.timer-note textarea')
    .evaluate((el) => [getComputedStyle(el).outlineStyle, parseFloat(getComputedStyle(el).borderTopWidth)]);
  assert.ok(outline[0] !== 'none' || outline[1] > 0, 'Show the note field in forced colors');
  await p.keyboard.press('Escape');
  await p.emulateMedia({ forcedColors: 'none' });
  assert.deepEqual(errors, []);
  await saveWindowCoverage(app);
  console.log('Shortcuts, links, number hints and accessibility OK');
} catch (error) {
  await captureFailure('finding-desktop', app, error);
  throw error;
} finally {
  await clean(home, app);
}

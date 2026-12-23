// Report on chosen dates and projects, and export them with or without notes.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import axe from 'axe-core';
import { parse } from 'csv-parse/sync';
import {
  actionTimeout,
  captureFailure,
  clean,
  click,
  getState,
  openDesktop,
  saveWindowCoverage,
  tempHome,
} from './desktop-fixture.mjs';

const home = await tempHome();
const minute = 60000;
const now = new Date();
// Noon in the last days of one month and the first days of the next.
const at = (month, day) => new Date(now.getFullYear(), now.getMonth() + month, day, 12).getTime();
const key = (t) => new Date(t).toLocaleDateString('sv');
let app;
try {
  const desktop = await openDesktop(home);
  app = desktop.app;
  const p = desktop.main;
  p.setDefaultTimeout(actionTimeout);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  const go = (name) => click(p, name);
  const button = (name) => p.getByRole('button', { name, exact: true });
  const focused = () => p.evaluate(() => document.activeElement.title || document.activeElement.textContent);
  const dispatch = async (...actions) => {
    const revision = await p.evaluate(async (actions) => {
      const api = window.clockstitch;
      for (const a of actions) {
        const reply = await api.dispatch((await api.get()).revision, a);
        if (reply.error) throw Error(reply.error);
      }
      return (await api.get()).revision;
    }, actions);
    await p.locator('[data-revision="' + revision + '"]').waitFor();
  };
  // Small windows, including the smallest one at 200% zoom, in both themes.
  const audit = async (name) => {
    if (!(await p.evaluate(() => !!window.axe))) await p.evaluate(axe.source);
    for (const [width, height, colorScheme] of [
      [1056, 754, 'light'],
      [680, 520, 'dark'],
      [528, 377, 'light'],
      [340, 377, 'dark'],
    ]) {
      await p.setViewportSize({ width, height });
      await p.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      const problems = await p.evaluate(async () => {
        const values = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
        const result = await window.axe.run(document, { runOnly: { type: 'tag', values } });
        const found = result.violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => n.failureSummary)]);
        const selector = 'main,.report-toolbar,.report-toolbar *,.report-scope,.weekmenu:popover-open';
        for (const node of document.querySelectorAll(selector)) {
          const rect = node.getBoundingClientRect();
          if (node.clientWidth && node.scrollWidth > node.clientWidth + 1 && !node.matches('input'))
            found.push('overflow ' + node.className);
          if (rect.width && (rect.left < -1 || rect.right > innerWidth + 1))
            found.push('outside ' + node.className);
        }
        const open = document.querySelector('.weekmenu:popover-open')?.getBoundingClientRect();
        if (open && (open.bottom > innerHeight || open.height < 100)) found.push('popover ' + open.height);
        return found;
      });
      assert.deepEqual(problems, [], name + ' at ' + width);
    }
    await p.setViewportSize({ width: 1056, height: 754 });
    await p.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  };
  const project = (name, color, billing) => ({
    kind: 'create',
    name,
    color,
    icon: color,
    start: false,
    ...(billing && {
      billing: {
        effective: '2020-01-01',
        terms: { billable: true, rate: 100, currency: 'USD', rounding: null, budget: null, ...billing },
      },
    }),
  });
  const entry = (projectId, start, minutes, note) => ({
    kind: 'save',
    projectId,
    start,
    end: start + minutes * minute,
    note,
  });
  const daily = { mode: 'up', increment: 60, scope: 'day' };
  await dispatch(
    project('Website', 0, { rounding: daily }),
    project('Support', 1, { currency: 'EUR', rate: 80 }),
    project('Internal', 2),
    entry(1, at(-2, 27), 20, 'Homepage'),
    entry(1, at(-2, 27) + 60 * minute, 20, '=1+1'),
    entry(1, at(-1, 2), 60, 'Checkout'),
    entry(2, at(-1, 3), 90, 'Server move'),
    entry(3, at(-1, 3), 30, 'Planning'),
    entry(1, at(-1, 20), 120, 'Outside the dates'),
    { kind: 'archive', id: 2, archived: true },
  );
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Reports');
  await go('Custom');
  const totals = p.locator('.billing-totals');
  const earned = (text) => p.locator('.stat.earnings').filter({ hasText: text }).waitFor();
  await earned('300.00 USD');

  // Last month comes first. Wrong dates say why and keep the report as it was.
  const dates = p.getByTitle('Choose dates');
  const from = p.getByLabel('From', { exact: true });
  const to = p.getByLabel('To', { exact: true });
  await dates.focus();
  await p.keyboard.press('Enter');
  await from.waitFor();
  assert.deepEqual([await from.inputValue(), await to.inputValue()], [key(at(-1, 1)), key(at(0, 0))]);
  await audit('Dates');
  const problem = p.locator('#report-dates-problem');
  for (const [first, last, message] of [
    [key(at(-1, 6)), key(at(-2, 27)), 'The end date must be on or after the start date.'],
    ['2020-01-01', key(at(-1, 6)), 'Choose at most 366 days.'],
    [key(at(1, 1)), key(at(1, 5)), 'The start date must not be in the future.'],
    ['', key(at(-1, 6)), 'Choose a start date and an end date.'],
  ]) {
    await from.fill(first);
    await to.fill(last);
    await to.press('Enter');
    await problem.filter({ hasText: message }).waitFor();
    assert.equal(await from.getAttribute('aria-describedby'), 'report-dates-problem');
  }
  await earned('300.00 USD');
  await audit('Date problem');
  await from.fill(key(at(-2, 27)));
  await to.press('Enter');
  await from.waitFor({ state: 'detached' });
  assert.match(await focused(), /Choose dates/);
  await earned('200.00 USD');
  await earned('120.00 EUR');

  // The same number of days moves back and forward.
  await p.getByTitle('Previous dates').click();
  await p.getByText('No time tracked in this period').waitFor();
  await p.getByTitle('Next dates').click();
  await earned('200.00 USD');

  const file = join(home, 'report.csv');
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, file);
  const save = async (label) => {
    await go('Export ' + label + ' CSV');
    const name = label[0].toUpperCase() + label.slice(1);
    await p.getByText(name + ' CSV saved', { exact: true }).waitFor();
    return parse(await readFile(file, 'utf8'), { bom: true, columns: true });
  };
  // Every currency on screen matches the file, for all or some projects.
  const reconcile = async (rows) => {
    const sums = {};
    for (const row of rows)
      if (row.Currency) sums[row.Currency] = (sums[row.Currency] ?? 0) + Number(row['Estimated amount']);
    const shown = (await p.locator('.stat.earnings').innerText()).match(/[\d,.]+ [A-Z]{3}/g);
    assert.deepEqual(
      shown.sort(),
      Object.entries(sums)
        .map(([code, sum]) => sum.toFixed(2) + ' ' + code)
        .sort(),
    );
  };
  const all = await save('billing');
  await reconcile(all);
  assert.equal(all.length, 4);
  assert.equal('Notes' in all[0], false);

  // The result goes away with its report and does not come back.
  await p.getByTitle('Previous dates').click();
  await p.getByTitle('Next dates').click();
  await earned('200.00 USD');
  assert.equal(await p.locator('.export-status').innerText(), '');

  // Archived projects with work in these dates can be chosen.
  const options = button('Report options');
  await options.focus();
  await p.keyboard.press('Enter');
  const check = (name) => p.getByRole('checkbox', { name });
  await check(/^Support/).waitFor();
  await audit('Options');
  await check(/^Support/).check();
  await p.locator('.billing-project').filter({ hasText: 'Website' }).waitFor({ state: 'detached' });
  await earned('120.00 EUR');
  await check(/^Internal/).check();
  await p.locator('.billing-project').filter({ hasText: 'Internal' }).waitFor();
  await check('Include notes in the CSV').check();
  await p.getByText('Notes will be in the CSV file.').waitFor();
  await audit('Options in use');
  await p.keyboard.press('Escape');
  assert.match(await focused(), /Report options/);
  await p.getByText('Showing only Support, Internal.', { exact: false }).waitFor();
  assert.match(await options.getAttribute('aria-description'), /Projects filtered. Notes included/);
  await audit('Chosen projects');
  let rows = await save('billing');
  await reconcile(rows);
  assert.deepEqual(rows.map((row) => row.Notes).sort(), ['Planning', 'Server move']);
  // Notes stay when amounts are hidden, because the option is still on.
  await go('Hide amounts');
  rows = await save('hours');
  assert.equal('Currency' in rows[0], false);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.Notes));
  await go('Show amounts');

  // Without a billable project in view, the file holds tracked time only.
  await options.click();
  await check(/^Support/).uncheck();
  await p.keyboard.press('Escape');
  await button('Export time CSV').waitFor();
  rows = await save('time');
  assert.deepEqual(rows, [
    { Project: 'Internal', 'Local date': key(at(-1, 3)), 'Tracked hours': '0.5', Notes: 'Planning' },
  ]);
  await go('Show all projects');
  assert.match(await focused(), /Report options/);
  await earned('200.00 USD');
  rows = await save('billing');
  assert.equal(rows.find((row) => row.Calculation === 'daily').Notes, 'Homepage; =1+1');

  // The dates stay after leaving the page. Notes are off again.
  await go('Projects');
  await go('Reports');
  await earned('200.00 USD');
  assert.equal(await p.getByText('Notes will be in the CSV file.').count(), 0);
  assert.equal('Notes' in (await save('billing'))[0], false);

  // Only the chosen dates are marked as billed.
  await go('Mark as billed');
  await click(p.getByRole('dialog'), /^Mark \d projects as billed$/);
  await p.getByRole('dialog').waitFor({ state: 'detached' });
  await p.locator('.billed-status').filter({ hasText: 'Billed' }).waitFor();
  assert.deepEqual(
    (await getState(p)).billing.locks.map(({ projectId, start, end }) => [projectId, start, end]),
    [1, 2].map((id) => [id, key(at(-2, 27)), key(at(-1, 6))]),
  );
  await reconcile(await save('billing'));

  // A filter also applies to the other periods, and days open from a range.
  await p.locator('.billing-project summary').filter({ hasText: 'Support' }).click();
  await p.locator('.billing-project .day-totals button').first().click();
  await p.getByLabel('Choose day', { exact: true }).waitFor();
  await options.click();
  await check(/^Internal/).check();
  await p.keyboard.press('Escape');
  await p.locator('.billing-project').filter({ hasText: 'Support' }).waitFor({ state: 'detached' });
  assert.match(await totals.innerText(), /0h 30m/);
  assert.equal(await button('Export time CSV').count(), 1);
  await go('Week');
  await p.getByTitle('Choose week').press('Enter');
  await p.getByTitle('Previous month').focus();
  await p.keyboard.press('Escape');
  assert.match(await focused(), /Choose week/);
  await go('Month');
  await p.locator('.trend').waitFor();
  assert.doesNotMatch(await p.locator('.billing-report').innerText(), /Website|Support/);
  assert.deepEqual(errors, []);
  await saveWindowCoverage(app);
  console.log('Custom dates, chosen projects, exported notes and billed ranges passed.');
} catch (error) {
  await captureFailure('report-options', app, error);
  throw error;
} finally {
  await clean(home, app);
}

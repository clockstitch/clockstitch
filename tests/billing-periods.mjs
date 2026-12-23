// Mark work as billed, change it afterwards and move to another time zone.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
// Two days in one finished month, away from its edges.
const at = (day, hour) => new Date(now.getFullYear(), now.getMonth() - 1, day, hour).getTime();
const local = (t) => new Date(t).toLocaleDateString('sv');
const month = local(at(12, 0)).slice(0, 7);
let app;
try {
  let desktop = await openDesktop(home);
  app = desktop.app;
  let p = desktop.main;
  const errors = [];
  const watch = () => {
    p.setDefaultTimeout(actionTimeout);
    p.on('pageerror', (e) => errors.push(e.message));
  };
  watch();
  const go = (name) => click(p, name);
  const button = (name) => p.getByRole('button', { name, exact: true });
  const dialog = p.getByRole('dialog');
  const closed = () => dialog.waitFor({ state: 'detached' });
  const main = p.locator('main');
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
  const audit = async (name) => {
    if (!(await p.evaluate(() => !!window.axe))) await p.evaluate(axe.source);
    const issues = await p.evaluate(async () => {
      const values = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
      const result = await window.axe.run(document, { runOnly: { type: 'tag', values } });
      return result.violations.map((v) => [v.id, v.nodes.slice(0, 4).map((n) => n.failureSummary)]);
    });
    assert.deepEqual(issues, [], name + ' accessibility');
  };
  const budget = {
    period: 'month',
    basis: 'billable',
    minutes: 120,
    overage: 'review',
    thresholds: [],
    desktop: false,
  };
  const terms = { billable: true, rate: 100, currency: 'USD', rounding: null, budget: null };
  const project = (name, color, values) => ({
    kind: 'create',
    name,
    color,
    icon: color,
    start: false,
    billing: { effective: '2020-01-01', terms: { ...terms, ...values } },
  });
  const entry = (projectId, day, hour, minutes, note = '') => ({
    kind: 'save',
    projectId,
    start: at(day, hour),
    end: at(day, hour) + minutes * minute,
    note,
  });
  await dispatch(
    project('Website', 0),
    project('Support', 1, { budget }),
    entry(1, 12, 9, 60, 'Homepage'),
    entry(1, 13, 9, 90),
    entry(2, 12, 11, 180),
  );
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Reports');
  await go('Month');
  await p.getByLabel('Choose month', { exact: true }).fill(month);
  const status = p.locator('.billed-status');
  await status.filter({ hasText: 'Not billed yet' }).waitFor();

  // A project with undecided overages is left out and named.
  await go('Mark as billed');
  await dialog.getByRole('list', { name: 'Left out' }).getByText('Review 1 overage first').waitFor();
  assert.match(
    await dialog.getByRole('list', { name: 'Will be marked as billed' }).innerText(),
    /Website\s+2h 30m billable · \$250\.00 USD/,
  );
  await audit('Mark as billed');
  await click(dialog, 'Mark as billed');
  await closed();
  await status.filter({ hasText: 'Partly billed' }).waitFor();
  assert.ok(await status.evaluate((el) => el === document.activeElement));
  const website = p.locator('.billing-project').filter({ hasText: 'Website' });
  const locks = (await getState(p)).billing.locks;
  assert.deepEqual(
    locks.map((lock) => [lock.projectId, lock.start]),
    [[1, month + '-01']],
  );
  assert.match(await website.locator('summary').first().innerText(), /Billed/);

  // An entry opens its editor from the day report. The report keeps the
  // billed amount and shows what the edit would change.
  await go('Day');
  const day = p.getByLabel('Choose day', { exact: true });
  await day.fill(month + '-12');
  await website.locator('summary').first().click();
  const open = website.locator('.entry-open');
  await open.focus();
  await p.keyboard.press('Enter');
  await dialog.getByText('Some of this time is marked as billed.', { exact: false }).waitFor();
  await dialog.getByLabel('Minutes', { exact: true }).fill('30');
  await click(dialog, 'Save');
  await closed();
  await p.getByText(/Entries changed in 1 billed project/).waitFor();
  await go('Show changes');
  const change = website.locator('.billed-change');
  assert.match(
    (await change.innerText()).replaceAll('\u2060', ''),
    /\+0h 30m tracked · \+0h 30m billable · \+\$50\.00/,
  );
  assert.match(await p.locator('.stat.earnings').innerText(), /300\.00 USD/);
  await audit('Changed after billing');
  const csv = async () => {
    const file = join(home, 'billing.csv');
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    }, file);
    await go('Export billing CSV');
    await p.getByText('Billing CSV saved', { exact: true }).waitFor();
    return parse(await readFile(file, 'utf8'), { bom: true, columns: true });
  };
  const statuses = async () =>
    Object.fromEntries((await csv()).map((row) => [row.Project, row['Billed status']]));
  assert.deepEqual(await statuses(), { Website: 'billed-changed', Support: 'unbilled' });
  // Hidden amounts stay hidden in the difference too.
  await go('Hide amounts');
  await website.locator('.billed-change').or(website.locator('summary')).first().waitFor();
  await go('Show changes');
  assert.doesNotMatch(await main.innerText(), /\$|USD/);
  await go('Show amounts');
  await p.locator('.stat.earnings').waitFor();

  // Unmarking names every date it covers, even from a report for one of them.
  await go('Show changes');
  await website.getByRole('button', { name: /^Unmark Website/ }).click();
  assert.match(await dialog.innerText(), /Website · .+ 1, \d+ – .+ \d+, \d+/);
  await go('Cancel');
  await closed();
  assert.equal((await getState(p)).billing.locks.length, 1);
  await website.getByRole('button', { name: /^Unmark Website/ }).click();
  await audit('Unmark');
  await click(dialog, 'Unmark');
  await closed();
  await p.locator('.stat.earnings').filter({ hasText: '350.00 USD' }).waitFor();
  assert.equal((await getState(p)).billing.locks, undefined);

  // Deleting an entry here offers the same undo as the entry list.
  await website.locator('.entry-open').click();
  await go('Delete');
  await click(p.getByRole('dialog', { name: /Delete/ }), 'Delete');
  await closed();
  await go('Undo');
  await p.locator('.stat.earnings').filter({ hasText: '350.00 USD' }).waitFor();

  // Archiving a project does not hide what it charged.
  await dispatch({ kind: 'archive', id: 1, archived: true }, { kind: 'archive', id: 2, archived: true });
  await p.locator('.stat.earnings').filter({ hasText: '350.00 USD' }).waitFor();
  await button('Export billing CSV').waitFor();
  await go('Settings');
  assert.equal(await button('Billing').count(), 0);
  await dispatch({ kind: 'archive', id: 1, archived: false }, { kind: 'archive', id: 2, archived: false });

  // Changing the time zone explains itself first, then names it in reports.
  const zone = (await getState(p)).billing.zone;
  const other = zone === 'Pacific/Kiritimati' ? 'Asia/Tokyo' : 'Pacific/Kiritimati';
  await go('Change billing time zone');
  const save = dialog.getByRole('button', { name: 'Recalculate and save' });
  assert.equal(await save.isDisabled(), true);
  await dialog.getByText(/Unbilled work is recalculated when you save/).waitFor();
  await dialog.getByRole('combobox').selectOption(other);
  await audit('Billing time zone');
  await save.click();
  await closed();
  assert.equal((await getState(p)).billing.zone, other);
  await p.getByText(/This computer uses/).waitFor();
  await go('Reports');
  await p.getByText('Dates follow the billing time zone, ' + other + '.').waitFor();
  await go('Month');
  await p.getByLabel('Choose month', { exact: true }).fill(month);
  await p.locator('.stat.earnings').waitFor();
  assert.match(await p.locator('.billing-totals').innerText(), /6h 00m/);
  await go('Time entries');
  await day.fill(month + '-12');
  await p.locator('.ledger-row').first().waitFor();
  assert.doesNotMatch(await main.innerText(), /Nonbillable/);
  await saveWindowCoverage(app);

  // A currency from another version neither stops the app nor disappears.
  await app.close();
  const db = new DatabaseSync(join(home, 'clockstitch.sqlite'));
  db.exec("UPDATE billing_policies SET terms=replace(terms,'USD','DEM')");
  db.close();
  desktop = await openDesktop(home);
  app = desktop.app;
  p = desktop.main;
  watch();
  await click(p, 'Projects');
  await p.getByTitle('Edit billing for Website').click();
  const currency = p.getByRole('dialog').getByLabel('Currency');
  assert.equal(await currency.inputValue(), 'DEM');
  await currency.selectOption('CHF');
  await click(p, 'Save');
  await p.getByRole('dialog').waitFor({ state: 'detached' });
  // The next project to turn on billing starts with the same currency.
  await click(p, 'New project');
  await p.getByRole('dialog').getByRole('button', { name: 'Billing', exact: true }).click();
  await p.getByLabel('Billable project').check();
  assert.equal(await p.getByRole('dialog').getByLabel('Currency').inputValue(), 'CHF');
  assert.deepEqual(errors, []);
  await saveWindowCoverage(app);
  console.log('Billed periods, later changes, billing time zone, entry editing and saved currencies passed.');
} catch (error) {
  await captureFailure('billing-periods', app, error);
  throw error;
} finally {
  await clean(home, app);
}

// Exercise both Electron windows, the SQLite worker and the real CSV writer.
// Only the save dialog is replaced, so nothing leaves the temporary profile.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import axe from 'axe-core';
import {
  actionTimeout,
  backgroundTests,
  clean,
  tempHome,
  openDesktop,
  click,
  discardChanges,
  desktopWindows,
  getState,
  saveWindowCoverage,
  captureFailure,
} from './desktop-fixture.mjs';

const home = await tempHome();
const capture = resolve('.cache/billing');
const minute = 60000;
const today = new Date();
const date = (offset, d = 1, h = 0) =>
  new Date(today.getFullYear(), today.getMonth() + offset, d, h).getTime();
const local = (t) => {
  const d = new Date(t);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
};
const effective = local(date(-7));
const offset = today.getDate() > 3 ? 0 : -1;
const base = date(offset, 2, 1);
const weekDay = local(base);
const rule = { mode: 'up', scope: 'entry', increment: 30 };
const budget = {
  period: 'month',
  basis: 'billable',
  minutes: 1200,
  overage: 'review',
  thresholds: [80, 90, 100],
  desktop: false,
};
const terms = { billable: true, rate: 100, currency: 'USD', rounding: null, budget };
const project = (name, color, values) => ({
  kind: 'create',
  name,
  color,
  icon: color,
  pinned: false,
  start: false,
  ...(values && { billing: { effective, terms: { ...terms, ...values } } }),
});
const entry = (projectId, start, minutes) => ({
  kind: 'save',
  projectId,
  start,
  end: start + minutes * minute,
  note: 'Private planning',
});
let app;
try {
  await mkdir(capture, { recursive: true });
  const desktop = await openDesktop(home);
  app = desktop.app;
  const p = desktop.main;
  p.setDefaultTimeout(actionTimeout);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  const go = (name) => click(p, name);
  const dialog = p.getByRole('dialog');
  const close = () => dialog.waitFor({ state: 'detached' });
  const timeOnly = async (view = p.locator('main')) => {
    assert.doesNotMatch(await view.innerHTML(), /Estimated|\$|USD|2,000|50\.00|Rate not set/i);
    assert.equal(await view.locator('.entry-value').count(), 0);
  };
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
  const report = async () =>
    p.evaluate(
      async (day) =>
        window.clockstitch.billingReport({ day, period: 'month' }, (await window.clockstitch.get()).revision),
      base,
    );
  const audit = async (name) => {
    if (!(await p.evaluate(() => !!window.axe))) await p.evaluate(axe.source);
    const issues = await p.evaluate(async () => {
      const result = await window.axe.run(document, {
        runOnly: {
          type: 'tag',
          values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
        },
      });
      return result.violations.map((v) => [
        v.id,
        v.nodes.slice(0, 4).map((n) => [n.target, n.failureSummary]),
      ]);
    });
    assert.deepEqual(issues, [], name + ' accessibility');
  };
  const snap = async (name, page = p) => {
    await page.mouse.move(2, 2);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      for (const node of document.querySelectorAll(
        'main,dialog[open],.billing-report,.report-toolbar,.report-export,.export-status,.chart-navigation,.chart-views,.chart-controls,.graph-style,.trend-panel,.trend,.week-chart,.week-heading,.plot-value,.chart-side,.chart-directory,.series-heading,.trend-row,.trend-summary,.trend-columns,.series-toggle,.history-month,.lines-total,.project-share,.share-ring,.project-table,.compact-billing,.date-history,.chart-tools,.project-breakdown,.report-entries,.pace-body,.pace-detail,.pace-crossings,.reporthead,.budget-warning,.project-budget,.daily-details,.daily-toggle,.project-columns,.billing-line,.billing-fields,.billing-preview',
      )) {
        if (node.scrollWidth > node.clientWidth + 1)
          throw Error(node.className + ' overflow ' + node.scrollWidth + ' > ' + node.clientWidth);
      }
      const labels = [...document.querySelectorAll('.trend-plot .plot-value')].map((e) =>
        e.getBoundingClientRect(),
      );
      for (let i = 1; i < labels.length; i++) {
        const a = labels[i - 1],
          b = labels[i];
        if (a.right > b.left && a.bottom > b.top && b.bottom > a.top)
          throw Error('Adjacent graph values overlap at column ' + (i + 1));
      }
    });
    await page.screenshot({
      path: join(capture, name + '.png'),
      animations: 'disabled',
      scale: 'css',
      caret: 'hide',
    });
  };
  await p.setViewportSize({ width: 1040, height: 840 });
  await p.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await go('Settings');
  assert.equal(await p.getByRole('button', { name: 'Billing', exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: 'Export CSV', exact: true }).count(), 1);
  await go('Timers');
  await go('Create your first project');
  await p.getByRole('checkbox', { name: 'Start timer now', checked: true }).uncheck();
  // An unnamed draft can visit the other sections. Submitting it returns
  // to the editable name instead of leaving a hidden required field invalid.
  await go('Budget');
  await go('Create project');
  const nameInput = dialog.getByLabel('Project name');
  await nameInput.waitFor();
  await dialog.locator('input[name=name]:focus').waitFor();
  assert.equal(await nameInput.evaluate((el) => el.validity.valueMissing), true);
  await p.setViewportSize({ width: 404, height: 636 });
  await nameInput.fill('An unusually long project name with sixty-four characters in full');
  await go('Budget');
  const heading = await dialog.locator('.heading h2').boundingBox();
  const dismiss = await dialog.getByTitle('Close', { exact: true }).boundingBox();
  assert.ok(
    dismiss.x >= heading.x + heading.width && dismiss.y < heading.y + heading.height,
    'Keep Close beside a long project name at high zoom',
  );
  await go('Details');
  await p.setViewportSize({ width: 1040, height: 840 });
  await nameInput.fill('Design studio');
  await go('Billing');
  assert.equal(await nameInput.isVisible(), false);
  assert.equal(await dialog.getByRole('heading').first().innerText(), 'Design studio');
  await dialog.getByLabel('Apply changes from').fill(effective);
  await dialog.getByLabel('Billable project').check();
  await dialog.getByLabel('Hourly rate').fill('100');
  await dialog.locator('.effective-control').getByRole('button', { name: 'Reset edits' }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'View history' }).count(), 0);
  await go('Budget');
  await dialog.getByLabel('Hour budget').check();
  const picker = dialog.getByRole('group', { name: 'Alert me at' });
  const point = (n) => picker.getByRole('button', { name: new RegExp('^' + n + '%') });
  const selections = () => picker.getByRole('button', { pressed: true }).allInnerTexts();
  const verifyAlerts = async (times) => {
    assert.deepEqual(
      (await selections()).map((t) => t.replace(/\s+/g, ' ')),
      times,
    );
  };
  // Percentages can be picked before the duration is known. Selecting the
  // matching preset should finish the pending alert without duplicating it.
  await go('Custom');
  await picker.getByText('Set a budget to see alert times.').waitFor();
  await picker.getByLabel('Custom alert percentage').fill('75');
  await point(75).click();
  await verifyAlerts(['75%', '80%', '90%', '100%']);
  assert.equal(await picker.getByLabel('Custom alert percentage').count(), 0);
  await point(75).click();
  await dialog.getByLabel('Extra minutes').fill('1');
  await verifyAlerts(['80% 48s', '90% 54s', '100% 1 min']);
  await dialog.getByLabel('Extra minutes').fill('0');
  await dialog.getByLabel('Budget hours').fill('20');
  const defaults = ['80% 16h', '90% 18h', '100% 20h'];
  await verifyAlerts(defaults);
  await point(50).click();
  await point(75).click();
  await verifyAlerts(['50% 10h', '75% 15h', ...defaults]);
  await point(75).click();
  await point(50).click();
  const sendDesktop = dialog.getByLabel('Send desktop alerts');
  assert.equal(await sendDesktop.isChecked(), true, 'A new budget starts with desktop alerts');
  await sendDesktop.uncheck();
  assert.equal(await dialog.getByRole('button', { name: 'Test alert' }).count(), 0);
  await app.evaluate(({ ipcMain, shell }) => {
    ipcMain.removeHandler('check-alert-permission');
    ipcMain.handle('check-alert-permission', () => 'disabled');
    shell.openExternal = async () => {
      throw Error('Settings unavailable');
    };
  });
  await sendDesktop.check();
  await dialog.getByText(/Notifications are off for Clockstitch/).waitFor();
  await go('Open notification settings');
  await dialog.getByText(/Open Notifications in system settings/).waitFor();
  // Exercise the real button, preload and main handler. Keep desktop tests
  // quiet by replacing only the native platform delivery in this process.
  await app.evaluate(({ Notification }) => {
    Notification.isSupported = () => true;
    let blocked = true;
    Notification.prototype.show = function () {
      if (blocked) this.emit('failed', {}, 'OS refusal');
      else this.emit('show', {});
      blocked = false;
    };
  });
  const beforeTest = await getState(p);
  await go('Test alert');
  await dialog.getByText(/Desktop alert unavailable/).waitFor();
  await go('Test alert');
  await dialog.getByText(/Delivery unconfirmed/).waitFor();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('test-budget-alert');
    const results = ['disabled', 'sent'];
    ipcMain.handle('test-budget-alert', () => results.shift());
  });
  await go('Test alert');
  await dialog.getByText(/Notifications are off for Clockstitch/).waitFor();
  await go('Test alert');
  await dialog.getByText(/Test alert sent/).waitFor();
  assert.deepEqual(await getState(p), beforeTest);
  await sendDesktop.uncheck();
  assert.equal(await dialog.getByText('Open notification settings').count(), 0);
  const custom = picker.getByLabel('Custom alert percentage');
  const customButton = picker.getByRole('button', { name: 'Custom', exact: true });
  const addAlert = picker.getByRole('button', { name: 'Add', exact: true });
  const createProject = dialog.getByRole('button', { name: 'Create project' });
  await go('Custom');
  assert.equal(await custom.inputValue(), '85');
  await picker.getByText('17h used · 3h left').waitFor();
  await custom.fill('83');
  await point(50).click();
  await point(50).click();
  await go('Custom');
  assert.equal(await custom.count(), 1);
  assert.equal(await custom.inputValue(), '83');
  assert.ok(
    await custom.evaluate((el) => document.activeElement === el && el.selectionEnd - el.selectionStart === 2),
  );
  await custom.press('Escape');
  assert.ok(await customButton.evaluate((el) => document.activeElement === el));
  assert.ok(await createProject.isEnabled());
  await verifyAlerts(defaults);
  await go('Custom');
  for (const bad of ['', '0', '101', '5.5', '1e1']) {
    await custom.fill(bad);
    assert.ok(await addAlert.isDisabled());
    assert.ok(await createProject.isDisabled());
  }
  await custom.fill('80');
  await picker.getByText(/already set for 80%/).waitFor();
  await custom.press('Enter');
  assert.ok(await createProject.isDisabled());
  await go('Billing');
  assert.equal(await dialog.getByLabel('Hourly rate').inputValue(), '100');
  assert.ok(await createProject.isDisabled());
  await dialog.getByText(/Add or cancel the custom alert/).waitFor();
  await go('Budget');
  assert.equal(await custom.inputValue(), '80');
  await custom.fill('85');
  await go('Add');
  await go('Custom');
  assert.equal(await custom.inputValue(), '95');
  await picker.getByText('19h used · 1h left').waitFor();
  await audit('Custom alerts');
  await snap('second-custom-alert');
  await custom.press('Enter');
  const five = ['80% 16h', '85% 17h', '90% 18h', '95% 19h', '100% 20h'];
  await verifyAlerts(five);
  assert.ok(await createProject.isEnabled());
  // The presets don't reserve slots. All ten alerts can be custom percentages.
  for (const n of [80, 90, 100]) await point(n).click();
  for (const n of [40, 55, 60, 65, 70, 1, 42, 99]) {
    await go('Custom');
    await custom.fill(String(n));
    await go('Add');
  }
  assert.equal((await selections()).length, 10);
  assert.ok(await customButton.isDisabled());
  const title = await picker.getByText('Alert me at', { exact: true }).boundingBox();
  const trigger = await customButton.boundingBox();
  assert.ok(
    trigger.y <= title.y && trigger.y + trigger.height >= title.y + title.height,
    'Custom stays beside the heading when choices wrap',
  );
  assert.ok(await point(50).isDisabled());
  await point(40).click();
  assert.equal(await point(40).count(), 0);
  assert.ok(await customButton.isEnabled());
  // A quick pick can consume the last slot while a draft is still open.
  await go('Custom');
  await point(50).click();
  assert.ok(await addAlert.isDisabled());
  await go('Cancel custom alert');
  assert.ok(await createProject.isEnabled());
  await go('Alert only when over budget');
  await verifyAlerts([]);
  await dialog.getByText(/Only the first overage/).waitFor();
  await go('Use defaults');
  await verifyAlerts(defaults);
  await go('Custom');
  await custom.fill('1');
  await picker.getByText('12 min used · 19h 48m left').waitFor();
  await go('Cancel custom alert');
  await verifyAlerts(defaults);
  await dialog.getByLabel('When over budget').selectOption('cap');
  await dialog.getByLabel('Count toward limit').selectOption('tracked');
  assert.equal(await dialog.locator('option[value="cap"]').count(), 0);
  await dialog.getByLabel('Count toward limit').selectOption('billable');
  await dialog.getByLabel('Budget period').selectOption('custom');
  await dialog.getByLabel('End date (inclusive)').fill('2024-01-01');
  assert.ok(await dialog.getByRole('button', { name: 'Create project' }).isDisabled());
  await dialog.getByLabel('Budget period').selectOption('month');
  await snap('project-billing');
  await go('Create project');
  await close();
  assert.deepEqual((await getState(p)).billing.policies[0], { projectId: 1, effective, terms });
  await go('Settings');
  await go('Billing');
  await p.getByRole('heading', { name: 'Billing', exact: true }).evaluate((el) => {
    if (
      document.activeElement !== el ||
      el.getBoundingClientRect().top < el.closest('main').getBoundingClientRect().top
    )
      throw Error('The settings link should reveal and focus Billing');
  });
  await go('Edit default rounding');
  await dialog.getByLabel('Apply changes from').fill(effective);
  const rounding = dialog.getByRole('combobox', { name: 'Rounding', exact: true });
  await p.emulateMedia({ forcedColors: 'active' });
  try {
    assert.ok(
      await rounding.evaluate((el) => {
        const style = getComputedStyle(el);
        return style.appearance !== 'none' && style.backgroundImage === 'none';
      }),
      'Use the system dropdown arrow in forced colors',
    );
  } finally {
    await p.emulateMedia({ forcedColors: 'none' });
  }
  await rounding.selectOption('up');
  const increment = dialog.getByRole('combobox', { name: 'Increment', exact: true });
  await increment.selectOption('custom');
  await dialog.getByLabel('Custom minutes').fill('0');
  assert.ok(await dialog.getByRole('button', { name: 'Save rounding' }).isDisabled());
  await increment.selectOption('30');
  await dialog.getByLabel('Round each').selectOption('entry');
  assert.match(await dialog.innerText(), /Per day\s+30 min/);
  assert.match(await dialog.innerText(), /Per entry\s+90 min/);
  await snap('rounding');
  await go('Save rounding');
  await close();
  assert.deepEqual((await getState(p)).billing.defaults, [{ effective, rounding: rule }]);
  await go('Timers');
  const calls = [entry(1, base, 1140), ...[1, 2, 3].map((n) => entry(1, base + (1140 + n * 10) * minute, 6))];
  const history = Array.from({ length: 5 }, (_, i) =>
    entry(1, date(offset - 5 + i, 10, 8), [360, 720, 480, 645, 840][i]),
  );
  await dispatch(...history, ...calls);
  await p.locator('.project-budget .meter').waitFor();
  const t = (await report()).totals;
  assert.equal(t.tracked, 1158 * minute);
  assert.equal(t.billable, 1230 * minute);
  assert.deepEqual(t.earnings, { USD: 200000 });
  assert.deepEqual(t.held, { USD: 5000 });
  await go('Reports');
  await p.getByRole('button', { name: 'Month', exact: true, pressed: true }).waitFor();
  await go('Month');
  if (offset) await p.getByTitle('Previous month').click();
  const months = p.locator('.trend button');
  const selectedMonth = p.locator('.trend button[aria-pressed=true]');
  await selectedMonth.waitFor();
  assert.equal(await months.count(), 6);
  assert.equal(await p.getByRole('button', { name: 'Budget pace' }).count(), 0);
  assert.equal(await p.locator('.billing-project[open]').count(), 0);
  assert.equal(await p.getByRole('button', { name: 'Hide chart' }).getAttribute('aria-expanded'), 'true');
  assert.match(await selectedMonth.getAttribute('title'), /2,?000\.00 USD/);
  // Inspecting another month must not pair its hours with the selected month's budgets.
  const directory = p.locator('.chart-directory');
  const selectedRows = await directory.innerText();
  const chartCaption = p.locator('.lines-total');
  const captionDate = chartCaption.locator('small');
  const selectedDate = await captionDate.innerText();
  const currentCaption = await chartCaption.innerText();
  await months.first().hover();
  await captionDate.filter({ hasNotText: selectedDate }).waitFor();
  assert.notEqual(await chartCaption.innerText(), currentCaption);
  assert.equal(await directory.innerText(), selectedRows, 'Hover keeps the report on its selected month');
  await p.mouse.move(2, 2);
  await captionDate.filter({ hasText: selectedDate }).waitFor();
  assert.equal(await chartCaption.innerText(), currentCaption);
  assert.match(await directory.locator('.meter').innerText(), /20h 30m of 20h billable/);
  await snap('monthly-trend');
  const assertPicked = (name) => p.getByRole('button', { name, exact: true, pressed: true }).waitFor();
  const titles = () => months.evaluateAll((nodes) => nodes.map((n) => n.title));
  await assertPicked('Lines');
  const pricedTitles = await titles();
  await go('Bars');
  assert.deepEqual(await titles(), pricedTitles);
  assert.equal(await p.locator('.stacked-bar').count(), 6);
  await go('Compare hours');
  await assertPicked('Bars');
  const compared = await titles();
  await go('Lines');
  assert.equal(await p.locator('.compare-trace').count(), 2);
  assert.deepEqual(await titles(), compared);
  await go('Bars');
  assert.equal(await p.locator('.trend-bars').count(), 6);
  assert.match(await selectedMonth.getAttribute('title'), /19h 18m tracked, 20h 30m billable/);
  const labels = await p.locator('.trend-label').allTextContents();
  await months.first().press('Enter');
  await p.locator('.trend button[aria-pressed=true]').filter({ hasText: labels[0] }).waitFor();
  assert.equal(
    await p.getByLabel('Choose month', { exact: true }).inputValue(),
    local(date(offset - 5)).slice(0, 7),
  );
  assert.deepEqual(await p.locator('.trend-label').allTextContents(), labels);
  assert.ok(await selectedMonth.evaluate((el) => el === document.activeElement));
  assert.match(await p.locator('.billing-totals').innerText(), /6h 00m/);
  await months.last().click();
  await p.locator('.trend button[aria-pressed=true]').filter({ hasText: labels[5] }).waitFor();
  await go('Earnings');
  await assertPicked('Bars');
  assert.deepEqual(await titles(), pricedTitles);
  await p.locator('#overages-1').press('Enter');
  await p.locator('.review[open] > summary').waitFor();
  await p.locator('.review > summary').click();
  await go('Review overages');
  await p.locator('.review-line').waitFor();
  assert.match(await p.locator('.billing-totals').innerText(), /19h 18m/);
  assert.match(await p.locator('.billing-totals').innerText(), /20h 30m/);
  assert.match(await p.locator('.billing-totals').innerText(), /2,?000\.00/);
  assert.match(await p.locator('.review-note').innerText(), /50\.00/);
  assert.match(await p.locator('.meter strong').innerText(), /30 min over/);
  assert.match(await p.locator('.project-breakdown').innerText(), /102\.5%/);
  await snap('monthly-review');
  await audit('Monthly report and pending charge');
  await go('Bill excess');
  await p.getByText('Overages · 1', { exact: true }).waitFor();
  assert.ok(await p.locator('.review > summary').evaluate((s) => s === document.activeElement));
  assert.deepEqual((await report()).totals.earnings, { USD: 205000 });
  await p.locator('.review > summary').click();
  await go('Reopen review');
  await go('Exclude');
  await p.getByText('Overages · 1', { exact: true }).waitFor();
  assert.equal((await report()).totals.excluded, 30 * minute);
  await p.locator('.review > summary').click();
  await go('Reopen review');
  await p.locator('.review-line').waitFor();
  const readCsv = async (hidden) => {
    const file = join(home, hidden ? 'hours.csv' : 'billing.csv');
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    }, file);
    await go(hidden ? 'Export hours CSV' : 'Export billing CSV');
    await p.getByText(hidden ? 'Hours CSV saved' : 'Billing CSV saved', { exact: true }).waitFor();
    const contents = await readFile(file, 'utf8');
    assert.doesNotMatch(contents, /Private planning/);
    if (hidden) assert.doesNotMatch(contents, /rate|currency|amount|USD/i);
    return parse(contents, { bom: true, columns: true });
  };
  const exportCsv = async (hidden) => {
    const lines = await readCsv(hidden);
    assert.equal(lines.length, 4);
    assert.equal(
      lines.reduce((a, r) => a + Number(r['Billable hours']), 0),
      20.5,
    );
    if (!hidden) {
      assert.equal(
        lines.reduce((a, r) => a + Number(r['Estimated amount']), 0),
        2000,
      );
      assert.equal(
        lines.reduce((a, r) => a + Number(r['Pending amount']), 0),
        50,
      );
    }
  };
  await exportCsv(false);
  await go('Settings');
  const privacy = p.getByRole('switch', { name: 'Hide financial amounts' });
  await privacy.click();
  await p.getByRole('switch', { name: 'Hide financial amounts', checked: true }).waitFor();
  await go('Reports');
  if (offset) await p.getByTitle('Previous month').click();
  await go('Review overages');
  await p.locator('.review-line').waitFor();
  assert.equal(await p.locator('.earnings-trend').count(), 0);
  assert.doesNotMatch(await p.locator('main').innerHTML(), /\$|USD|2,000|50\.00/);
  await assertPicked('Bars'); // remembered after leaving Reports
  await assertPicked('Tracked');
  assert.equal(await p.locator('.stacked-bar').count(), 6);
  await go('Compare hours');
  assert.equal(await p.locator('.trend-bars').count(), 6);
  await go('Lines');
  await go('Project mix');
  await go('Billable');
  assert.match(await p.locator('.share-center').innerText(), /20h 30m/);
  assert.equal(await p.getByRole('button', { name: 'Earnings', exact: true }).count(), 0);
  assert.doesNotMatch(await p.locator('main').innerHTML(), /\$|USD|2,000|50\.00/);
  await p.setViewportSize({ width: 404, height: 610 });
  await exportCsv(true);
  await snap('hours-export-compact');
  await p.setViewportSize({ width: 1040, height: 840 });
  await go('Time entries');
  await p.getByLabel('Choose day').fill(weekDay);
  await p.locator('.entry-charge .held').first().waitFor();
  await timeOnly();
  await go('Timeline');
  await p.locator('.timeline-billing').waitFor();
  await timeOnly();
  await go('List');
  await go('Projects');
  assert.doesNotMatch(await p.locator('main').innerHTML(), /\$|USD/);
  await p.getByTitle('Edit Design studio', { exact: true }).first().click();
  await go('Billing');
  assert.equal(await dialog.getByLabel('Hourly rate', { exact: true }).count(), 0);
  assert.doesNotMatch(await dialog.innerHTML(), /\$|USD/);
  await go('Cancel');
  await go('Settings');
  await privacy.click();
  await p.getByRole('switch', { name: 'Hide financial amounts', checked: false }).waitFor();
  await go('Time entries');
  await p.getByLabel('Choose day').fill(weekDay);
  const edit = p.getByTitle('Edit Design studio time entry', { exact: true }).first();
  await p.locator('.entry-charge .held').filter({ hasText: 'Pending' }).waitFor();
  assert.match(await p.locator('.ledger-total').innerText(), /19h 18m tracked\s+20h 30m billable/);
  await timeOnly();
  await go('Timeline');
  await p.locator('.timeline-billing').filter({ hasText: '20h 30m' }).waitFor();
  await timeOnly();
  await go('List');
  await edit.click();
  await dialog.locator('.billable-duration').filter({ hasText: '0h 30m' }).waitFor();
  await timeOnly(dialog);
  await go('Override');
  await dialog.getByLabel('Billable minutes').fill('0');
  await timeOnly(dialog);
  await snap('override');
  await go('Save');
  await close();
  const manual = p.locator('.entry-charge').filter({ hasText: 'Manual' }).first();
  await manual.waitFor();
  assert.match(await manual.innerText(), /0h 00m\s*Manual/);
  assert.equal((await report()).totals.billable, 20 * 60 * minute);
  await edit.click();
  await go('Reset to automatic');
  await go('Save');
  await close();
  assert.equal((await report()).totals.billable, 1230 * minute);
  const editStudio = async () => {
    await go('Projects');
    await p.getByTitle('Edit Design studio', { exact: true }).first().click();
    await go('Billing');
  };
  const saveTerms = async () => {
    await go('Save');
    await close();
  };
  const savedDates = dialog.getByRole('button', { name: 'View history', exact: true });
  const version = (day) =>
    dialog.locator('.date-history button').filter({ has: p.locator('time[datetime="' + day + '"]') });
  const chooseSaved = async (day) => {
    await savedDates.click();
    await version(day).click();
    assert.equal(await dialog.getByLabel('Apply changes from').inputValue(), day);
    assert.equal(await savedDates.getAttribute('aria-expanded'), 'false');
    assert.ok(await savedDates.evaluate((el) => document.activeElement === el));
  };
  const hourlyRate = dialog.getByLabel('Hourly rate', { exact: true });
  const scheduled = local(date(1));
  await editStudio();
  await dialog.getByLabel('Apply changes from').fill(scheduled);
  await hourlyRate.fill('125.12345');
  assert.ok(await dialog.getByRole('button', { name: 'Save', exact: true }).isDisabled());
  await savedDates.click();
  assert.ok(await version(effective).isDisabled());
  await go('Hide history');
  assert.equal(await hourlyRate.inputValue(), '125.12345');
  await hourlyRate.fill('125.50');
  await dialog.getByLabel('Currency').selectOption('EUR');
  await saveTerms();
  await editStudio();
  const dateContext = dialog.locator('.billing-date [aria-live]');
  assert.match(await dateContext.innerText(), /Current since .+ · Next change .+/);
  await chooseSaved(scheduled);
  assert.match(await dateContext.innerText(), /^Scheduled for /);
  assert.equal(await hourlyRate.inputValue(), '125.5');
  assert.equal(await dialog.getByLabel('Currency').inputValue(), 'EUR');
  await chooseSaved(effective);
  assert.match(await dateContext.innerText(), /Current since .+ · Next change .+/);
  assert.equal(await hourlyRate.inputValue(), '100');
  assert.equal(await dialog.getByLabel('Currency').inputValue(), 'USD');
  // At high zoom the arrow needs its own space, even for the longest budget choice.
  const checkSelection = async (field) => {
    await field.evaluate((el) => {
      const style = getComputedStyle(el);
      const start = parseFloat(style.paddingInlineStart);
      const end = parseFloat(style.paddingInlineEnd);
      const inset = parseFloat(style.getPropertyValue('--select-inset'));
      if (style.backgroundImage === 'none' || !(inset >= start && end >= inset + 12))
        throw Error('The dropdown arrow needs an inset and space beside the selection');
      const available = el.clientWidth - start - end;
      const context = document.createElement('canvas').getContext('2d');
      context.font = style.font;
      const label = el.selectedOptions[0].text;
      if (context.measureText(label).width > available) throw Error('Clipped dropdown selection: ' + label);
    });
  };
  await p.setViewportSize({ width: 404, height: 610 });
  await checkSelection(rounding);
  await go('Budget');
  const overage = dialog.getByLabel('When over budget');
  await overage.selectOption('cap');
  await checkSelection(overage);
  await p.setViewportSize({ width: 536, height: 680 });
  const period = dialog.getByLabel('Budget period');
  await period.selectOption('lifetime');
  await checkSelection(period);
  await period.selectOption('month');
  await p.setViewportSize({ width: 1040, height: 840 });
  await saveTerms();
  const capped = (await report()).totals;
  assert.equal(capped.tracked, 1158 * minute);
  assert.equal(capped.billable, 1200 * minute);
  assert.equal(capped.capped, 30 * minute);
  assert.deepEqual(capped.earnings, { USD: 200000 });
  await editStudio();
  await chooseSaved(effective);
  await go('Budget');
  await dialog.getByLabel('Count toward limit').selectOption('tracked');
  await dialog.getByLabel('Budget hours').fill('19');
  await dialog.getByLabel('Extra minutes').fill('15');
  await saveTerms();
  await go('Reports');
  if (offset) await p.getByTitle('Previous month').click();
  await p
    .locator('.review-note')
    .filter({ hasText: /awaiting review · Tracked time · Charges unchanged/ })
    .waitFor();
  const tracked = (await report()).totals;
  assert.equal(tracked.flagged, 3 * minute);
  assert.deepEqual(tracked.earnings, { USD: 205000 });
  await go('Review overages');
  await go('Mark reviewed');
  await p.getByText('Overages · 1', { exact: true }).waitFor();
  assert.equal((await report()).totals.flagged, 0);
  assert.deepEqual((await report()).totals.earnings, tracked.earnings);
  await p.locator('.review > summary').click();
  await p.locator('.day-totals summary').click();
  await p.locator('.day-totals button').click();
  await p.getByRole('button', { name: 'Day', exact: true, pressed: true }).waitFor();
  await p.locator('.billing-totals').waitFor();
  await p.locator('#overages-1').click();
  await p.locator('.report-entries').waitFor();
  assert.equal(await p.locator('.report-entries li').count(), 4);
  assert.equal(await p.locator('.report-entries .review-line').count(), 1);
  assert.equal(await p.locator('.pace-detail,.day-totals,.report-charts').count(), 0);
  assert.ok(await p.locator('#overages-1 progress').isVisible());
  await snap('day-report-entries');
  await audit('Daily report entries and tracked review');
  await editStudio();
  await chooseSaved(effective);
  await go('Budget');
  await dialog.getByLabel('Count toward limit').selectOption('billable');
  await dialog.getByLabel('Budget hours').fill('20');
  await dialog.getByLabel('Extra minutes').fill('0');
  await saveTerms();
  assert.equal((await report()).totals.pending, 30 * minute);
  await go('Reports');
  await go('Month');
  await go('Time entries');
  console.log(
    'Scheduled rate, billable cap, tracked acknowledgment, review focus and daily drill-down passed.',
  );
  console.log(
    'Desktop rounding, effective history, monthly report, overage decisions, billing CSV, privacy and manual zero passed.',
  );
  const recent = Date.now() - 15 * minute;
  await dispatch(
    project('Studio support', 2, {
      rate: 125,
      rounding: { ...rule, scope: 'day' },
      budget: { ...budget, minutes: 45, period: 'lifetime' },
    }),
    project('Research', 3, {
      rate: 140,
      budget: null,
      rounding: { ...rule, mode: 'nearest', increment: 10 },
    }),
    project('Internal', 5),
    entry(2, recent, 15),
    entry(3, base + 2 * 60 * minute, 247),
    entry(4, base, 126),
  );
  const chooseDay = p.getByLabel('Choose day');
  const selected = local(recent);
  await chooseDay.fill(selected);
  const previous = entry(2, recent - 30 * minute, 25);
  await dispatch(previous);
  await p.getByTitle('Edit Studio support time entry', { exact: true }).first().click();
  const editMinutes = dialog.getByLabel('Minutes', { exact: true });
  await editMinutes.fill('30');
  await dialog.getByText(/Only 20 minutes fit before/).waitFor();
  assert.equal(await editMinutes.inputValue(), '30');
  const saveCorrection = dialog.getByRole('button', { name: 'Save', exact: true });
  assert.ok(await saveCorrection.isDisabled(), 'Cannot save a range that does not fit');
  await snap('duration-limited');
  await go('Use 20 min (maximum)');
  assert.equal(await editMinutes.inputValue(), '20');
  assert.ok(await saveCorrection.isEnabled());
  await discardChanges(p);
  await close();
  const before = (await getState(p)).entries;
  assert.equal(before.find((e) => e.projectId === 2 && e.start === recent).end, recent + 15 * minute);
  await dispatch({
    kind: 'delete',
    id: before.find((e) => e.projectId === 2 && e.start === previous.start).id,
  });
  await p.getByTitle('Edit Studio support time entry', { exact: true }).click();
  await editMinutes.fill('30');
  await dialog.getByText(/Moved the start earlier/).waitFor();
  await snap('duration-correction');
  await go('Save');
  await close();
  const corrected = (await getState(p)).entries.find((e) => e.projectId === 2);
  assert.equal(corrected.start, recent - 15 * minute);
  assert.equal(corrected.end, recent + 15 * minute);
  await go('Timers');
  await go('Start Studio support');
  const alert = p.locator('.budget-warning');
  await alert.waitFor();
  assert.match(await alert.innerText(), /over budget/);
  await snap('running-alert');
  await audit('Live budget');
  await go('Keep running');
  await alert.waitFor({ state: 'detached' });
  assert.equal((await getState(p)).entries.find((e) => e.projectId === 2).end, null);
  const { tray } = await desktopWindows(app);
  if (backgroundTests()) {
    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => [w.isFocusable(), w.getOpacity()]),
    );
    assert.deepEqual(windows, [
      [false, 0],
      [false, 0],
    ]);
    console.log('Background mode verified for the main window and mini timer.');
  }
  await tray.getByRole('img', { name: 'Studio support budget warning' }).waitFor();
  await go('Stop Studio support');
  await p.getByRole('button', { name: 'Start Studio support', exact: true }).waitFor();
  await go('Start Studio support');
  await alert.waitFor();
  assert.equal(await alert.getByRole('button', { name: /Stop/ }).count(), 0);
  await go('Stop Studio support');
  await alert.waitFor({ state: 'detached' });
  await p.getByRole('button', { name: 'Start Studio support', exact: true }).waitFor();
  assert.ok((await getState(p)).entries.every((e) => e.end !== null));
  await go('Projects');
  await p.getByText(/125\.00 USD/).waitFor();
  await snap('projects');
  await p.setViewportSize({ width: 600, height: 710 });
  await snap('projects-compact');
  await p.setViewportSize({ width: 1040, height: 840 });
  for (const section of ['Billing', 'Budget']) {
    const shortcut = p.getByTitle('Edit ' + section.toLowerCase() + ' for Studio support');
    await shortcut.press('Enter');
    const selected = dialog.getByRole('button', { name: section, exact: true, pressed: true });
    assert.ok(await selected.evaluate((el) => document.activeElement === el));
    assert.equal(await dialog.getByRole('heading').first().innerText(), 'Studio support');
    assert.equal(await nameInput.isVisible(), false);
    if (section === 'Billing') assert.equal(await hourlyRate.inputValue(), '125');
    else assert.equal(await dialog.getByLabel('Extra minutes').inputValue(), '45');
    await go('Cancel');
    await close();
    assert.ok(await shortcut.evaluate((el) => document.activeElement === el));
  }
  await go('Reports');
  // An alert is only sent once, so it stays through page changes until dismissed.
  const notice = p.locator('.budget-notice');
  assert.match(await notice.innerText(), /Budget alerts for 2 projects/);
  await audit('Budget alert');
  await go('Dismiss budget alert');
  await notice.waitFor({ state: 'detached' });
  if (offset) await p.getByTitle('Previous month').click();
  await go('Review overages');
  await p.locator('.review-line:visible').first().waitFor();
  await snap('monthly');
  await p.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await p.setViewportSize({ width: 640, height: 770 });
  await snap('monthly-dark');
  await audit('Dark and narrow monthly report');
  const inspectBudget = async (name) => {
    const row = p
      .locator('details[name="report-projects"]')
      .filter({ has: p.locator('summary').filter({ hasText: name }) });
    if (!(await row.evaluate((el) => el.open))) await row.locator('summary').first().press('Enter');
    await row.locator('.pace-plot').waitFor();
    assert.equal(await p.locator('details[name="report-projects"][open]').count(), 1);
    assert.equal(await p.locator('.pace-detail:visible').count(), 1);
  };
  await inspectBudget('Studio support');
  assert.match(await p.locator('.pace-heading').innerText(), /Lifetime budget/);
  await snap('budget-compact');
  await audit('Narrow budget chart');

  // Resizing keeps the expanded project and its budget period.
  await p.setViewportSize({ width: 1056, height: 754 });
  const selectedBudget = p.locator('details[name="report-projects"][open] > summary');
  assert.match(await selectedBudget.innerText(), /Studio support/);
  const smallWindow = { width: 680, height: 520 };
  await p.setViewportSize(smallWindow);
  assert.match(await selectedBudget.innerText(), /Studio support/);
  await selectedBudget.press('Enter');
  await p.locator('.pace-plot').waitFor({ state: 'detached' });
  await inspectBudget('Studio support');
  assert.match(await p.locator('.pace-heading').innerText(), /Lifetime budget/);
  await snap('budget-small-window');
  const plot = await p.locator('.pace-plot').boundingBox();
  assert.ok(
    plot.y >= 0 && plot.y + plot.height <= smallWindow.height,
    'Expanding a row brings its budget into view',
  );
  await selectedBudget.press('Enter');
  await p.locator('main').evaluate((el) => (el.scrollTop = 0));
  await go('6-month trend');
  await p.getByRole('region', { name: 'Earnings trend' }).waitFor();
  assert.ok(
    await p
      .getByRole('button', { name: '6-month trend', pressed: true })
      .evaluate((el) => el === document.activeElement),
  );
  await snap('trend-small-window');
  const trendBox = () => p.locator('.trend').boundingBox();
  const directoryBox = () => p.locator('.chart-directory').boundingBox();
  const trend = await trendBox();
  assert.ok(trend.y + trend.height <= smallWindow.height, 'Show all six months without scrolling');
  assert.ok((await directoryBox()).y >= trend.y + trend.height, 'Stack the list at minimum window width');
  await p.setViewportSize({ width: 404, height: 610 });
  await snap('trend-zoomed');
  const stacked = await trendBox();
  assert.ok((await directoryBox()).y >= stacked.y + stacked.height, 'Stack the project list when zoomed in');
  assert.equal(await p.locator('.bar-scale').count(), 0);
  await p.setViewportSize({ width: 640, height: 770 });
  await snap('trend-dark');
  await p.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await p.setViewportSize({ width: 1040, height: 840 });
  await p.locator('main').evaluate((el) => (el.scrollTop = 0));
  await snap('trend');
  const desktopTrend = await trendBox();
  assert.ok((await directoryBox()).x >= desktopTrend.x + desktopTrend.width, 'Keep desktop side by side');

  // Keep the controls under the pointer when switching periods or leaving a date field.
  const reportControls = async (billed) => {
    await p.locator('.billing-totals').waitFor();
    // Dates from before anything was billable have no amounts to hide.
    assert.equal(await p.locator('.privacy-control').count(), billed ? 1 : 0);
    return p.locator('.report-toolbar').evaluate((bar, billed) => {
      const bounds = bar.getBoundingClientRect();
      const controls = ['h1', '.picker > .iconbutton', '.seg', '.outline'];
      return [...controls, ...(billed ? ['.privacy-control'] : [])].map((selector) => {
        const rect = bar.querySelector(selector).getBoundingClientRect();
        if (rect.right > bounds.right + 1 || rect.left < bounds.left - 1)
          throw Error(selector + ' outside report header');
        return [rect.x, rect.y - bounds.y, bounds.height].map(Math.round);
      });
    }, billed);
  };
  for (const billed of [true, false]) {
    // Include a week long enough to display two years and the return-to-current shortcut.
    if (!billed) await chooseDay.fill('2024-12-30');
    for (const width of [1056, 900, 901, 680, 404, 1024]) {
      await p.setViewportSize({ width, height: 720 });
      await go('Month');
      const monthControls = await reportControls(billed);
      await p.getByLabel('Choose month', { exact: true }).focus();
      assert.deepEqual(await reportControls(billed), monthControls, 'Month field focus at ' + width);
      for (const name of billed ? ['Week', 'Custom', 'Day'] : ['Week', 'Day']) {
        await go(name);
        await p.getByRole('button', { name, exact: true, pressed: true }).waitFor();
        assert.deepEqual(await reportControls(billed), monthControls, name + ' controls at ' + width);
      }
    }
  }
  await go('Today');
  await p.setViewportSize({ width: 1040, height: 840 });
  await go('Time entries');
  await chooseDay.fill(weekDay);
  await go('Add time');
  await dialog.locator('select[name=project]').selectOption('1');
  await dialog.getByLabel('Minutes', { exact: true }).fill('6');
  await dialog.locator('.billable-duration').filter({ hasText: '0h 30m' }).waitFor();
  await timeOnly(dialog);
  await dialog.locator('select[name=project]').selectOption('2');
  await dialog.getByText(/See Reports for the daily total/).waitFor();
  await timeOnly(dialog);
  await go('Override');
  const manualMinutes = dialog.getByLabel('Billable minutes');
  assert.equal(await manualMinutes.inputValue(), '6');
  await manualMinutes.fill('0');
  await timeOnly(dialog);
  await dialog.getByRole('button', { name: 'Add time', exact: true }).click();
  await close();
  await manual.waitFor();
  const savedEntries = await p.evaluate(async (day) => {
    const { entries, revision } = await window.clockstitch.get();
    return [...entries, ...(await window.clockstitch.history(day, revision))];
  }, base);
  assert.ok(
    savedEntries.some((e) => e.projectId === 2 && e.end - e.start === 6 * minute && e.billableMinutes === 0),
  );
  // Multiple daily projects must not add a second stack of project totals.
  // The manual 15 minutes show on their own row, outside the two-entry group.
  const daily = { rounding: { ...rule, scope: 'day' }, budget: null };
  const beforeDaily = (await report()).totals.billable;
  await dispatch(
    project('Client calls', 1, daily),
    project('Product support', 2, daily),
    project('Maintenance', 3, { ...daily, budget: { ...budget, overage: 'cap', minutes: 20 } }),
    project('Field notes', 4, { ...daily, rounding: { ...daily.rounding, mode: 'nearest' } }),
    project('Research lab', 5, daily),
    entry(5, base + 1270 * minute, 5),
    entry(5, base + 1320 * minute, 6),
    { ...entry(5, base + 1280 * minute, 8), billableMinutes: 15 },
    entry(6, base + 1080 * minute, 220),
    entry(7, base + 1230 * minute, 24),
    entry(8, base + 1210 * minute, 8),
    entry(9, base + 1150 * minute, 47),
  );
  const callsByDay = p.getByRole('button', { name: /Daily rounding for Client calls/ });
  const supportByDay = p.getByRole('button', { name: /Daily rounding for Product support/ });
  const details = p.locator('.daily-details');
  await supportByDay.waitFor();
  assert.equal(await p.locator('.ledger-total').count(), 1);
  assert.equal(await p.locator('.daily-charge').count(), 0);
  assert.equal(await details.count(), 0);
  assert.equal(await callsByDay.count(), 2);
  assert.match(await callsByDay.first().innerText(), /30 min day total\s*2 entries/);
  assert.match(await callsByDay.last().innerText(), /Included in daily total/);
  assert.doesNotMatch(await callsByDay.last().innerText(), /30 min day total|0h 30m|0h 45m/);
  assert.match(await supportByDay.innerText(), /4h 00m\s*By day/);
  assert.match(
    await p.getByRole('button', { name: /Daily rounding for Maintenance/ }).innerText(),
    /0h 20m[\s\S]*Capped/,
  );
  assert.match(await p.getByRole('button', { name: /Daily rounding for Field notes/ }).innerText(), /0h 00m/);
  assert.equal((await report()).totals.billable - beforeDaily, (30 + 15 + 240 + 20 + 0 + 60) * minute);
  await p.locator('main').evaluate((el) => (el.scrollTop = 0));
  await snap('entries-daily');
  await callsByDay.first().press('Enter');
  assert.equal(await callsByDay.first().getAttribute('aria-expanded'), 'true');
  assert.match(await details.innerText(), /2 entries combined/);
  assert.match(await details.innerText(), /0h 11m tracked → 0h 30m billable/);
  assert.equal(
    await p
      .locator('.entry-charge')
      .filter({ hasText: /0h 15m.*Manual/ })
      .count(),
    1,
  );
  await timeOnly();
  await snap('entries-combined');
  await callsByDay.last().click();
  assert.equal(await details.count(), 1);
  assert.match(await details.innerText(), /0h 11m tracked → 0h 30m billable/);
  assert.equal(await callsByDay.first().getAttribute('aria-expanded'), 'false');
  assert.equal(await callsByDay.last().getAttribute('aria-expanded'), 'true');
  await supportByDay.click();
  assert.equal(await details.count(), 1);
  assert.equal(await callsByDay.last().getAttribute('aria-expanded'), 'false');
  assert.match(await details.innerText(), /3h 40m tracked → 4h 00m billable/);
  await audit('Daily rounding details');
  await supportByDay.press('Space');
  assert.equal(await details.count(), 0);
  await p.setViewportSize({ width: 404, height: 610 });
  await supportByDay.click();
  assert.ok(
    await details.evaluate((el) => {
      const bounds = el.getBoundingClientRect(),
        main = el.closest('main').getBoundingClientRect();
      return bounds.top >= main.top && bounds.bottom <= main.bottom;
    }),
  );
  await snap('entries-compact-daily');
  await supportByDay.click();
  await p.locator('main').evaluate((el) => (el.scrollTop = 0));
  await snap('entries-compact');
  assert.ok(
    await p.locator('.entry.ledger-row .entry-charge').evaluateAll((nodes) => {
      const start = document
        .querySelector('.groupname.ledger-row > span:last-child')
        .getBoundingClientRect().left;
      return nodes.length > 1 && nodes.every((el) => Math.abs(el.getBoundingClientRect().left - start) < 1);
    }),
    'Daily rounding and manual amounts line up below Billable',
  );
  await timeOnly();
  const listItem = p.locator('.ledger-row.entry').first();
  assert.ok(
    await listItem.evaluate(
      (el) =>
        el.querySelector('.name').getBoundingClientRect().top <
        el.querySelector('.range').getBoundingClientRect().top,
    ),
  );
  await go('Projects');
  const openBudget = () => p.getByTitle('Edit budget for Design studio').click();
  await openBudget();
  await go('Custom');
  await go('Reset edits');
  assert.equal(await custom.count(), 0);
  assert.ok(await savedDates.isEnabled());
  await chooseSaved(effective);
  await go('Custom');
  await custom.fill('95');
  await go('Add');
  await dateContext.filter({ hasText: 'Saving replaces this date’s settings.' }).waitFor();
  await go('Custom');
  await custom.fill('85');
  await snap('compact-custom-alert');
  await go('Add');
  await verifyAlerts(five);
  await saveTerms();
  const policy = (await getState(p)).billing.policies.find(
    (row) => row.projectId === 1 && row.effective === effective,
  );
  assert.deepEqual(policy.terms.budget.thresholds, [80, 85, 90, 95, 100]);
  await openBudget();
  await chooseSaved(effective);
  await verifyAlerts(five);
  await chooseSaved(scheduled);
  await verifyAlerts(defaults);
  await go('Cancel');
  await close();
  console.log('Budget quick picks, custom alerts, limit and saved dates passed.');
  // A longer project list shares one set of figures across all graph views.
  const swiss = 'Consulting and project development — regional account (West)';
  await dispatch(
    project(swiss, 5, { currency: 'CHF', rate: 31578.66, rounding: rule, budget: null }),
    project('Euro account', 1, {
      currency: 'EUR',
      rate: 85,
      rounding: rule,
      budget: { ...budget, thresholds: [], period: 'week' },
    }),
    project('Retainer', 2, { budget: { ...budget, overage: 'cap', minutes: 60 } }),
    project('Unpriced work', 3, { rate: null, budget: null }),
    project('Unused budget', 4, { budget: { ...budget, basis: 'tracked', period: 'quarter' } }),
    project('Prior contract', 2, { rate: 160, budget: null }),
  );
  const projectsByName = new Map((await getState(p)).projects.map((q) => [q.name, q.id]));
  await dispatch(
    entry(projectsByName.get(swiss), date(offset - 5, 2), 720),
    entry(projectsByName.get(swiss), date(offset - 4, 2), 720),
    entry(projectsByName.get(swiss), date(offset - 1, 2), 60),
    entry(projectsByName.get(swiss), base, 60),
    entry(projectsByName.get('Euro account'), base, 60),
    entry(projectsByName.get('Retainer'), base, 91),
    entry(projectsByName.get('Unpriced work'), base, 15),
    entry(projectsByName.get('Prior contract'), date(offset - 1, 10), 60),
    // It has a quarter budget but only contributed outside this quarter.
    entry(projectsByName.get('Unused budget'), date(offset - 4, 9), 15),
  );
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Reports');
  await go('Month');
  if (offset) await p.getByTitle('Previous month').click();
  const chartCode = p.getByRole('combobox', { name: 'Chart currency' });
  await chartCode.selectOption('CHF');
  await p.setViewportSize(smallWindow);
  const styleSelect = p.getByRole('combobox', { name: 'Graph style' });
  assert.equal(await p.getByRole('group', { name: 'Graph style' }).count(), 0);
  assert.equal(await styleSelect.inputValue(), 'lines');
  await styleSelect.selectOption('bars');
  await p.locator('.stacked-bar').first().waitFor();
  await styleSelect.selectOption('lines');
  // Alerts from the projects added above take space until they are dismissed.
  if (await notice.count()) await go('Dismiss budget alert');
  await notice.waitFor({ state: 'detached' });
  await snap('multi-currency-compact');
  const multiCurrencyTrend = await trendBox();
  assert.ok(multiCurrencyTrend.y + multiCurrencyTrend.height <= smallWindow.height);
  assert.equal(await chartCode.inputValue(), 'CHF');
  assert.equal((await report()).totals.earnings.CHF, 3157866);
  assert.equal((await p.locator('.stat.earnings').innerText()).match(/CHF/g)?.length, 1);
  assert.match(await selectedMonth.getAttribute('title'), /31,578\.66/);
  assert.equal(await p.locator('.trend-gap').count(), 2);
  assert.equal(await p.locator('.trend-point').count(), 4);
  const priceLabels = p.locator('.trend-point span');
  assert.match(await months.first().getAttribute('title'), /378,943\.92/);
  assert.match(await priceLabels.first().innerText(), /379K/);
  const leftLabel = await priceLabels.first().boundingBox();
  const rightLabel = await priceLabels.nth(1).boundingBox();
  assert.ok(leftLabel.x + leftLabel.width + 2 <= rightLabel.x, 'Separate compact six-figure price labels');
  assert.match(
    await p.locator('.trend-plot > svg > path').getAttribute('d'),
    /^M50 [^L]+L150 [^M]+M450 [^L]+L550 /,
  );
  const swissRows = (await readCsv(false)).filter((r) => r.Currency === 'CHF');
  assert.deepEqual(
    swissRows.map((r) => r['Estimated amount']),
    ['31578.66'],
  );
  // Pick the week containing the fixture rather than assuming it's this week.
  await go('Day');
  await chooseDay.fill(weekDay);
  await go('Week');
  const weekChart = p.getByRole('region', { name: 'Compare days' });
  const bars = weekChart.locator('.trend-plot button');
  await weekChart.waitFor();
  assert.equal(await bars.count(), 7);
  const bar = bars.nth((new Date(base).getDay() + 6) % 7);
  assert.equal(await styleSelect.inputValue(), 'bars');
  await assertPicked('Earnings');
  await go('Tracked');
  assert.match(await bar.getAttribute('title'), /tracked/);
  const weeklyTracked = await titles();
  await styleSelect.selectOption('lines');
  assert.equal(await p.locator('.project-trace').count(), 5);
  assert.deepEqual(await titles(), weeklyTracked);
  await go('Compare hours');
  assert.equal(await styleSelect.inputValue(), 'lines');
  assert.equal(await p.locator('.compare-trace').count(), 2);
  assert.equal(await p.locator('.project-trace').count(), 0);
  assert.equal(await weekChart.locator('.series-toggle').count(), 0);
  assert.equal(await weekChart.locator('#overages-1 .trend-amount > strong').count(), 2);
  await audit('Weekly hours comparison');
  const checkPreview = async (control) => {
    const top = () =>
      p
        .locator('.trend-plot')
        .evaluate((el) => el.getBoundingClientRect().top + el.closest('main').scrollTop);
    const start = await top();
    const rowsBefore = await directory.innerText();
    const before = await chartCaption.innerText();
    const date = await captionDate.innerText();
    await control.focus();
    await captionDate.filter({ hasNotText: date }).waitFor();
    assert.notEqual(await chartCaption.innerText(), before);
    assert.equal(
      await directory.innerText(),
      rowsBefore,
      'Previewing a date keeps all rows on the report period',
    );
    assert.equal(await top(), start, 'Previewing a date keeps the graph in place');
    await control.blur();
    await captionDate.filter({ hasText: date }).waitFor();
    assert.equal(await chartCaption.innerText(), before);
  };
  await checkPreview(bar);
  const weeklyComparison = await titles();
  await styleSelect.selectOption('bars');
  assert.deepEqual(await titles(), weeklyComparison);
  assert.equal(await p.locator('.trend-bars').count(), 7);
  await go('Billable');
  assert.match(await bar.getAttribute('title'), /billable/);
  const weeklyBillable = await titles();
  await styleSelect.selectOption('lines');
  assert.deepEqual(await titles(), weeklyBillable);
  await styleSelect.selectOption('bars');
  const weekProjects = weekChart.locator('.chart-directory');
  const onChart = (name) => p.getByRole('button', { name: name + ' on chart', exact: true });
  const retainerBar = weekProjects.locator('.trend-row').filter({ hasText: 'Retainer' });
  assert.match(await retainerBar.locator('.trend-amount').innerText(), /1h 00m/);
  assert.equal(await retainerBar.locator('.series-toggle').count(), 1);
  assert.equal(await onChart('Internal').count(), 0);
  assert.equal(await p.getByText('Retainer', { exact: true }).count(), 1);
  assert.equal(
    await p.locator('.billing-project').count(),
    await weekProjects.locator('.billing-project').count(),
  );
  const weekTotal = await weekChart.locator('.lines-total strong').innerText();
  await bar.focus();
  assert.match(await retainerBar.locator('.trend-amount').innerText(), /1h 00m/);
  assert.equal(await weekChart.locator('.trend-columns > span').first().innerText(), 'Week total');
  const weeklyLine = onChart('Design studio');
  assert.equal(await weeklyLine.getAttribute('aria-pressed'), 'true');
  await weeklyLine.press('Space');
  assert.equal(await weeklyLine.getAttribute('aria-pressed'), 'false');
  assert.equal(await weekChart.locator('.lines-total strong').innerText(), weekTotal);
  assert.equal(await weekProjects.locator('.billing-project[open]').count(), 0);
  await weeklyLine.press('Space');
  assert.equal(await weeklyLine.getAttribute('aria-pressed'), 'true');
  await p.locator('main').evaluate((el) => (el.scrollTop = 0));
  await snap('week-billable-stacked');
  await go('Earnings');
  await chartCode.selectOption('CHF');
  assert.match(await bar.getAttribute('title'), /CHF.*31,578\.66/);
  assert.ok((await bar.locator('.stacked-bar').boundingBox()).height > 0);
  await chartCode.selectOption('EUR');
  assert.match(await bar.getAttribute('title'), /85\.00 EUR/);
  assert.doesNotMatch(await weekChart.innerText(), /31,578/);
  await snap('week-small-window');
  await audit('Weekly earnings');
  await p.setViewportSize({ width: 404, height: 610 });
  await snap('week-zoomed');
  await audit('Zoomed weekly earnings');
  // The same seven columns stay aligned when switching to lines, even at high zoom.
  const bounds = await bars.evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().x));
  assert.ok(bounds.every((x, i) => i === 0 || x > bounds[i - 1]));
  const weekAmounts = await titles();
  await styleSelect.selectOption('lines');
  assert.deepEqual(await titles(), weekAmounts);
  assert.deepEqual(
    await bars.evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().x)),
    bounds,
  );
  assert.equal(await chartCode.inputValue(), 'EUR');
  await snap('week-lines-zoomed');
  await bar.press('Enter');
  await p.locator('.billing-totals').waitFor();
  assert.equal(await chooseDay.inputValue(), weekDay);
  assert.ok(
    await p
      .getByRole('button', { name: 'Day', exact: true, pressed: true })
      .evaluate((el) => el === document.activeElement),
  );
  assert.match(await p.locator('.stat.earnings').innerText(), /85\.00 EUR/);
  assert.equal(await weekChart.count(), 0);
  assert.equal(await p.locator('.billing-project .hour-bars').first().isVisible(), false);
  const compactProject = p.locator('.billing-project').first();
  assert.equal(await compactProject.locator('.amount-cell.tracked').isVisible(), true);
  assert.equal(await compactProject.locator('.amount-cell.billable').isVisible(), false);
  await compactProject.locator('summary').first().click();
  await compactProject.locator('.compact-billing').waitFor();
  assert.match(await compactProject.locator('.compact-billing').innerText(), /billable[\s\S]*Estimated/);
  await go('Week');
  await weekChart.waitFor();
  assert.equal(await chartCode.inputValue(), 'EUR');
  assert.equal(await styleSelect.inputValue(), 'lines');
  await go('Month');
  await p.setViewportSize({ width: 1056, height: 754 });
  await selectedMonth.waitFor();
  assert.equal(await chartCode.inputValue(), 'CHF');
  await chartCode.selectOption('EUR');
  assert.match(await selectedMonth.getAttribute('title'), /85\.00 EUR/);
  const projectLines = p.locator('.chart-directory');
  const visibleRows = p.locator('.billing-project > summary');
  const reportData = await report();
  // A single priced series coincides with the total. The same directory still
  // includes every project in the report, even ones priced in other currencies.
  assert.equal(await visibleRows.count(), reportData.projects.length);
  assert.equal(await projectLines.locator('.billing-project > summary').count(), reportData.projects.length);
  assert.equal(await projectLines.locator('.series-toggle').count(), 0);
  assert.match(await visibleRows.first().innerText(), /Euro account[\s\S]*85\.00/);
  assert.equal(await p.getByText('Euro account', { exact: true }).count(), 1);
  await go('Compare hours');
  assert.equal(await projectLines.locator('.series-toggle').count(), 0);
  assert.equal(
    await projectLines.locator('.history-project').filter({ hasText: 'Prior contract' }).count(),
    1,
  );
  assert.equal(await visibleRows.count(), reportData.projects.length);
  await audit('Monthly hours comparison');
  await p.setViewportSize(smallWindow);
  await checkPreview(months.first());
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Earnings');
  await chartCode.selectOption('USD');
  assert.match(await visibleRows.first().innerText(), /Design studio/);
  assert.equal(await p.getByText('Design studio', { exact: true }).count(), 1);

  // Changing project visibility only changes the traces. The same six months,
  // total path and per-currency totals remain available throughout the drill-down.
  const traces = p.locator('.project-trace');
  const toggles = projectLines.locator('.series-toggle[aria-pressed=true]');
  const chosenNames = () => toggles.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
  const defaultNames = await chosenNames();
  const substituteName = await projectLines
    .locator('.series-toggle[aria-pressed=false]')
    .first()
    .getAttribute('aria-label');
  const topFive = projectLines.getByRole('button', { name: 'Top 5', exact: true });
  assert.equal(await topFive.count(), 0);
  const designLine = onChart('Design studio');
  const prior = onChart('Prior contract');
  const historyRow = projectLines.locator('.history-project').filter({ hasText: 'Prior contract' });
  const lineCount = await projectLines.locator('.series-toggle').count();
  assert.ok(lineCount > 5);
  assert.equal(await toggles.count(), 5);
  assert.equal(await traces.count(), 5);
  for (const name of ['Euro account', 'Unpriced work', 'Consulting and project']) {
    assert.equal(await onChart(name).count(), 0);
  }
  assert.equal(await visibleRows.filter({ hasText: 'Prior contract' }).count(), 0);
  const unused = projectLines.locator('.trend-row').filter({ hasText: 'Unused budget' });
  assert.equal(await unused.count(), 1);
  assert.equal(await unused.locator('.budget-only').count(), 1);
  assert.equal(await unused.locator('.series-toggle').count(), 1);
  assert.equal(await unused.locator('.history-month').count(), 0);
  assert.ok((await historyRow.innerText()).includes('View ' + labels[4]));
  assert.match(await prior.getAttribute('aria-description'), /160\.00/);
  const total = p.locator('.lines-total strong');
  const original = await total.innerText();
  const totalPath = p.locator('.trend-plot > svg > path[fill="none"]');
  const plotted = await totalPath.getAttribute('d');
  assert.ok(plotted?.startsWith('M'));
  assert.ok((await selectedMonth.getAttribute('title')).includes(original));
  await designLine.hover();
  assert.equal(await traces.locator('path').first().getAttribute('stroke-width'), '5');
  await designLine.press('Space');
  assert.equal(await designLine.getAttribute('aria-pressed'), 'false');
  assert.equal(await traces.count(), 4);
  await projectLines.getByRole('button', { name: substituteName, exact: true }).press('Space');
  assert.equal(await toggles.count(), 5);
  assert.notDeepEqual(await chosenNames(), defaultNames);
  await topFive.press('Enter');
  assert.deepEqual(await chosenNames(), defaultNames);
  await designLine.press('Space');
  const usdTitles = await titles();
  await go('Bars');
  assert.deepEqual(await titles(), usdTitles);
  assert.equal(await total.innerText(), original);
  assert.equal(await toggles.count(), 4);
  assert.ok(await p.locator('.stacked-bar .other-projects').count());
  await p.getByText('Other projects', { exact: true }).waitFor();
  await snap('monthly-stacked');
  await go('Tracked');
  await assertPicked('Bars');
  const designShown = () => designLine.getAttribute('aria-pressed');
  assert.equal(await designShown(), 'false');
  await go('Week');
  await assertPicked('Lines');
  await assertPicked('Tracked');
  assert.equal(await designShown(), 'false');
  await go('Month');
  await assertPicked('Bars');
  await assertPicked('Tracked');
  await go('Earnings');
  await go('Lines');
  assert.equal(await chartCode.inputValue(), 'USD');
  assert.deepEqual(await titles(), usdTitles);
  assert.equal(await designLine.getAttribute('aria-pressed'), 'false');
  await p.getByRole('button', { name: 'Show all', exact: true }).press('Enter');
  assert.equal(await toggles.count(), lineCount);
  assert.ok(
    await p.getByRole('button', { name: 'Total only' }).evaluate((el) => el === document.activeElement),
  );
  await go('Total only');
  assert.equal(await traces.count(), 0);
  assert.equal(await toggles.count(), 0);
  assert.equal(await total.innerText(), original);
  assert.equal(await totalPath.getAttribute('d'), plotted);
  await topFive.press('Enter');
  assert.deepEqual(await chosenNames(), defaultNames);
  assert.equal(await topFive.count(), 0);
  assert.equal(await totalPath.getAttribute('d'), plotted);
  assert.ok(
    await projectLines
      .getByRole('button', { name: 'Total only' })
      .evaluate((el) => el === document.activeElement),
  );
  await go('Show all');
  assert.equal(await traces.count(), lineCount);
  assert.ok((await traces.locator('path[stroke-dasharray]').count()) > 0);
  await audit('Multiple project lines');
  await snap('project-lines');
  await p.setViewportSize({ width: 404, height: 610 });
  await snap('project-lines-zoomed');
  await audit('Zoomed project lines');
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Total only');
  await prior.press('Enter');
  assert.equal(await traces.count(), 1);
  // Circles with a thick stroke show a hole on computers that draw without the GPU.
  assert.equal(await traces.locator('line[stroke-linecap="round"]').count(), 1);
  assert.doesNotMatch(await traces.locator('path').getAttribute('d'), /L/);
  await months.nth(4).focus();
  assert.ok((await historyRow.innerText()).includes('View ' + labels[4]));
  assert.equal(await historyRow.locator('.trend-amount').count(), 0);
  await historyRow.locator('.history-month').press('Enter');
  await selectedMonth.filter({ hasText: labels[4] }).waitFor();
  assert.equal(await historyRow.count(), 0);
  assert.match(await visibleRows.filter({ hasText: 'Prior contract' }).innerText(), /160\.00/);
  assert.equal(await prior.getAttribute('aria-pressed'), 'true');
  assert.equal(await toggles.count(), 1);
  await months.last().press('Enter');
  await selectedMonth.filter({ hasText: labels[5] }).waitFor();
  assert.equal(await total.innerText(), original);
  assert.equal(await totalPath.getAttribute('d'), plotted);
  await chartCode.selectOption('EUR');
  assert.equal(await traces.count(), 0);
  await chartCode.selectOption('USD');
  assert.equal(await prior.getAttribute('aria-pressed'), 'true');
  assert.equal(await traces.count(), 1);
  await go('Total only');
  await go('Show all');
  const studio = p.locator('#overages-1');
  await studio.press('Enter');
  await projectLines.locator('.billing-project[open] .project-breakdown').waitFor();
  assert.ok(await studio.evaluate((el) => el === document.activeElement));
  assert.equal(await designShown(), 'true');
  await designLine.press('Space');
  assert.equal(await designShown(), 'false');
  assert.equal(await projectLines.locator('.billing-project[open] > #overages-1').count(), 1);
  await designLine.press('Space');
  await go('Hide chart');
  assert.equal(await p.locator('.billing-project[open] > #overages-1').count(), 1);
  assert.equal(await p.locator('.series-toggle,.other-months').count(), 0);
  assert.equal(await visibleRows.count(), reportData.projects.length);
  assert.equal(await visibleRows.locator('.hour-bars .report-bar').count(), 2 * reportData.projects.length);
  await go('Sort by billable hours');
  const order = () => visibleRows.evaluateAll((els) => els.map((el) => Number(el.id.split('-')[1])));
  assert.deepEqual(
    await order(),
    reportData.projects.toSorted((a, b) => b.billable - a.billable).map((r) => r.projectId),
  );
  await go('Sort by billable hours');
  assert.deepEqual(
    await order(),
    reportData.projects.toSorted((a, b) => a.billable - b.billable).map((r) => r.projectId),
  );
  await go('Sort by estimated earnings');
  const sortCode = p.getByLabel('Sort currency');
  await sortCode.selectOption('EUR');
  assert.match(await visibleRows.first().innerText(), /Euro account/);
  await sortCode.selectOption('USD');
  assert.match(await visibleRows.first().innerText(), /Design studio/);
  await snap('hours-compared');
  await go('Sort by tracked hours');
  await go('Project mix');
  const shareRows = p.locator('.project-table .billing-project > summary');
  assert.equal(await shareRows.count(), reportData.projects.length);
  assert.equal(await shareRows.locator('.project-share').count(), reportData.projects.length);
  assert.equal(await p.locator('.share-list,.share-row').count(), 0);
  const expandedProject = p.locator('.project-table .billing-project[open] > summary');
  if (await expandedProject.count()) await expandedProject.click();
  await go('Earnings');
  await chartCode.selectOption('EUR');
  const ring = p.locator('.share-ring');
  assert.equal(await ring.locator('circle.project').count(), 1);
  assert.match(await shareRows.first().innerText(), /Euro account[\s\S]*100%/);
  assert.match(await p.locator('.share-center').innerText(), /85\.00/);
  const rect = await ring.boundingBox();
  await p.mouse.click(rect.x + rect.width * 0.92, rect.y + rect.height * 0.5);
  await expandedProject.filter({ hasText: 'Euro account' }).waitFor();
  await p.locator('.share-center').filter({ hasText: 'Euro account' }).waitFor();
  assert.match(await p.locator('.share-center').innerText(), /Euro account/);
  await shareRows.first().press('Space');
  await expandedProject.waitFor({ state: 'detached' });
  assert.equal(await p.locator('.billing-project[open]').count(), 0);
  await chartCode.selectOption('USD');
  await shareRows.filter({ hasText: 'Unpriced work' }).click();
  await p
    .locator('.share-center')
    .filter({ hasText: /No estimate in USD/ })
    .waitFor();
  await go('Tracked');
  assert.ok((await ring.locator('circle.project').count()) > 5);
  await snap('project-mix');
  await audit('Project mix with multiple currencies and unpriced work');
  await go('Hide chart');
  await p.getByRole('button', { name: 'Show chart' }).waitFor();
  assert.equal(await ring.count(), 0);
  await inspectBudget('Design studio');
  assert.deepEqual(await p.locator('.pace-crossings strong').allTextContents(), [
    '80%',
    '85%',
    '90%',
    '95%',
    '100%',
  ]);
  await inspectBudget('Retainer');
  assert.match(await p.locator('.pace-total').innerText(), /billable before cap/);
  const retainer = reportData.budgets.find((b) => b.projectId === projectsByName.get('Retainer'));
  assert.ok(retainer.used > 60 * minute);
  assert.equal(reportData.projects.find((q) => q.projectId === retainer.projectId).billable, 60 * minute);
  await inspectBudget('Unused budget');
  assert.match(await p.locator('.pace-caption').innerText(), /Q[1-4]/);
  assert.match(await p.locator('.pace-total').innerText(), /tracked/);
  assert.equal(await p.locator('.unused-budgets .day-totals').count(), 0);
  assert.match(await p.locator('.pace-detail').innerText(), /0 min of 20h/);
  await inspectBudget('Euro account');
  assert.match(await p.locator('.pace-note').innerText(), /only when usage goes over budget/);
  await snap('budget-in-project');
  await audit('Budget chart with overage-only alerts');
  await go('6-month trend');
  await go('Hide amounts');
  // A selected month also exists on the old chart while the preference is being saved.
  await p.getByRole('button', { name: 'Show amounts', exact: true }).waitFor();
  await p.getByRole('region', { name: 'Hours trend' }).waitFor();
  await selectedMonth.waitFor();
  assert.equal((await getState(p)).billing.hideAmounts, true);
  await assertPicked('Tracked');
  assert.equal(await p.locator('.earnings-trend').count(), 0);
  assert.ok((await traces.count()) > 0, 'Tracked time remains available in private mode');
  assert.match(await total.innerText(), /h/);
  const noAmounts = async () =>
    assert.doesNotMatch(
      await p.locator('main').innerHTML(),
      /Estimated|\$|€|USD|EUR|CHF|85\.00|2,000|31,578/,
    );
  await noAmounts();
  await go('Project mix');
  await noAmounts();
  await inspectBudget('Retainer');
  await noAmounts();
  for (const period of ['Week', 'Day', 'Month']) {
    await go(period);
    await p.locator('.billing-totals').waitFor();
    await p.getByRole('button', { name: 'Export hours CSV' }).waitFor();
    if (period === 'Week') {
      assert.equal(await chartCode.count(), 0);
      assert.equal(await weekChart.getByRole('button', { name: 'Earnings' }).count(), 0);
      await weekChart.getByRole('button', { name: 'Tracked', pressed: true, exact: true }).waitFor();
      await go('Billable');
    }
    await noAmounts();
  }
  await go('Show amounts');
  await p.getByRole('button', { name: 'Hide amounts', exact: true }).waitFor();
  await p.locator('.billing-totals .earnings').waitFor();
  await inspectBudget('Retainer');
  assert.equal((await getState(p)).billing.hideAmounts, false);
  await go('6-month trend');
  await p.getByLabel('Choose month', { exact: true }).fill(local(date(-14)).slice(0, 7));
  await p.getByText('No time tracked in this period').waitFor();
  assert.equal(await p.locator('.pace-detail,.unused-budgets,.meter').count(), 0);
  await go('Project mix');
  await p.getByText(/No projects recorded/).waitFor();
  assert.equal(await p.getByText('No time tracked in this period').count(), 0);
  assert.equal(await p.locator('.project-table .billing-project,.share-ring').count(), 0);
  await go('6-month trend');
  // Nothing was billable yet, so only tracked time can be plotted here.
  assert.equal(await p.getByRole('button', { name: 'Billable', exact: true }).count(), 0);
  await p.getByRole('button', { name: 'Export time CSV', exact: true }).waitFor();
  await assertPicked('Lines');
  await go('This month');
  await assertPicked('Billable');
  await assertPicked('Lines');
  await go('Compare hours');
  await go('Bars');
  assert.equal(await p.locator('.trend-bars').count(), 6);
  await selectedMonth.waitFor();
  console.log(
    'Report graphs, table sorting, price privacy, project selection, threshold dates and currency separation passed.',
  );
  // Only the Swiss project has time on this day. Budgets belonging to
  // projects without entries should not reserve a column in the list.
  await go('Day');
  await chooseDay.fill(local(date(offset - 5, 2)));
  await p
    .locator('.billing-report.no-budget .billing-project > summary')
    .filter({ hasText: swiss })
    .waitFor();
  assert.equal(await p.locator('.billing-line .balance').count(), 0);
  assert.doesNotMatch(await p.locator('.billing-line.groupname').innerText(), /Hour budget/);
  for (const width of [1056, 680, 404, 320]) {
    await p.setViewportSize({ width, height: 710 });
    await snap('no-budget-' + width);
    const row = p.locator('.billing-project > summary').first();
    assert.ok(await row.locator('.tracked').isVisible());
    assert.equal(await row.locator('.estimate').isVisible(), width >= 680);
  }
  await saveWindowCoverage(app);
  assert.deepEqual(errors, []);
  console.log(
    'Desktop smart correction, live and mini-timer alerts, project utilization, report periods and accessibility passed.',
  );
} catch (error) {
  await captureFailure('billing', app, error);
  throw error;
} finally {
  await clean(home, app);
}

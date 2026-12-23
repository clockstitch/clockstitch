// A fresh profile should never need a global setting just to track time.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, mkdir } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import axe from 'axe-core';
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
let app;
try {
  const desktop = await openDesktop(home);
  app = desktop.app;
  const p = desktop.main;
  p.setDefaultTimeout(actionTimeout);
  const errors = [];
  p.on('pageerror', (error) => errors.push(error.message));
  const go = (name) => click(p, name);
  const button = (name) => p.getByRole('button', { name, exact: true });
  const main = p.locator('main');
  const dialog = p.getByRole('dialog');
  const close = () => dialog.waitFor({ state: 'detached' });
  const capture = '.cache/tracking-only';
  await mkdir(capture, { recursive: true });
  const checkTime = async (name, audit = false) => {
    await p.mouse.move(1, 1);
    const content = await main.evaluate(async (el) => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const nodes = [...el.querySelectorAll('button,summary,span,div,small,.billing-line')];
      const overflow = nodes
        .filter(
          (node) =>
            node.clientWidth > 0 &&
            !(node.matches('.amount-cell small') && getComputedStyle(node).clipPath === 'inset(50%)') &&
            node.scrollWidth > node.clientWidth + 2 &&
            !node.matches(
              '.cut,.trend,.trend-plot,.trend-point,.trend-plot button,.pace-plot,.pace-level,.pace-limit,.pace-dates',
            ),
        )
        .map((node) => [
          node.tagName,
          node.className,
          node.parentElement.className,
          node.clientWidth,
          node.scrollWidth,
        ]);
      return {
        overflow,
        text: [
          el.innerText,
          ...nodes.flatMap((n) => [
            n.title,
            n.getAttribute('aria-label'),
            n.getAttribute('aria-description'),
          ]),
        ].join(' '),
      };
    });
    assert.doesNotMatch(
      content.text,
      /billable|billing|charges|eligible|rounding|earnings|estimated|amounts|hourly rate|USD|\$|compare hours/i,
      name,
    );
    assert.deepEqual(content.overflow, [], name);
    if (audit) {
      if (!(await p.evaluate(() => !!window.axe))) await p.evaluate(axe.source);
      const violations = await p.evaluate(async () =>
        (
          await window.axe.run(document, {
            runOnly: {
              type: 'tag',
              values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
            },
          })
        ).violations.map((v) => [v.id, v.nodes[0].target]),
      );
      assert.deepEqual(violations, [], name);
    }
    await p.screenshot({ path: join(capture, name + '.png'), scale: 'css', animations: 'disabled' });
  };
  const create = async (name, color) => {
    const reply = await p.evaluate(
      async ({ name, color }) => {
        const api = window.clockstitch;
        const result = await api.dispatch((await api.get()).revision, {
          kind: 'create',
          name,
          color,
          icon: 1,
          pinned: false,
          start: false,
        });
        if (result.error) throw Error(result.error);
        return (await api.get()).revision;
      },
      { name, color },
    );
    await p.locator('[data-revision="' + reply + '"]').waitFor();
  };
  await create('Studio', 2);
  await create('Research', 1);
  const start = new Date();
  start.setDate(12);
  start.setMonth(start.getMonth() - 1);
  start.setHours(9, 0, 0, 0);
  const base = start.getTime();
  const day = [start.getFullYear(), String(start.getMonth() + 1).padStart(2, '0'), '12'].join('-');
  const revision = await p.evaluate(async (base) => {
    const api = window.clockstitch;
    for (const [projectId, minutes, length] of [
      [1, 0, 90],
      [2, 60, 20],
      [1, 120, 15],
    ]) {
      const start = base + minutes * 60000;
      const result = await api.dispatch((await api.get()).revision, {
        kind: 'save',
        projectId,
        start,
        end: start + length * 60000,
        note: 'Private planning',
      });
      if (result.error) throw Error(result.error);
    }
    return (await api.get()).revision;
  }, base);
  await p.locator('[data-revision="' + revision + '"]').waitFor();
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Projects');
  await checkTime('projects', true);
  await go('Reports');
  await go('Day');
  await p.getByLabel('Choose day', { exact: true }).fill(day);
  await p.locator('.reporthead').filter({ hasText: '2h 05m' }).waitFor();
  assert.equal(await p.locator('.reporthead .stat').count(), 1);
  const note = '1h 45m elapsed · 20 min added by overlapping timers';
  assert.equal(await p.locator('.overlap-note').innerText(), note);
  await checkTime('daily');
  assert.equal(await p.locator('details.time-project[open]').count(), 0);
  const plainRows = p.locator('.time-project > summary');
  await plainRows.filter({ hasText: 'Studio' }).press('Enter');
  const entries = p.locator('.report-entries');
  await entries.waitFor();
  assert.deepEqual(await entries.locator('.mono').allTextContents(), ['0h 15m', '1h 30m']);
  assert.deepEqual(await entries.locator('.entry-note').allTextContents(), [
    'Private planning',
    'Private planning',
  ]);
  await plainRows.filter({ hasText: 'Research' }).press('Space');
  await p.locator('.time-project[open]').filter({ hasText: 'Research' }).locator('.report-entries').waitFor();
  assert.equal(await p.locator('.time-project[open]').count(), 1);
  assert.equal(await entries.locator('.mono').innerText(), '0h 20m');
  assert.equal(await button('Show chart').count(), 0);
  assert.equal(await button('Hide chart').count(), 0);
  await checkTime('daily-expanded', true);
  await go('Week');
  await p.locator('.week-chart').waitFor();
  await go('Lines');
  await checkTime('weekly');
  assert.equal(await plainRows.count(), 2);
  assert.equal(await p.locator('.week-chart .series-toggle').count(), 2);
  const studioSwitch = button('Studio on chart');
  const weeklyStudio = plainRows.filter({ hasText: 'Studio' });
  assert.equal(await weeklyStudio.locator('.trend-amount').innerText(), '1h 45m');
  assert.equal(await weeklyStudio.locator('.trend-amount [title]').getAttribute('title'), '01:45:00');
  assert.equal(await button('Top 5').count(), 0);
  const weeklyList = p.locator('.chart-directory');
  const beforeFocus = await weeklyList.innerText();
  await p.locator('.trend-plot button:enabled').first().focus();
  assert.equal(await weeklyList.innerText(), beforeFocus);
  await studioSwitch.press('Space');
  assert.equal(await p.locator('.project-trace').count(), 1);
  assert.equal(await p.locator('.time-project[open]').count(), 0);
  await weeklyStudio.press('Enter');
  await p.locator('.time-project[open] .report-day').waitFor();
  assert.equal(await studioSwitch.getAttribute('aria-pressed'), 'false');
  await studioSwitch.press('Space');
  assert.equal(await p.locator('.project-trace').count(), 2);
  assert.equal(await p.locator('.time-project[open]').count(), 1);
  await weeklyStudio.press('Enter');
  await go('Hide chart');
  assert.equal(await plainRows.count(), 2);
  assert.equal(await p.locator('.series-toggle').count(), 0);
  assert.equal(await p.locator('.week-chart .trend').count(), 0);
  await plainRows.filter({ hasText: 'Studio' }).click();
  await p.locator('.report-day').waitFor();
  assert.match(await p.locator('.report-day').innerText(), /1h 45m/);
  await checkTime('weekly-hidden', true);
  await go('Month');
  const calculated = async () => {
    await p.locator('.billing-totals').filter({ hasText: '2h 05m' }).waitFor();
    assert.equal(await p.locator('.overlap-note').innerText(), note);
  };
  const previousMonth = async () => {
    await go('Month');
    await p.getByLabel('Choose month', { exact: true }).fill(day.slice(0, 7));
    await calculated();
  };
  await calculated();
  await checkTime('monthly', true);
  await p.locator('.trend').waitFor();
  await go('Hide chart');
  assert.equal(await button('Show chart').getAttribute('aria-expanded'), 'false');
  assert.equal(await p.locator('.chart-tools').count(), 0);
  await go('Project mix');
  await p.locator('.share-ring').waitFor();
  await go('Hide chart');
  assert.equal(await p.locator('.share-ring').count(), 0);
  await go('Show chart');
  await p.locator('.share-ring').waitFor();
  await go('Hide chart');
  await go('6-month trend');
  await p.locator('.trend').waitFor();
  await go('Week');
  await button('Show chart').waitFor();
  await go('Month');
  await calculated();
  await button('Hide chart').waitFor();
  assert.equal(await button('Budget pace').count(), 0);
  await go('Bars');
  await go('Project mix');
  await checkTime('mix');
  await go('6-month trend');
  await go('Projects');
  await p.getByTitle('Edit budget for Studio').press('Enter');
  await dialog.getByLabel('Apply changes from').fill(day);
  await dialog.getByLabel('Hour budget').check();
  assert.equal(await dialog.getByLabel('Count toward limit').count(), 0);
  await dialog.getByLabel('Budget hours').fill('1');
  await dialog.getByLabel('Budget period').selectOption('month');
  await dialog.getByLabel('When over budget').selectOption('review');
  await go('Save');
  await close();
  await go('Reports');
  await previousMonth();
  await button('Review overages').waitFor();
  await checkTime('tracked-budget', true);
  assert.match(await p.locator('.review-note').innerText(), /45 min awaiting review/);
  assert.equal(await p.locator('.trend-row .billing-project').count(), 2);
  assert.equal(await p.locator('.trend-summary .balance').count(), 1);
  await go('Hide chart');
  assert.equal(await p.locator('.no-allowance').innerText(), '—');
  await go('Show chart');
  assert.equal(await button('Budget pace').count(), 0);
  await p.locator('#overages-1').click();
  await p.locator('.pace-total').filter({ hasText: 'tracked' }).waitFor();
  await checkTime('tracked-pace', true);
  await go('Week');
  await button('Show chart').waitFor();
  assert.equal(await p.locator('.billing-project[open]').count(), 0);
  await go('Show chart');
  await p.getByRole('button', { name: 'Lines', pressed: true }).waitFor();
  await go('Month');
  await calculated();
  await button('Hide chart').waitFor();
  await button('Review overages').press('Enter');
  await button('Mark reviewed').first().waitFor();
  assert.equal(await p.locator('#overages-1').evaluate((row) => document.activeElement === row), true);
  await checkTime('tracked-review');
  await button('Mark reviewed').first().click();
  await button('Reopen review').waitFor();
  assert.match(await p.locator('.review-note').innerText(), /15 min awaiting review/);
  assert.match(await p.locator('#overages-1 .balance').innerText(), /45 min over/);
  for (const [width, height] of [
    [680, 520],
    [404, 610],
    [320, 740],
  ]) {
    await p.setViewportSize({ width, height });
    await checkTime('tracked-review-' + width);
  }
  await p.setViewportSize({ width: 1056, height: 754 });
  await go('Projects');
  await p.getByTitle('Edit budget for Studio').locator('progress').waitFor();
  for (const width of [680, 480, 320]) {
    await p.setViewportSize({ width, height: 720 });
    await checkTime('tracked-projects-' + width);
  }
  await p.setViewportSize({ width: 1056, height: 754 });
  const edit = () => p.getByTitle('Edit Studio', { exact: true }).last().click();
  await edit();
  await go('Billing');
  await dialog.getByLabel('Apply changes from').fill(day);
  await dialog.getByLabel('Billable project').press('Space');
  await dialog.getByLabel('Hourly rate').fill('120');
  await go('Save');
  await close();
  await p.getByTitle('Edit billing for Studio').waitFor();
  await go('Reports');
  await previousMonth();
  await button('Export billing CSV').waitFor();
  assert.match(await main.innerText(), /210\.00 USD/);
  await go('Projects');
  await edit();
  await go('Archive');
  await p
    .getByRole('dialog', { name: 'Archive Studio?' })
    .getByRole('button', { name: 'Archive', exact: true })
    .click();
  await p.getByRole('dialog', { name: 'Edit project' }).waitFor({ state: 'detached' });
  await close();
  await checkTime('after-archive');
  await go('Archived');
  await checkTime('archived-projects');
  await go('Restore');
  await p.getByTitle('Edit billing for Studio').waitFor();
  await edit();
  await go('Billing');
  await dialog.getByLabel('Billable project').uncheck();
  await go('Save');
  await close();
  await checkTime('after-disable');
  assert.equal((await getState(p)).billing.policies.find((r) => r.effective === day).terms.rate, 120);
  await go('Settings');
  assert.equal(await button('Billing').count(), 0);
  await button('Export CSV').waitFor();
  const sections = p.getByRole('navigation', { name: 'Settings sections' });
  const general = sections.getByRole('button', { name: 'General', exact: true });
  const backups = sections.getByRole('button', { name: 'Data & backups', exact: true });
  assert.equal(await general.getAttribute('aria-current'), 'location');
  await backups.press('Enter');
  await p.locator('#data:focus').waitFor();
  assert.equal(await backups.getAttribute('aria-current'), 'location');
  await general.press('Space');
  await p.locator('#general:focus').waitFor();
  assert.equal(await general.getAttribute('aria-current'), 'location');
  await go('Time entries');
  await p.getByLabel('Choose day', { exact: true }).fill(day);
  await p.getByTitle('Edit Studio time entry').first().waitFor();
  await checkTime('time-entries');
  await p.getByTitle('Edit Studio time entry').first().click();
  assert.equal(await dialog.locator('.entry-billing').count(), 0);
  await go('Cancel');
  await close();
  await go('Timeline');
  await checkTime('timeline');
  // The dates that were billed keep their amounts after billing is turned off
  // or the project is archived. Everything else stays free of billing.
  const pastBilling = async () => {
    await go('Reports');
    for (const period of ['Day', 'Week', 'Month']) {
      await go(period);
      if (period === 'Day') await p.getByLabel('Choose day', { exact: true }).fill(day);
      await p.locator('.billing-totals').filter({ hasText: '210.00 USD' }).waitFor();
      await button('Export billing CSV').waitFor();
    }
    await go('Projects');
  };
  await pastBilling();
  await checkTime('projects-after-billing');
  const setArchived = async (archived) => {
    const reply = await p.evaluate(async (archived) => {
      const api = window.clockstitch;
      const result = await api.dispatch((await api.get()).revision, { kind: 'archive', id: 1, archived });
      return { ...result, revision: (await api.get()).revision };
    }, archived);
    assert.equal(reply.error, undefined);
    await p.locator('[data-revision="' + reply.revision + '"]').waitFor();
  };
  await setArchived(true);
  await pastBilling();
  await setArchived(false);
  // Without billable terms on those dates, reports are about time only again.
  await edit();
  await go('Billing');
  await dialog.getByLabel('Apply changes from').fill(day);
  await dialog.getByLabel('Billable project').uncheck();
  await go('Save');
  await close();
  await go('Reports');
  await go('Day');
  await p.getByLabel('Choose day', { exact: true }).fill(day);
  for (const period of ['Day', 'Week', 'Month']) {
    await go(period);
    await calculated();
    const file = join(home, 'time-' + period + '.csv');
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    }, file);
    await p.locator('#overages-1').click();
    if (period === 'Day') {
      await entries.waitFor();
      assert.equal(await entries.locator('li').count(), 2);
      assert.equal(await p.locator('.day-totals,.pace-detail,.report-charts').count(), 0);
      assert.ok(await p.locator('#overages-1 progress').isVisible());
    } else {
      await p.locator('.day-totals summary').first().click();
      await p.locator('.report-day').waitFor();
      await p.locator('.pace-plot').waitFor();
      assert.equal(await p.locator('.pace-crossings .reached').count(), 3);
    }
    await checkTime('time-only-' + period);
    await go('Export time CSV');
    await p.getByText('Time CSV saved', { exact: true }).waitFor();
    const csv = await readFile(file, 'utf8');
    assert.doesNotMatch(csv, /Private planning|amount|USD|billable|rate|currency|override|eligible/i);
    const rows = parse(csv, { bom: true, columns: true });
    assert.deepEqual(Object.keys(rows[0]), ['Project', 'Local date', 'Tracked hours']);
    assert.deepEqual(
      rows.map((r) => [r.Project, r['Local date'], Math.round(Number(r['Tracked hours']) * 60)]),
      [
        ['Studio', day, 105],
        ['Research', day, 20],
      ],
    );
  }
  // A short session and an overnight one should be identifiable even in a
  // historical report whose notes were loaded separately from the ledger.
  const midnight = new Date(start).setHours(0, 0, 0, 0);
  const updated = await p.evaluate(async (midnight) => {
    const api = window.clockstitch;
    for (const [from, to, note] of [
      [-300, 300, 'Overnight'],
      [600, 602, 'Quick check'],
    ]) {
      const result = await api.dispatch((await api.get()).revision, {
        kind: 'save',
        projectId: 2,
        start: midnight + from * 1000,
        end: midnight + to * 1000,
        note,
      });
      if (result.error) throw Error(result.error);
    }
    return (await api.get()).revision;
  }, midnight);
  await p.locator('[data-revision="' + updated + '"]').waitFor();
  await go('Day');
  await p.getByLabel('Choose day', { exact: true }).fill(day);
  await p.locator('#overages-2').click();
  const overnight = entries.locator('li').filter({ hasText: 'Overnight' });
  const quick = entries.locator('li').filter({ hasText: 'Quick check' });
  assert.match(await overnight.innerText(), /Earlier.*0h 05m/s);
  assert.match(await quick.innerText(), /\b2s\b/);
  const [from, to] = (await quick.locator('.entry-range').innerText()).split(' – ');
  assert.ok(to && from !== to);
  await p.getByTitle('Previous day').click();
  await p.locator('#overages-2').click();
  assert.match(await overnight.innerText(), /Next day.*0h 05m/s);
  assert.equal(await quick.count(), 0);
  await go('Time entries');
  await p.getByLabel('Choose day', { exact: true }).fill(day);
  const shortEntry = p.locator('.project.entry').filter({ hasText: 'Quick check' });
  await shortEntry.waitFor();
  assert.equal(await shortEntry.locator('.entry-time').innerText(), '2s');
  assert.equal(await shortEntry.locator('.range').innerText(), from + ' – ' + to);
  assert.deepEqual(errors, []);
  await saveWindowCoverage(app);
  console.log(
    'Automatic time-only views, tracked budgets and review, first and last billable projects, unpriced exports and accessibility passed.',
  );
} catch (error) {
  await captureFailure('tracking-only', app, error);
  throw error;
} finally {
  await clean(home, app);
}

import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import {
  captureFailure,
  launchElectron,
  tempHome,
  clean,
  click,
  discardChanges,
} from './desktop-fixture.mjs';
import { build } from 'esbuild';
import assert from 'node:assert/strict';

// Electron and the renderer inherit the zone, so billing dates match everywhere.
process.env.TZ = 'America/New_York';
const now = new Date(2026, 11, 13, 14, 32, 15).getTime();
const out = resolve('screenshots');
await mkdir(out, { recursive: true });
const home = await tempHome();
const sampleData = join(home, 'gallery-data.cjs');
const env = {
  ...process.env,
  CLOCKSTITCH_DATA_DIR: home,
  FIXTURE_TIME: String(now),
  GALLERY_DATA: sampleData,
};
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  await build({
    entryPoints: [resolve('tests/gallery-data.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: sampleData,
  });
  app = await launchElectron({ args: [resolve('tests/visual-app.cjs'), '--gallery'], env });
  const p = await app.firstWindow();
  p.setDefaultTimeout(4800);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  // A missing fixture reply can leave part of a page out of its picture.
  p.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  await p.clock.setFixedTime(now);
  let theme = 'dark';
  const size = (width = 1056, height = 720) => p.setViewportSize({ width, height });
  const load = async (scene = 'base', mini = false, h = 448) => {
    await p.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await size(mini ? 404 : 1056, mini ? h : 720);
    await p.goto(
      pathToFileURL(resolve('build/index.html')).href +
        '?scene=' +
        scene +
        '&theme=' +
        theme +
        '#' +
        (mini ? 'tray' : 'main'),
    );
    await p.locator('.td').waitFor();
    assert.equal(await p.evaluate(() => matchMedia('(prefers-color-scheme:dark)').matches), theme === 'dark');
  };
  const take = async (id) => {
    await p.mouse.move(1, 1);
    await p.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const issues = await p.evaluate(() => {
      const warnings = [];
      for (const el of document.querySelectorAll(
        '.main,.navigation,.quickrows,.quickbottom,.popup,.weekmenu:popover-open,dialog[open],button.action,.appnav',
      )) {
        if (el.scrollWidth > el.clientWidth + 1) warnings.push('width ' + el.className);
        if (el.scrollHeight > el.clientHeight + 2)
          warnings.push('height ' + el.className + ': ' + el.scrollHeight + '/' + el.clientHeight);
      }
      return warnings;
    });
    await p.screenshot({ path: join(out, id + '.png'), scale: 'css', animations: 'disabled', caret: 'hide' });
    assert.deepEqual(
      // These two show part of a page that scrolls. The second is behind a dialog.
      issues.filter((s) => !['narrow', 'default-rounding'].includes(id) || !s.startsWith('height main:')),
      [],
      id + ': ' + issues.join(', '),
    );
    console.log(id);
  };
  const show = async (id, maxHeight = 1350) => {
    // A taller window can change the layout, so measure once more at the new size.
    for (let i = 0; i < 2; i++) {
      const target = await p
        .locator('main')
        .evaluate((el) => el.scrollHeight + window.innerHeight - el.clientHeight + 4);
      if (target > p.viewportSize().height + 6) await size(1056, Math.min(target, maxHeight));
    }
    await take(id);
  };
  const go = (label) => click(p, label);
  // Leave the page nowhere to scroll. Where a scroll stops can change the
  // selected settings section or move text by part of a pixel between runs.
  const unscrolled = async (work) => {
    await size(1056, 3600);
    await work();
    await size();
  };
  const close = () => p.locator('dialog[open]').getByRole('button', { name: 'Cancel', exact: true }).click();
  // The button turns on once there was time to read the request.
  const allowed = () =>
    p.waitForFunction(() =>
      [...document.querySelectorAll('dialog[open] button')].some(
        (el) => el.textContent === 'Allow once' && !el.disabled,
      ),
    );
  const discard = () => discardChanges(p, close);
  const menu = (view) =>
    app.evaluate(
      ({ BrowserWindow }, view) => BrowserWindow.getAllWindows()[0].webContents.send('page', view),
      view,
    );
  await load('empty');
  await take('welcome');
  await load('update');
  await p.getByRole('button', { name: 'Restart to update' }).waitFor();
  await take('update');
  await load();
  await take('timers');
  await size(680, 520);
  await take('narrow');
  await size();
  await go('Start Planning');
  await take('switch');
  await close();
  await go('Stop all');
  await take('stop-all');
  await close();
  await p.getByTitle('Edit Studio time entry', { exact: true }).click();
  await take('running');
  await go('Stopped at…');
  await size(1056, 820);
  await take('running-stopped');
  await close();
  await size();
  await go('Add time');
  await p.getByLabel('Hours', { exact: true }).fill('1.5');
  await take('add-time');
  await go('Change day');
  await p.locator('input[name=day]').fill('2026-12-11');
  await go('Set start time');
  await p.locator('input[name=start]').fill('09:00');
  await go('Add note');
  await p.locator('textarea').fill('Homepage review');
  await size(1056, 820);
  await take('retroactive');
  await discard();
  await size();
  await go('Time entries');
  await show('time-entries');
  await p.getByTitle('Edit Planning time entry').first().click();
  await take('edit-time');
  await go('Adjust times');
  await take('adjust-time');
  await go('Delete');
  await take('delete-time');
  await p.keyboard.press('Escape');
  await close();
  await go('Timeline');
  await show('day');
  await size();
  await go('Projects');
  await take('projects');
  await go('New project');
  await p.getByLabel('Project name').fill('Website redesign');
  await take('new-project');
  await discard();
  await p.getByTitle('Edit Studio', { exact: true }).last().click();
  await take('edit-project');
  await size(1056, 850);
  const project = p.locator('dialog[open]');
  await go('Billing');
  await project.getByLabel('Billable project').check();
  await project.getByLabel('Hourly rate').fill('100');
  await project.getByRole('combobox', { name: 'Rounding', exact: true }).selectOption('up');
  await project.getByRole('combobox', { name: 'Increment', exact: true }).selectOption('30');
  await project.getByLabel('Round each').selectOption('entry');
  await take('project-billing');
  await go('Budget');
  await project.getByLabel('Hour budget').check();
  await project.getByLabel('Budget hours').fill('20');
  await project.getByLabel('Budget period').selectOption('month');
  await project.getByLabel('When over budget').selectOption('review');
  await project.getByLabel('Send desktop alerts').check();
  await take('project-budget');
  await discard();
  await size();
  await go('Archived');
  await take('archived');
  await go('Reports');
  await show('reports-day');
  await load('week');
  await go('Reports');
  await go('Week');
  await show('reports');
  await p.getByTitle('Choose week').click();
  await take('week-picker');
  await p.keyboard.press('Escape');
  await load();
  await go('Settings');
  await show('settings', 2600);
  await go('What’s new');
  await size();
  await show('whats-new', 3600);
  await go('Release history');
  await size();
  await show('release-history', 3600);
  await go('Settings');
  await size();
  await unscrolled(() => p.locator('.csv-help summary').click());
  await show('csv', 2600);
  await size();
  await go('Manage backups');
  await p.locator('.backup-entry').first().waitFor();
  await take('backups');
  await p.locator('.backup-entry button').first().click();
  await take('restore');
  await p.getByLabel('Keep running and count the time since this backup').check();
  await take('restore-running');
  await close();
  await go('Settings');
  await go('Integrations');
  await show('integrations-off');
  await load('connected');
  await go('Settings');
  await go('Integrations');
  await show('connector');
  await go('Recent activity');
  await show('assistant-activity');
  await load('setup');
  await go('Settings');
  await go('Integrations');
  await go('Set up Work assistant');
  await show('assistant-setup');
  for (const scene of ['choose', 'grok', 'skill']) {
    await load(scene);
    await go('Settings');
    await go('Integrations');
    if (scene === 'choose') {
      await go('Connect an assistant');
      await p.getByLabel('Assistant', { exact: true }).selectOption('grok');
    } else await go('Set up Grok Bot');
    await show('assistant-' + scene);
  }
  await load('request');
  await allowed();
  await take('permission');
  await load('note-request');
  await allowed();
  await take('permission-note');
  await load();
  await menu('shortcuts');
  await p.getByRole('dialog', { name: 'Keyboard shortcuts' }).waitFor();
  await size(1056, 900);
  await take('shortcuts');

  // Reports, billing and search over two months of sample work.
  const ready = () => p.locator('.report-projects').waitFor();
  await load('work');
  await go('Reports');
  await go('Month');
  await ready();
  await show('reports-month', 1800);
  await size();
  await go('Mark as billed');
  await take('mark-billed');
  await close();
  await go('Previous month');
  await p.getByText('Entries changed in 1 billed project').waitFor();
  await unscrolled(async () => {
    await go('Show changes');
    await p.getByText('Entries changed after this was marked as billed.').waitFor();
  });
  await show('reports-billed', 1800);
  await size();
  await go('Custom');
  await p.getByTitle('Choose dates').click();
  await p.getByLabel('From', { exact: true }).fill('2026-11-16');
  await p.getByLabel('To', { exact: true }).fill('2026-12-11');
  await go('Show dates');
  await go('Report options');
  await p.getByRole('checkbox', { name: 'Studio' }).check();
  await p.getByRole('checkbox', { name: 'Research' }).check();
  await ready();
  await take('report-options');
  await p.keyboard.press('Escape');
  await p.evaluate(() => document.activeElement.blur());
  await show('reports-custom', 1800);
  await size();
  await go('Settings');
  await go('Edit default rounding');
  await take('default-rounding');
  await close();
  await menu('search');
  await p.getByLabel('Search time entries').fill('homepage');
  await p.locator('.search .groupname').getByText('tracked').waitFor();
  await show('search');

  theme = 'light';
  await load();
  await take('timers-light');
  await go('Time entries');
  await show('time-entries-light');
  await go('Timeline');
  await show('day-light');
  await load('week');
  await go('Reports');
  await go('Week');
  await show('reports-light');
  await load();
  await go('Settings');
  await show('settings-light', 2600);
  theme = 'dark';
  await load('crowded');
  await go('Time entries');
  await go('Timeline');
  const grouped = p.locator('.gantt button[aria-label*="time entries"]').first();
  await grouped.click();
  await take('grouped');
  await load('base', true);
  await take('quick');
  await go('Start Planning');
  await take('quick-warning');
  await close();
  await go('Stop all');
  await take('quick-stop');
  await close();
  await load('single', true);
  await take('quick-single');
  await load('idle', true);
  await take('quick-idle');
  await load('empty', true, 285);
  await take('quick-empty');
  assert.deepEqual(errors, []);
} catch (error) {
  await captureFailure('screenshots', app, error);
  throw error;
} finally {
  await clean(home, app);
}

// Real main process and renderer in a disposable app copy. Only the signing
// key, OS side effects and download transport are replaced. No runtime bypass.
import axe from 'axe-core';
import {
  captureAuditFailure,
  checkDateField,
  checkProjectColors,
  checkSwitches,
  checkUndo,
} from './accessibility.mjs';
import { join } from 'node:path';
import { signedOffers } from './update-fixture.mjs';
import assert from 'node:assert/strict';
import {
  launchElectron,
  tempHome,
  clean,
  click,
  discardChanges,
  getState,
  actionTimeout,
  saveWindowCoverage,
} from './desktop-fixture.mjs';

const home = await tempHome();
let app;
try {
  const { dir, bytes, expires, manifest, pastManifest } = await signedOffers(home);
  const env = {
    ...process.env,
    CLOCKSTITCH_DATA_DIR: join(home, 'profile'),
    CLOCKSTITCH_NO_UPDATE_CHECK: '1',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await launchElectron({ env, args: [dir] });
  const p = await app.firstWindow();
  p.setDefaultTimeout(actionTimeout);
  await p.locator('.td').waitFor();
  assert.equal(app.windows().length, 1);
  assert.equal(p.url(), 'app://clockstitch/index.html#main');
  await app.evaluate(
    ({ dialog, shell, clipboard, app }, { manifest, bytes }) => {
      globalThis.calls = [];
      globalThis.fetch = async (url) => {
        globalThis.calls.push(String(url));
        return new Response(url.endsWith('.json') ? manifest : bytes);
      };
      clipboard.writeText = (text) => globalThis.calls.push('copied ' + text.length);
      shell.openPath = async (path) => {
        globalThis.calls.push('opened ' + path.split(/[\\/]/).pop());
        if (path === process.env.CLOCKSTITCH_DATA_DIR) {
          return globalThis.calls.filter((c) => c === 'opened profile').length === 1 ? 'Test refusal' : '';
        }
        return path.endsWith('Backups') ? '' : 'Test stopped before opening.';
      };
      dialog.showMessageBox = async (_, options) => {
        globalThis.calls.push(options.message);
        return { response: 0 };
      };
      app.setPath('temp', app.getPath('userData'));
    },
    { manifest, bytes },
  );
  const calls = () => app.evaluate(() => globalThis.calls);
  const violations = [];
  const audit = async (name, page = p) => {
    if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(axe.source);
    const issues = await page.evaluate(async () => {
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
    if (issues.length) {
      console.log(name, JSON.stringify(issues));
      // The final assertion runs after navigation to about:blank. Capture
      // the first failing view now, and keep auditing the remaining views.
      if (!violations.length) await captureAuditFailure(app, JSON.stringify(issues, null, 2), name);
      violations.push(name);
    }
  };
  const go = (name) => click(p, name);
  await audit('Welcome');
  await go('Create your first project');
  // The first project starts by default. This audit starts it from the list.
  await p.getByRole('checkbox', { name: 'Start timer now', checked: true }).uncheck();
  await p.getByLabel('Project name').fill('Studio');
  await p.getByText('Color and icon', { exact: true }).click();
  for (const swatch of await p.locator('input[name=color]').all()) await swatch.click();
  for (const icon of await p.locator('.iconpicker button').all()) await icon.click();
  await audit('New project');
  await checkProjectColors(p);
  await go('Billing');
  await p.getByLabel('Billable project').check();
  await p.getByRole('combobox', { name: 'Rounding' }).selectOption('up');
  await audit('Project billing');
  await go('Budget');
  await p.getByLabel('Hour budget').check();
  await p.getByLabel('Budget hours').fill('20');
  await audit('Project billing and budgets');
  await go('Reset edits');
  await go('Create project');
  await go('Start Studio');
  await p.getByTitle('Edit Studio time entry').click();
  await p.getByLabel('Note (optional)').fill('Keep this draft');
  await p.keyboard.press('1');
  await p.evaluate(() => window.clockstitch.show('settings'));
  assert.equal(await p.getByLabel('Note (optional)').inputValue(), 'Keep this draft1');
  assert.equal((await getState(p)).entries[0].end, null);
  await p.evaluate(async () =>
    window.clockstitch.dispatch((await window.clockstitch.get()).revision, { kind: 'stop', id: 1 }),
  );
  const stoppedNote = p.getByRole('dialog', { name: 'Timer stopped' }).getByRole('textbox');
  await stoppedNote.waitFor();
  await p
    .getByRole('dialog', { name: 'Timer stopped' })
    .getByRole('alert')
    .filter({ hasText: /while you were editing/ })
    .waitFor();
  assert.ok(await stoppedNote.evaluate((el) => document.activeElement === el));
  await go('Save note');
  await p.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal((await getState(p)).entries[0].note, 'Keep this draft1');
  await go('Start Studio');
  await audit('Timers');
  await p.getByRole('button', { name: 'Timers', exact: true, description: '1 running' }).waitFor();
  await go('Add time');
  await p.getByLabel('Hours', { exact: true }).fill('1.5');
  await go('Set start time');
  await go('Auto start time');
  await audit('Add time');
  await go('Set start time');
  await go('Change day');
  await p.getByRole('button', { name: 'Add note', exact: true }).press('Enter');
  await p.locator('textarea[name=note]:focus').waitFor();
  await discardChanges(p, () => go('Close'));
  const showMini = async () => {
    await p.evaluate(() => window.clockstitch.show('tray'));
    if (app.windows().length < 2) await app.waitForEvent('window', { timeout: actionTimeout });
    const mini = app.windows().find((w) => w !== p);
    await mini.waitForFunction(() => !document.hidden && document.querySelector('.quickrows'), undefined, {
      timeout: actionTimeout,
    });
    await app.evaluate(() => globalThis.firstPaint);
    return mini;
  };
  await app.evaluate(({ app }) => {
    globalThis.miniEvents = [];
    app.on('browser-window-created', (_, w) => {
      w.prependOnceListener('ready-to-show', () => globalThis.miniEvents.push('ready'));
      globalThis.firstPaint = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Mini window never became visible')), 15000);
        w.once('show', () => {
          clearTimeout(timer);
          globalThis.miniEvents.push('show');
          resolve();
        });
      });
    });
  });
  const firstMini = await showMini();
  const order = () => app.evaluate(() => globalThis.miniEvents);
  const handle = await app.browserWindow(firstMini);
  await saveWindowCoverage(app, 'tray');
  await Promise.all([firstMini.waitForEvent('close'), handle.evaluate((w) => w.destroy())]);
  await handle.dispose();
  const mini = await showMini();
  assert.deepEqual(await order(), ['ready', 'show', 'ready', 'show']);
  await audit('Mini timer', mini);
  await mini
    .getByRole('main')
    .getByRole('heading', { level: 1, name: 'Mini timer' })
    .waitFor({ state: 'attached' });
  await mini.getByTitle('Edit Studio', { exact: true }).click();
  await p.getByRole('dialog', { name: 'Edit project' }).waitFor();
  await go('Save');
  await click(await showMini(), 'New project');
  await go('Cancel');
  await click(await showMini(), 'Stop Studio');
  await mini.getByRole('button', { name: 'Start Studio' }).waitFor();
  await click(mini, 'Open Clockstitch');
  await go('View today’s report');
  await p.getByRole('button', { name: 'Day', exact: true, pressed: true }).waitFor();
  assert.ok(await p.getByTitle('Next day', { exact: true }).isDisabled());
  await audit('Reports');
  await go('Week');
  await p.getByTitle('Choose week').click();
  await p.getByTitle('Previous month').click();
  await p.getByTitle('Next month').click();
  await audit('Week picker');
  const week = p.getByRole('button', { pressed: true, description: /today is/ });
  await week.waitFor();
  const numbers = (await week.locator('span').allTextContents()).join(' ');
  await p.getByRole('button', { name: numbers, exact: true, pressed: true }).waitFor();
  await checkDateField(p, 'Jump to month');
  await p.keyboard.press('Escape');
  await click(await showMini(), 'Projects');
  // A single project has nothing to reorder, so it shows no drag handle.
  assert.equal(await p.getByRole('button', { name: 'Move Studio', exact: true }).count(), 0);
  await p.getByTitle('Archive Studio', { exact: true }).click();
  await audit('Archive project');
  await p.getByRole('dialog', { name: 'Archive Studio?' }).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await p.locator('.project .name').filter({ hasText: 'Studio' }).innerText(), 'Studio');
  await p.getByTitle('Edit Studio', { exact: true }).last().click();
  await go('Cancel');
  await go('Archived');
  await go('Active');
  await audit('Projects');
  await go('Time entries');
  await audit('Time entries');
  await checkDateField(p, 'Choose day');
  await go('Timeline');
  const pair = p.getByRole('button', { name: 'Studio · 2 time entries' });
  await pair.click();
  const beforeShortcut = await getState(p);
  assert.equal(beforeShortcut.settings.shortcuts, true);
  await p.keyboard.press('1');
  assert.equal((await getState(p)).revision, beforeShortcut.revision);
  await p
    .getByRole('dialog', { name: 'Choose a time entry' })
    .getByText(/Keep this draft1/)
    .click();
  assert.equal(await p.getByLabel('Note (optional)').inputValue(), 'Keep this draft1');
  await go('Cancel');
  await audit('Timeline');
  await p.getByTitle('Previous day').click();
  await p.getByTitle('Add time for Studio').click();
  await go('Cancel');
  await p.getByTitle('Next day').click();
  await p.getByTitle('Previous day').click();
  await go('View time entries');
  await go('Today');
  await click(await showMini(), 'Reports');
  await p.locator('.reporthead').waitFor();
  await click(await showMini(), 'Settings');
  const installed = await app.evaluate(({ app }) => app.getVersion());
  const currentVersion = p.locator('main .setting').first().locator('.current-version');
  await currentVersion.waitFor();
  assert.equal(await currentVersion.innerText(), installed);
  assert.equal(await p.getByRole('button', { name: 'Open releases' }).count(), 0);
  assert.ok(await currentVersion.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight));
  await p.getByRole('switch', { name: 'Number shortcuts' }).click();
  await p.getByRole('switch', { name: 'Show seconds' }).click();
  await p.locator('.csv-help summary').click();
  await audit('Settings');
  assert.equal(await p.locator('#billing').count(), 0);
  await go('Projects');
  await p.getByTitle('Edit Studio', { exact: true }).last().click();
  await go('Billing');
  await p.getByLabel('Billable project').check();
  await go('Save');
  await p.getByTitle('Edit billing for Studio').waitFor();
  await go('Settings');
  await audit('Settings with billing');
  await go('Edit default rounding');
  await audit('Default rounding');
  await go('Cancel');
  await checkSwitches(p);
  assert.ok(!(await p.locator('main').innerText()).includes(env.CLOCKSTITCH_DATA_DIR));
  await go('Open data folder');
  const refused = p.getByText(/Could not open the data folder/);
  await refused.waitFor();
  await go('Open data folder');
  await refused.waitFor({ state: 'detached' });
  assert.equal((await calls()).filter((c) => c === 'opened profile').length, 2);
  await go('Timers');
  await p.keyboard.press('1');
  assert.equal((await getState(p)).settings.shortcuts, false);
  assert.ok((await getState(p)).entries.every((e) => e.end !== null));
  await go('Settings');
  await go('Integrations');
  const originalSize = p.viewportSize();
  for (const colorScheme of ['light', 'dark']) {
    await p.emulateMedia({ colorScheme });
    await p.waitForFunction(
      (theme) => matchMedia('(prefers-color-scheme: ' + theme + ')').matches,
      colorScheme,
    );
    for (const width of [680, 1056]) {
      await p.setViewportSize({ width, height: 720 });
      await go('Settings');
      await p.getByRole('button', { name: 'What’s new' }).press('Enter');
      await p.locator('main h1:focus').filter({ hasText: 'What’s new' }).waitFor();
      await audit('Release highlights ' + width + ' ' + colorScheme);
      assert(
        await p
          .locator('main,.news,.news-row,.news-feature,.news-copy')
          .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
      );
      assert((await p.locator('.news-feature').count()) <= 2);
      await go('Open Projects');
      await p.getByRole('heading', { name: 'Projects', exact: true }).waitFor();
      await go('Settings');
      await go('What’s new');
      await p.getByRole('button', { name: 'Connect an assistant' }).press('Enter');
      await p.getByLabel('Assistant', { exact: true }).and(p.locator(':focus')).waitFor();
      assert.equal(await p.getByLabel('Permissions', { exact: true }).inputValue(), 'ask');
      await go('Cancel');
      await p.locator('button:focus').filter({ hasText: 'Connect an assistant' }).waitFor();
      await go('Set up backups');
      await p.getByRole('button', { name: 'Choose folder' }).waitFor();
      await go('Back to What’s new');
      await p.locator('button:focus').filter({ hasText: 'Set up backups' }).waitFor();
      await go('Release history');
      await audit('Release history ' + width + ' ' + colorScheme);
      const releaseButton = (name) => p.getByRole('button', { name, exact: true });
      assert(await releaseButton('Newer release').isDisabled());
      const versions = await p.locator('.news-versions button').allTextContents();
      const original = new Map([
        ['0.9.0', 'Track time from chat'],
        ['0.8.0', 'Update on your schedule'],
        ['0.7.0', 'Connect multiple assistants'],
        ['0.6.0', 'Keep a second copy of your backups'],
        ['0.5.0', 'Track several projects at once'],
      ]);
      assert.deepEqual(versions.slice(-original.size), [...original.keys()]);
      assert(versions.length > original.size);
      for (const version of versions) {
        const choice = releaseButton('Version ' + version);
        await choice.press('Enter');
        const title = original.get(version);
        if (title) await p.getByRole('heading', { name: title }).waitFor();
        else await p.locator('.news-row h2, .news-feature h2').first().waitFor();
        if (version === '0.10.0') {
          assert.equal(await p.locator('.news-feature').count(), 2);
          assert.equal(await p.locator('.news-feature button').count(), 0);
          assert.equal(await p.locator('.news-row').count(), 8);
        }
        assert.equal(await choice.getAttribute('aria-pressed'), 'true');
        assert.equal(await p.locator('.news-row :is(button, a)').count(), 0, 'Read-only release ' + version);
        assert.equal(await p.locator('.news-versions [aria-pressed="true"]').count(), 1);
        assert(await p.locator('.news-versions').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        assert(
          await p
            .locator('.news-versions')
            .evaluate(
              (el) =>
                el.nextElementSibling.getBoundingClientRect().top - el.getBoundingClientRect().bottom >= 12,
            ),
          'Releases need space below their tabs',
        );
      }
      assert(await releaseButton('Older release').isDisabled());
      await go('Newer release');
      await p.getByRole('heading', { name: 'Keep a second copy of your backups' }).waitFor();
      await go('Older release');
      await p.getByRole('heading', { name: 'Track several projects at once' }).waitFor();
      await go('Back to What’s new');
      await releaseButton('Connect an assistant').waitFor();
      await releaseButton('Set up backups').waitFor();
      await go('Settings');
      await go('Integrations');
      const start = p.getByRole('button', { name: 'Connect an assistant' });
      await audit('Integrations ' + width + ' ' + colorScheme);
      await start.press('Enter');
      await p.getByLabel('Assistant', { exact: true }).selectOption('grok');
      await p.getByLabel('Permissions', { exact: true }).selectOption('routine');
      await audit('Connect and review ' + width + ' ' + colorScheme);
      assert(
        await p
          .locator('.assistants,.assistant-new,main')
          .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
      );
      await p.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
      await start.and(p.locator(':focus')).waitFor();
      assert.equal((await getState(p)).clients, undefined);
    }
  }
  await p.getByRole('button', { name: 'Connect an assistant' }).press('Enter');
  await p.getByLabel('Assistant', { exact: true }).and(p.locator(':focus')).waitFor();
  await p.getByLabel('Assistant', { exact: true }).selectOption('other');
  await p.getByLabel('Assistant name').fill('Personal assistant');
  await p.getByLabel('Assistant name').press('Enter');
  await go('Copy setup instructions');
  await p.getByText('Advanced setup with MCP').click();
  for (const name of ['Copy test command', 'Copy MCP config'])
    await p.locator('.assistant-help').getByRole('button', { name }).click();
  await audit('Assistant setup');
  await go('Settings');
  await go('What’s new');
  await go('Manage assistants');
  await p.getByLabel('Permissions for Personal assistant').waitFor();
  await go('Back to What’s new');
  await go('Settings');
  await go('Integrations');
  await go('Add assistant');
  await p.getByLabel('Assistant', { exact: true }).selectOption('grok');
  await audit('Choose assistant');
  await go('Connect assistant');
  await p.getByText('Local commands and permissions').click();
  for (const colorScheme of ['light', 'dark']) {
    await p.emulateMedia({ colorScheme });
    await p.waitForFunction(
      (theme) => matchMedia('(prefers-color-scheme: ' + theme + ')').matches,
      colorScheme,
    );
    for (const width of [680, 1056]) {
      await p.setViewportSize({ width, height: 720 });
      assert(
        await p
          .locator('.assistants,.assistant-row,.assistant-help,main')
          .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
        'Assistant controls must fit the available width',
      );
      await audit('Grok Bot setup ' + width + ' ' + colorScheme);
      await go('Set up Personal assistant');
      await p.getByText('Advanced setup with MCP').click();
      await audit('Assistant setup ' + width + ' ' + colorScheme);
      await go('Set up Grok Bot');
      await p.getByText('Local commands and permissions').click();
    }
  }
  if (originalSize) await p.setViewportSize(originalSize);
  await p.emulateMedia({ colorScheme: null });
  await p.getByLabel('Permissions for Personal assistant').selectOption('routine');
  await audit('Routine permission');
  await p.keyboard.press('Escape');
  await go('Disconnect all assistants');
  await go('Disconnect all');
  await go('Back to settings');
  await p.getByRole('button', { name: 'Manage backups' }).press('Enter');
  await p.locator('main h1:focus').filter({ hasText: 'Local backups' }).waitFor();
  await go('Open folder');
  await audit('Backups');
  await p.getByRole('button', { name: 'Back to Settings' }).press('Enter');
  await p.locator('button:focus').filter({ hasText: 'Manage backups' }).waitFor();
  assert.equal((await calls()).filter((c) => c.startsWith('copied ')).length, 3);
  assert.ok((await calls()).includes('opened Backups'));
  await app.evaluate(({ shell }, manifest) => {
    globalThis.validFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(manifest);
    shell.openExternal = async (url) => globalThis.calls.push('release page ' + url);
  }, pastManifest);
  await go('Check for updates');
  await p.getByText(/expired.*GitHub Releases/).waitFor();
  assert.equal(await p.getByRole('button', { name: 'Restart to update' }).count(), 0);
  const size = await p.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await p.setViewportSize({ width: 680, height: 520 });
  await audit('Expired update');
  const offer = p.getByRole('region', { name: 'Clockstitch update' });
  const updateRow = p.locator('main .setting').first();
  assert.ok(
    await updateRow.evaluate((el) => {
      const text = el.querySelector('.stack').getBoundingClientRect();
      const actions = el.querySelector('.update-actions').getBoundingClientRect();
      return text.right <= actions.left && actions.right <= innerWidth && el.scrollWidth <= el.clientWidth;
    }),
  );
  for (const width of [404, 680, 1056]) {
    await p.setViewportSize({ width, height: 520 });
    assert.ok(
      await offer.evaluate((el) => {
        const text = el.querySelector('[role=status]').getBoundingClientRect();
        const button = el.querySelector('button');
        const actions = button.getBoundingClientRect();
        return (
          text.right <= actions.left &&
          actions.right <= innerWidth &&
          button.scrollWidth <= button.clientWidth &&
          el.scrollWidth <= el.clientWidth
        );
      }),
    );
  }
  assert.equal(await offer.getByRole('button', { name: 'Open releases' }).count(), 0);
  await updateRow.getByRole('button', { name: 'Open releases' }).press('Enter');
  await p.setViewportSize(size);
  assert.ok((await calls()).includes('release page https://github.com/clockstitch/clockstitch/releases'));
  await app.evaluate(({ shell, dialog }) => {
    const open = shell.openExternal;
    shell.openExternal = async () => {
      shell.openExternal = open;
      throw Error('Browser unavailable');
    };
    dialog.showErrorBox = (title) => globalThis.calls.push(title);
  });
  await p.evaluate(() => window.clockstitch.updates('releases'));
  assert.ok((await calls()).includes('Could not open GitHub Releases'));
  // Hold the automatic download halfway through. Tracking must stay interactive.
  await app.evaluate(() => {
    globalThis.fetch = async (url) => {
      if (url.endsWith('.json')) return globalThis.validFetch(url);
      const bytes = new Uint8Array(await (await globalThis.validFetch(url)).arrayBuffer());
      const half = Math.floor(bytes.length / 2);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, half));
            globalThis.finishUpdate = () => {
              controller.enqueue(bytes.slice(half));
              controller.close();
            };
          },
        }),
        { headers: { 'content-length': String(bytes.length) } },
      );
    };
  });
  await go('Check for updates');
  await updateRow.getByRole('progressbar', { name: 'Download progress' }).waitFor();
  assert.equal(await offer.count(), 0);
  assert.equal(await updateRow.getByRole('button').count(), 0);
  assert.equal(await p.locator('main').evaluate((el) => el.inert), false);
  await audit('Background download');
  for (const op of ['install', 'check']) {
    assert.equal(
      await p.evaluate(async (op) => (await window.clockstitch.updates(op)).stage, op),
      'downloading',
    );
  }
  await go('Timers');
  await go('Start Studio');
  await p.getByRole('button', { name: 'Stop Studio' }).waitFor();
  assert.equal(await offer.count(), 0);
  await go('Settings');
  await updateRow.getByRole('progressbar').waitFor();
  await app.evaluate(() => globalThis.finishUpdate());
  await offer.getByText('Clockstitch 99.9.9 is ready.').waitFor();
  assert.equal(await updateRow.getByRole('progressbar').count(), 0);
  assert.equal((await getState(p)).entries.filter((e) => e.end === null).length, 1);
  assert.equal(await p.getByRole('button', { name: 'Open releases' }).count(), 0);
  assert.equal(
    await currentVersion.innerText(),
    installed,
    'Settings must show the running version even with an update available.',
  );
  await go('Timers');
  await go('Stop Studio');
  for (const colorScheme of ['light', 'dark']) {
    await p.emulateMedia({ colorScheme });
    for (const width of [404, 680, 1056]) {
      await p.setViewportSize({ width, height: 520 });
      assert.ok(
        await offer.evaluate(
          (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= window.innerHeight,
        ),
      );
      assert.equal(await p.getByRole('button', { name: 'Restart to update' }).count(), 1);
    }
    // Check the settled theme, not an intermediate frame of the button background transition.
    await p.evaluate(async () => {
      const transitions = document.getAnimations().filter((a) => a instanceof CSSTransition);
      await Promise.allSettled(transitions.map((a) => a.finished));
    });
    await audit('Update banner ' + colorScheme);
  }
  await p.setViewportSize(size);
  assert.equal((await calls()).filter((c) => c.startsWith('https')).length, 2);
  await offer.getByRole('button', { name: 'Restart to update' }).press('Enter');
  await offer.getByText(/Only installed copies/).waitFor();
  assert.equal(await p.getByRole('button', { name: 'Open releases' }).count(), 0);
  assert.equal((await calls()).filter((c) => c.startsWith('https')).length, 2);
  assert.ok(
    !(await calls()).some((c) => c.startsWith('Install Clockstitch') || /opened Clockstitch/.test(c)),
  );
  await offer.getByRole('button', { name: 'Retry update' }).waitFor();
  // The signed offer expired while Timers was open. Recovery must stay here
  // even after the main process clears the now-invalid version.
  await app.evaluate((_, expires) => {
    globalThis.realNow = Date.now;
    Date.now = () => expires;
    globalThis.fetch = globalThis.validFetch;
  }, expires);
  await offer.getByRole('button', { name: 'Retry update' }).press('Enter');
  await offer.getByText(/expired.*GitHub Releases/).waitFor();
  assert.equal(await offer.getByRole('button', { name: /Restart to update|Retry update/ }).count(), 0);
  assert.equal(await p.locator('main').evaluate((el) => el.inert), false);
  assert.equal(await p.getByRole('button', { name: 'Open releases' }).count(), 0);
  await go('Settings');
  await updateRow.getByRole('button', { name: 'Open releases' }).press('Enter');
  assert.equal(
    (await calls()).filter((c) => c === 'release page https://github.com/clockstitch/clockstitch/releases')
      .length,
    2,
  );
  await app.evaluate(({ dialog }) => {
    Date.now = globalThis.realNow;
    dialog.showMessageBox = async () => ({ response: 1 });
    globalThis.fetch = globalThis.validFetch;
  });
  await go('Timers');
  // A re-check started on Timers stays in the banner, even in Settings.
  await app.evaluate(() => {
    globalThis.fetch = () =>
      new Promise((_, reject) => {
        globalThis.failCheck = () => reject(Error('offline'));
      });
  });
  await offer.getByRole('button', { name: 'Check for updates' }).press('Enter');
  await offer.getByRole('button', { name: 'Checking…' }).waitFor();
  await go('Settings');
  await currentVersion.waitFor();
  assert.equal(await p.getByRole('button', { name: 'Checking…' }).count(), 1);
  assert.equal(await updateRow.getByRole('button').count(), 0);
  await app.evaluate(() => globalThis.failCheck());
  await offer.getByText(/Could not verify the latest version/).waitFor();
  assert.equal(await p.getByText(/Could not verify the latest version/).count(), 1);
  assert.equal(await p.getByRole('button', { name: 'Check for updates' }).count(), 1);
  assert.equal(await updateRow.getByRole('button').count(), 0);
  await go('Timers');
  await offer.getByText(/Could not verify the latest version/).waitFor();
  await app.evaluate(() => {
    globalThis.fetch = globalThis.validFetch;
  });
  await offer.getByRole('button', { name: 'Check for updates' }).press('Enter');
  await offer.getByRole('button', { name: 'Restart to update' }).waitFor();
  await go('Timers');
  await go('Start Studio');
  await go('New project');
  await p.getByLabel('Project name').fill('Planning');
  await p.getByLabel('Start timer now').check();
  await go('Create project');
  await go('Run both');
  await p.getByRole('button', { name: 'Timers', exact: true, description: '2 running' }).waitFor();
  await audit('Parallel timers');
  await showMini();
  const stopAll = mini.getByRole('button', { name: 'Stop all', exact: true });
  const confirmation = mini.getByRole('dialog', { name: 'Stop all timers?' });
  await stopAll.press('Enter');
  await confirmation.waitFor();
  await mini.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'detached' });
  assert.ok(await stopAll.evaluate((el) => el === document.activeElement));
  await stopAll.press('Enter');
  await confirmation.getByRole('button', { name: 'Stop all' }).press('Enter');
  await confirmation.waitFor({ state: 'detached' });
  const idle = mini.getByText('No timers running', { exact: true });
  await idle.waitFor();
  assert.ok(
    await idle.evaluate((el) => {
      const style = getComputedStyle(el);
      return (
        el.matches(':focus-visible') &&
        style.clipPath === 'none' &&
        style.outlineStyle !== 'none' &&
        parseFloat(style.outlineWidth) > 0
      );
    }),
    'Stopping all timers must leave keyboard focus on the visible idle status',
  );
  await mini.keyboard.press('Tab');
  assert.ok(
    await mini.getByTitle('Edit Studio', { exact: true }).evaluate((el) => el === document.activeElement),
  );
  await p.getByRole('button', { name: 'Start Studio' }).waitFor();
  // An old week that failed in the list needs its own fetch in Add time.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('history');
    let reads = 0;
    ipcMain.handle('history', (_, week) => {
      if (!reads++) throw Error('Transient history error');
      return [{ id: 1001, projectId: 1, start: week, end: week + 7 * 86400000, note: '' }];
    });
  });
  // Clicking the background page through Playwright can leave the mini
  // timer focused on Edit Studio while we send Enter to Previous day.
  await click(mini, 'Time entries');
  await p.getByRole('heading', { name: 'Time entries' }).waitFor();
  const panel = await app.browserWindow(mini);
  const miniVisible = await panel.evaluate((w) => w.isVisible());
  await panel.dispose();
  assert.equal(miniVisible, false, 'Mini timer must hide before history navigation');
  const previousDay = p.getByTitle('Previous day');
  for (let n = 0; n < 16; n++) {
    await previousDay.press('Enter');
    if (await p.locator('.history-status').innerText()) break;
  }
  await p.getByText(/Could not load this week/).waitFor();
  assert.ok(await previousDay.evaluate((el) => el === document.activeElement));
  await go('Add time');
  await p.getByRole('dialog', { name: 'Add time' }).getByRole('combobox').selectOption('1');
  await p.getByLabel('Hours', { exact: true }).fill('1');
  await p.getByText(/No free time fits/).waitFor();
  await discardChanges(p);
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('history');
    globalThis.reads = 0;
    ipcMain.handle('history', () => {
      if (++globalThis.reads === 1) throw Error('History changed');
      return [];
    });
  });
  for (let n = 0; n < 7; n++) await previousDay.press('Enter');
  await p.getByText('No entries this day').waitFor();
  assert.equal(await app.evaluate(() => globalThis.reads), 2);
  assert.ok(await previousDay.evaluate((el) => el === document.activeElement));
  await go('Timeline');
  const nextDay = p.getByTitle('Next day');
  await nextDay.press('Enter');
  await p.locator('.day .axis').waitFor();
  assert.ok(await nextDay.evaluate((el) => el === document.activeElement));
  await checkUndo(p, audit);
  // Keep the real renderer and preload. Stub startup and delayed replies without changing OS login items.
  const setup = await p.evaluate(() => window.clockstitch.setup());
  const win = await app.browserWindow(p);
  // A scheduled backup can finish while the list is pending. Defer its
  // notifications so only the test's warning can supersede that reply.
  const resumeBackups = await win.evaluateHandle(({ webContents }) => {
    const send = webContents.send;
    const pending = [];
    webContents.send = function (channel, ...args) {
      if (channel === 'backups') pending.push(args);
      else return send.call(this, channel, ...args);
    };
    return () => {
      webContents.send = send;
      for (const args of pending) webContents.send('backups', ...args);
    };
  });
  await app.evaluate(({ ipcMain }, setup) => {
    for (const channel of ['setup', 'login', 'transfer', 'backup']) ipcMain.removeHandler(channel);
    ipcMain.handle('setup', () => ({ ...setup, installed: true, login: false, existingProfile: true }));
    ipcMain.handle('login', (_, on) => on);
    ipcMain.handle(
      'transfer',
      () =>
        new Promise((resolve) => {
          globalThis.finishTransfer = () => resolve({ counts: { projects: 1, sessions: 2, skipped: 0 } });
        }),
    );
    ipcMain.handle(
      'backup',
      (event) =>
        new Promise((resolve) => {
          globalThis.finishList = () => resolve({ status: { items: [], warning: '' } });
          // Send directly to the requesting frame while worker updates are queued.
          event.senderFrame.send('backups', { items: [], warning: 'Newer backup warning' });
        }),
    );
  }, setup);
  await saveWindowCoverage(app, 'main');
  await p.evaluate(() => localStorage.removeItem('clockstitch.highlights.seen'));
  await p.reload();
  const warning = p.getByTitle(/Settings · Newer backup warning/);
  await warning.waitFor();
  assert.equal(await warning.locator('.news-dot').count(), 0);
  await app.evaluate(() => globalThis.finishList());
  await go('Settings');
  await p.getByRole('button', { name: 'What’s new', description: 'New release highlights' }).waitFor();
  const login = p.getByRole('switch', { name: 'Open at login' });
  await login.click();
  await p.getByRole('switch', { name: 'Open at login', checked: true }).waitFor();
  await go('Import CSV');
  await go('Timers');
  await go('Settings');
  assert.ok(await login.isChecked());
  assert.ok(await p.getByRole('button', { name: 'Import CSV', exact: true }).isDisabled());
  await go('Timers');
  await app.evaluate(() => globalThis.finishTransfer());
  await go('Settings');
  await p.getByText('Imported 1 project and 2 entries.').waitFor();
  await go('Manage backups');
  await p.getByText('Newer backup warning').waitFor();
  // Exercise the same ordering even if the 30-second check hasn't fired.
  await win.evaluate((w) => w.webContents.send('backups', { items: [], warning: '' }));
  await app.evaluate(() => globalThis.finishList());
  await p.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.ok(await p.getByText('Newer backup warning').isVisible());
  assert.ok(await warning.isVisible());
  // Once delivered, the later status must clear the warning in both views.
  await resumeBackups.evaluate((resume) => resume());
  await resumeBackups.dispose();
  await p.getByText('Automatic backups are on').waitFor();
  await p.getByTitle('Settings · New release highlights').waitFor();
  await saveWindowCoverage(app);
  // Electron can finish navigation before Playwright switches to the new document.
  await win.evaluate((w) => w.loadURL('about:blank'));
  await p.waitForURL('about:blank', { timeout: actionTimeout });
  await assert.rejects(
    p.evaluate(() => window.clockstitch.get()),
    /Invalid sender/,
  );
  await win.dispose();
  assert.deepEqual(violations, []);
  console.log(
    'Navigation, controls, focus, stopped draft, signed update, rejected IPC sender and axe checks passed.',
  );
} catch (error) {
  await captureAuditFailure(app, error);
  throw error;
} finally {
  await clean(home, app);
}

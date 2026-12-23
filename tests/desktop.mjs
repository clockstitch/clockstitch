import {
  launchElectron,
  discardChanges,
  tempHome,
  backgroundTests,
  desktopWindows,
  captureFailure,
  actionTimeout,
  saveWindowCoverage,
  dialogsClosed,
} from './desktop-fixture.mjs';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';

const home = await tempHome();
const drive = await mkdtemp(join(tmpdir(), 'clockstitch-drive-'));
const env = { ...process.env, CLOCKSTITCH_DATA_DIR: home, CLOCKSTITCH_NO_UPDATE_CHECK: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const executablePath = process.argv[2] ? resolve(process.argv[2]) : undefined;
const background = backgroundTests({ executablePath });
const launch = () =>
  launchElectron({ executablePath, env, args: executablePath ? [] : ['.'], timeout: 18000 });
let app, page, tray, client;
const errors = [];
const captures = resolve('.cache/screens');
await mkdir(captures, { recursive: true });
async function open() {
  app = await launch();
  app.on('console', (msg) => {
    if (msg.type() === 'error') console.error(msg.text().slice(0, 240));
  });
  ({ main: page, tray } = await desktopWindows(app));
  for (const w of [page, tray]) {
    // Test Electron's appearance instead of Playwright's default light emulation.
    await w.emulateMedia({ colorScheme: null });
    w.on('pageerror', (e) => errors.push(e));
    w.on('crash', () => console.error('Renderer crashed', w.url()));
    w.setDefaultTimeout(actionTimeout);
    await w
      .locator('.td')
      .waitFor({ state: 'attached' })
      .catch((e) => {
        // Do not issue another page command that can mask the original failure.
        console.error('Renderer did not become ready', w.url(), errors);
        throw e;
      });
  }
}
const snap = async (name, w = page) => {
  await w.mouse.move(5, 5);
  // Capture the native window surface once it is visible. A renderer can
  // attach before the window has actually been presented on Intel Macs.
  await w.waitForFunction(() => !document.hidden && document.fonts.status === 'loaded');
  const win = await app.browserWindow(w);
  let timer;
  try {
    const png = await Promise.race([
      win.evaluate(async (win) => {
        const shot = await win.capturePage();
        if (shot.isEmpty()) throw Error('Empty window capture');
        return shot.toPNG({ scaleFactor: 1 }).toString('base64');
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Window capture timed out: ' + name)), actionTimeout);
      }),
    ]);
    await writeFile(join(captures, name + '.png'), Buffer.from(png, 'base64'));
  } finally {
    clearTimeout(timer);
    await win.dispose();
  }
};
const button = (name, w = page) => w.getByRole('button', { name, exact: true });
const click = (name, w = page) => button(name, w).click();
const wait = (name, w = page) => w.getByText(name, { exact: true }).first().waitFor();
const data = () => page.evaluate(() => window.clockstitch.get());
async function checkTimerLayout(view) {
  const buttons = await view.locator('button.action').evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        visible:
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left >= 0 &&
          rect.right <= innerWidth &&
          node.scrollWidth <= node.clientWidth + 1,
      };
    }),
  );
  assert.equal(buttons.length, 5);
  buttons.forEach((button, i) => {
    assert.ok(button.visible, 'Timer control clipped');
    assert.ok(Math.abs(button.right - buttons[0].right) <= 1, 'Timer buttons misaligned');
    if (i > 0) assert.ok(button.top >= buttons[i - 1].bottom, 'Timer controls overlap');
  });
}
const openMini = () =>
  app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()
      .items.flatMap((item) => item.submenu?.items || [])
      .find((i) => i.label === 'Mini timer');
    if (!item) throw Error('Missing Mini timer menu item');
    item.click();
  });
const waitForState = async (select, expected) => {
  const deadline = Date.now() + actionTimeout;
  let actual = select(await data());
  while (actual !== expected && Date.now() < deadline) {
    await page.waitForTimeout(40);
    actual = select(await data());
  }
  assert.equal(
    actual,
    expected,
    'Unexpected state. Alerts: ' + (await page.getByRole('alert').allTextContents()).join(' '),
  );
};
const count = (n) => waitForState((s) => s.entries.filter((e) => e.end === null).length, n);
const make = async (name, start = false) => {
  await click((await data()).projects.length ? 'New project' : 'Create your first project');
  await page.getByLabel('Project name').fill(name);
  if (start) await page.getByLabel('Start timer now').check();
  await click('Create project');
};
try {
  await open();
  await snap('welcome');
  const sidebar = page.locator('header.navigation');
  assert.deepEqual(await sidebar.locator('nav button span').allTextContents(), [
    'Timers',
    'Time entries',
    'Projects',
    'Reports',
    'Settings',
  ]);
  const currentPage = async (name) => {
    const button = sidebar.getByRole('button', { name, exact: true });
    assert.equal(await sidebar.locator('[aria-current="page"]').count(), 1);
    assert.equal(await button.getAttribute('aria-current'), 'page');
  };
  await currentPage('Timers');
  const newsKey = 'clockstitch.highlights.seen';
  assert.equal(await sidebar.locator('.news-dot').count(), 0, 'Fresh profiles start without a badge');
  const initialNews = await page.evaluate((key) => localStorage.getItem(key), newsKey);
  assert.match(initialNews, /^\d+\.\d+\.\d+$/, 'Only published versions advance the unread marker');
  assert.equal(await sidebar.getByRole('group', { name: 'Appearance' }).count(), 0);
  await click('Settings');
  const version = page.locator('main .setting').first().locator('.current-version');
  await version.waitFor();
  assert.equal(await version.innerText(), await app.evaluate(({ app }) => app.getVersion()));
  const appearance = page.getByRole('group', { name: 'Appearance' });
  const theme = async (name) => {
    await appearance.getByRole('button', { name, exact: true }).click();
    await appearance.getByRole('button', { name, exact: true, pressed: true }).waitFor();
    if (name !== 'System')
      for (const w of [page, tray]) {
        await w.waitForFunction(
          (dark) => matchMedia('(prefers-color-scheme: dark)').matches === dark,
          name === 'Dark',
          { polling: 50 },
        );
      }
  };
  await theme('Light');
  await theme('Dark');
  await theme('System');
  await theme('Dark');
  await click('Timers');
  await click('Import CSV or restore a backup');
  await button('Import CSV').waitFor();
  await button('Manage backups').waitFor();
  await click('Time entries');
  assert.equal(await button('Add time').count(), 0);
  await click('New project');
  assert.equal(await page.getByLabel('Project name').evaluate((el) => document.activeElement === el), true);
  const projectDialog = page.getByRole('dialog', { name: 'New project' });
  await projectDialog.locator('summary').filter({ hasText: 'Color and icon' }).click();
  assert.equal(await page.getByLabel('Pin to top').count(), 0);
  await snap('new-project');
  await page.keyboard.press('Escape');
  await click('Timers');
  await make('Coverling', true);
  await count(1);
  await make('Mat Draft', true);
  await wait('Time is still running');
  await snap('warning');
  assert.equal((await data()).projects.length, 1);
  await page
    .getByRole('dialog', { name: 'Time is still running' })
    .getByRole('button', { name: 'Cancel' })
    .click();
  await click('Create project');
  await click('Run both');
  await count(2);
  await make('Eudoxus');
  await wait('Eudoxus');
  await make('Homelab');
  await wait('Homelab');
  await make('Admin');
  await wait('Admin');
  // Seed elapsed sessions through the same store API as the entry editor.
  await page.evaluate(async () => {
    const state = await window.clockstitch.get();
    const base = Math.min(...state.entries.map((e) => e.start));
    const unit = Math.max(1, Math.min(60000, Math.floor((base - new Date(base).setHours(0, 0, 0, 0)) / 248)));
    for (const [projectId, offset, minutes] of [
      [1, 247, 82],
      [2, 181, 94],
      [3, 170, 65],
      [4, 83, 35],
      [1, 68, 43],
    ]) {
      const start = base - offset * unit;
      const before = await window.clockstitch.get();
      const result = await window.clockstitch.dispatch(before.revision, {
        kind: 'save',
        projectId,
        start,
        end: start + unit * minutes,
        note: 'Earlier session',
      });
      if (result.error) throw Error(result.error);
    }
  });
  // Seeding bypasses the UI. Wait until React has applied the last committed
  // revision before invoking the keyboard shortcut against the new state.
  await page.locator(`.td[data-revision="${(await data()).revision}"]`).waitFor();
  if (!background) await page.bringToFront();
  await page.keyboard.press('3');
  await wait('Time is still running');
  await click('Run all together');
  await count(3);
  await snap('timers');
  await checkTimerLayout(page);
  await openMini();
  await wait('3 running', tray);
  await snap('quick', tray);
  assert.deepEqual(await tray.locator('nav button').allTextContents(), [
    'Time entries',
    'Projects',
    'Reports',
    'Settings',
  ]);
  const trayWindow = await app.browserWindow(tray);
  const visible = () => trayWindow.evaluate((w) => w.isVisible());
  assert.equal(await visible(), true);
  if (background) {
    // Both windows have now requested focus through the real app code.
    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({
        focused: w.isFocused(),
        focusable: w.isFocusable(),
        opacity: w.getOpacity(),
      })),
    );
    assert.equal(windows.length, 2);
    for (const win of windows) assert.deepEqual(win, { focused: false, focusable: false, opacity: 0 });
  }
  await click('Hide mini timer', tray);
  for (let i = 0; i < 400 && (await visible()); i++) await page.waitForTimeout(25);
  assert.equal(await visible(), false);
  await count(3);
  await openMini();
  for (let i = 0; i < 400 && !(await visible()); i++) await page.waitForTimeout(25);
  assert.equal(await visible(), true);
  await tray.keyboard.press('Escape');
  for (let i = 0; i < 400 && (await visible()); i++) await page.waitForTimeout(25);
  assert.equal(await visible(), false);
  await openMini();
  await trayWindow.dispose();
  await wait('3 running', tray);
  await checkTimerLayout(tray);
  await click('Start Admin', tray);
  await wait('Time is still running', tray);
  await snap('quick-warning', tray);
  await click('Cancel', tray);
  await count(3);
  await click('Start Admin', tray);
  await click('Stop all & switch', tray);
  await count(1);
  await click('Time entries', tray);
  await click('Timeline');
  await page.locator('.gantt').waitFor();
  await click('Start Mat Draft');
  await click('Run both');
  await count(2);
  await snap('day');
  await currentPage('Time entries');
  await click('List');
  await page.getByTitle('Edit Admin time entry').first().click();
  await page.getByLabel('Note (optional)').fill('Private details');
  await click('Save');
  await wait('Private details');
  await click('Reports');
  await click('Week');
  await snap('reports');
  const weekly = async (firstDay) => {
    await page.locator('.reporthead').waitFor();
    assert.equal(await button('Week').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('input[type=date]').count(), 0);
    const expected = await page.evaluate((start) => {
      const day = new Date(start + 'T12:00');
      const label = () =>
        day.toLocaleDateString(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          year: day.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
        });
      const first = new Date(day);
      const from = label();
      day.setDate(day.getDate() + 6);
      const year = new Date().getFullYear();
      const compact = new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: first.getFullYear() === year && day.getFullYear() === year ? undefined : 'numeric',
      }).formatRange(first, day);
      return { full: from + ' – ' + label(), compact };
    }, firstDay);
    const week = page.getByTitle('Choose week');
    assert.equal(await week.getAttribute('aria-description'), expected.full);
    assert.equal(await week.textContent(), expected.compact);
    const chart = page.getByRole('region', { name: 'Compare days' });
    const bars = chart.locator('.trend-plot button');
    await bars.first().waitFor();
    assert.equal(await bars.count(), 7);
    assert.ok((await bars.first().getAttribute('title')).startsWith(expected.full.split(' – ')[0]));
    assert.equal(await chart.getByRole('group', { name: 'Weekly metric' }).count(), 0);
  };
  await page.getByTitle('Choose week').click();
  await page.getByLabel('Jump to month').fill('2024-12');
  await page.locator('.weekrow').nth(1).click();
  await weekly('2024-12-02');
  await page.getByTitle('Previous week').click();
  await weekly('2024-11-25');
  await page.getByTitle('Next week').click();
  await weekly('2024-12-02');
  await page.getByTitle('Choose week').click();
  await page.locator('.weekrow').last().click();
  await weekly('2024-12-30');
  await page.getByTitle('Next week').click();
  await weekly('2025-01-06');
  await click('Day');
  await page.getByTitle('Previous day').click();
  assert.equal(await page.getByLabel('Choose day').inputValue(), '2025-01-05');
  await click('Week');
  await weekly('2024-12-30');
  await click('This week');
  await page.locator('.reporthead').waitFor();
  assert.ok(await page.getByTitle('Next week').isDisabled());
  const weekBars = page.locator('.week-chart .trend-plot button');
  const todayBar = weekBars.and(page.locator('[aria-current=date]'));
  await todayBar.waitFor();
  assert.ok(
    await weekBars.evaluateAll((nodes) => {
      const index = nodes.findIndex((node) => node.hasAttribute('aria-current'));
      return nodes.every((node, i) => node.disabled === i > index);
    }),
  );
  // Time-only reports have the same style switch and day drill-down, with
  // no billing controls and no future points added to the line.
  const graphStyle = page.getByRole('group', { name: 'Graph style' });
  await graphStyle.getByRole('button', { name: 'Bars', pressed: true }).waitFor();
  await click('Lines');
  const line = page.locator('.week-chart .trend-plot > svg > path');
  const plottedDays = await weekBars.evaluateAll((days) => days.filter((day) => !day.disabled).length);
  assert.equal((await line.getAttribute('d')).match(/[ML]/g)?.length, plottedDays);
  await todayBar.click();
  await page.getByRole('button', { name: 'Day', exact: true, pressed: true }).waitFor();
  assert.equal(await page.locator('.week-chart').count(), 0);
  await click('Week');
  await graphStyle.getByRole('button', { name: 'Lines', pressed: true }).waitFor();
  await click('Bars');
  await click('Settings');
  const sunday = (checked) => page.getByRole('switch', { name: 'Start weeks on Sunday', checked });
  await sunday(false).click();
  await sunday(true).waitFor();
  await click('Reports');
  await page.getByTitle('Choose week').click();
  assert.equal(await page.locator('.weekdays span').first().textContent(), 'Sun');
  await page.getByLabel('Jump to month').fill('2024-12');
  await page.locator('.weekrow').first().click();
  await weekly('2024-12-01');
  await page.getByTitle('Next week').click();
  await weekly('2024-12-08');
  await click('This week');
  await click('Settings');
  await sunday(true).click();
  await sunday(false).waitFor();
  console.log('Main, shortcuts, creation, tray, timeline, time entries and reports OK');
  await click('Settings');
  await click('Integrations');
  const descriptor = join(home, 'local-access.json');
  const off = async () => {
    assert.equal((await data()).clients, undefined);
    assert.equal(existsSync(descriptor), false);
  };
  const selector = () => page.getByLabel('Assistant', { exact: true });
  const initialAccess = () => page.getByLabel('Permissions', { exact: true });
  const copied = () => app.evaluate(() => globalThis.setupCopy);
  const configure = async (name, access = 'ask') => {
    // Only capture this temporary app's clipboard output, including after restart.
    await app.evaluate(({ clipboard }) => {
      clipboard.writeText = (text) => {
        globalThis.setupCopy = text;
      };
    });
    await click('Connect an assistant');
    await selector().selectOption('other');
    await page.getByLabel('Assistant name').fill(name);
    assert.equal(await initialAccess().inputValue(), 'ask');
    await initialAccess().selectOption(access);
    await click('Connect assistant');
    await waitForState((s) => s.clients?.[0]?.access, access);
    await page.getByText('Advanced setup with MCP').click();
    await click('Copy MCP config');
    const server = JSON.parse(await copied()).mcpServers.clockstitch;
    assert.ok(server.env.CLOCKSTITCH_PROFILE);
    return server;
  };
  await off();
  assert.equal((await page.evaluate(() => window.clockstitch.setup())).mcp, undefined);
  await assert.rejects(
    page.evaluate(() => window.clockstitch.copy('mcp')),
    /connected assistant/,
  );
  await click('Connect an assistant');
  await selector().selectOption('grok');
  await initialAccess().selectOption('routine');
  await off();
  await click('Cancel');
  await off();
  let config = await configure('Local assistant', 'read');
  await page.getByText('Can’t connect?').click();
  await click('Test local helper');
  await wait('The local helper is working. Ask your assistant to check the connection.');
  assert.equal((await data()).clients[0].connected, false);
  const helper = async (...args) => {
    const result = await promisify(execFile)(config.command, [config.args[0], ...args], {
      env: { ...env, ...config.env },
      timeout: 8000,
    });
    return JSON.parse(result.stdout);
  };
  const unpaired = { ...env, ...config.env };
  delete unpaired.CLOCKSTITCH_PROFILE;
  await assert.rejects(
    promisify(execFile)(config.command, [config.args[0], 'status'], { env: unpaired, timeout: 8000 }),
    /Connect an assistant/,
  );
  assert.equal((await data()).clients[0].connected, false);
  await snap('connector');
  const status = await helper('status');
  assert.equal(status.running.length, 2);
  if (process.platform === 'darwin') {
    const cli = join(config.args[0], '..', 'clockstitch');
    assert.equal(
      JSON.parse(
        (await promisify(execFile)(cli, ['--profile', config.env.CLOCKSTITCH_PROFILE, 'projects'], { env }))
          .stdout,
      ).projects.length,
      5,
    );
  }
  client = new Client({ name: 'clockstitch-desktop-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ ...config, env: { ...env, ...config.env }, stderr: 'pipe' });
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
    'add_time',
    'create_project',
    'delete_time',
    'edit_time',
    'export_csv',
    'get_context',
    'import_csv',
    'list_entries',
    'list_projects',
    'project_budgets',
    'running_timers',
    'start_timer',
    'stop_timer',
    'time_report',
  ]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const read = await call('running_timers');
  assert.equal(JSON.parse(read.content[0].text).running.length, 2);
  const report = (await call('time_report', { period: 'today' })).content[0].text;
  assert(!report.includes('Private details'));
  assert(JSON.parse(report).projectMs >= JSON.parse(report).elapsedMs);
  const context = (await call('get_context')).structuredContent;
  assert.equal(context.access, 'read');
  const range = { from: context.today, to: context.today };
  const listed = await call('list_entries', range);
  assert.ok(listed.structuredContent.entries.some((e) => e.running));
  assert.ok(!listed.content[0].text.includes('Private details'));
  assert.deepEqual((await helper('entries', range.from, range.to)).truncated, false);
  assert.equal((await call('start_timer', { projectId: 1 })).isError, true);
  await page.getByLabel('Permissions for Local assistant').selectOption('ask');
  await waitForState((s) => s.clients[0].access, 'ask');
  // An obsolete setup must fail even alongside a valid profile.
  for (const args of [['check'], ['--connection', 'retired', 'check'], ['--connection=retired', 'check']]) {
    const legacy = args.length === 1 ? { CLOCKSTITCH_CONNECTION: 'retired' } : {};
    await assert.rejects(
      promisify(execFile)(config.command, [config.args[0], ...args], {
        env: { ...env, ...config.env, ...legacy },
        timeout: 8000,
      }),
      (error) => /copy fresh setup instructions/i.test(error.stderr) && !error.stderr.includes('retired'),
    );
  }
  await click('Projects');
  await click('New project');
  await page.getByLabel('Project name').fill('Unsaved project');
  if (process.platform === 'win32') {
    assert.equal(existsSync(join(config.args[0], '..', 'clockstitch.cmd')), false);
    const invoke = (args) =>
      promisify(execFile)(
        config.command,
        [config.args[0], '--profile', config.env.CLOCKSTITCH_PROFILE, ...args],
        {
          env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
          timeout: 10000,
        },
      );
    const projects = JSON.parse((await invoke(['projects'])).stdout);
    assert.equal(projects.projects.length, 5);
    const creating = invoke(['create', 'Wrapper Project']).then(
      () => false,
      () => true,
    );
    await page.getByRole('dialog').filter({ hasText: 'Wrapper Project' }).waitFor();
    await click('Deny');
    assert.equal(await creating, true);
    assert.equal((await data()).projects.length, 5);
  }
  // The reply can arrive before the window closes the dialog. The next step must
  // not answer the old one, since the app refuses an outdated answer.
  const answered = (text) =>
    page.getByRole('dialog').filter({ hasText: text }).waitFor({ state: 'detached' });
  const deniedByButton = call('stop_timer', { projectId: 2 });
  await wait('Timer request');
  // Recorded by the windowless preload instead of reaching the desktop.
  const notices = await app.evaluate(() =>
    globalThis.background?.notices.map(({ title, actions }) => ({ title, actions: actions?.length ?? 0 })),
  );
  if (notices) {
    assert.match(notices.at(-1).title, /^Local assistant wants to stop the timer for /);
    assert.equal(notices.at(-1).actions, 0);
  }
  await click('Deny');
  assert((await deniedByButton).isError);
  await answered('Timer request');
  assert.equal(await page.getByLabel('Project name').inputValue(), 'Unsaved project');
  const deniedWhileEditing = call('stop_timer', { projectId: 2 });
  await wait('Timer request');
  await page.evaluate(() => window.clockstitch.show('tray'));
  await page.keyboard.press('Escape');
  assert((await deniedWhileEditing).isError);
  await answered('Timer request');
  assert.equal(await page.getByLabel('Project name').inputValue(), 'Unsaved project');
  await discardChanges(page);
  await click('Settings');
  await click('Integrations');
  const rejected = call('start_timer', { projectId: 1 });
  await wait('Time is still running');
  await snap('permission');
  await click('Deny');
  assert((await rejected).isError);
  await answered('Time is still running');
  await count(2);
  const allowed = call('start_timer', { projectId: 1 });
  await wait('Time is still running');
  await click('Run all together');
  assert(!(await allowed).isError);
  await answered('Time is still running');
  await count(3);
  const stopping = helper('stop', '1');
  await wait('Timer request');
  await click('Allow once');
  assert.equal((await stopping).running, false);
  await count(2);
  await page.getByTitle('Disconnect Local assistant').click();
  await click('Disconnect');
  await waitForState((s) => !!s.clients, false);
  await off();
  await assert.rejects(helper('status'), /revoked/);
  // Run the actual pasted command, including the installed PowerShell path.
  await click('Connect an assistant');
  await selector().selectOption('grok');
  assert.equal(await page.getByLabel('Assistant name').inputValue(), 'Grok Bot');
  await click('Connect assistant');
  await click('Copy Grok Bot setup');
  const setupMessage = await copied();
  const checkCommand = setupMessage.split('\n')[1];
  const profile = checkCommand.match(/--profile ([a-f0-9]{32}) check$/)?.[1];
  assert.ok(profile);
  const grokCode = await readFile(join(home, 'helper-' + profile + '.key'), 'utf8');
  assert.ok(!setupMessage.includes(grokCode) && !JSON.stringify(await data()).includes(grokCode));
  const localCommand = async (args) => {
    const command = checkCommand.replace(/ check$/, ' ' + args);
    const windows = process.platform === 'win32';
    const shell = windows ? 'powershell.exe' : '/bin/sh';
    const flags = windows ? ['-NoProfile', '-NonInteractive', '-Command'] : ['-c'];
    const result = await promisify(execFile)(shell, [...flags, command], { env, timeout: 10000 });
    return JSON.parse(result.stdout);
  };
  const checked = await localCommand('check');
  assert.equal(checked.access, 'ask');
  assert.equal(checked.connected, true);
  assert.equal(checked.projects, undefined);
  await wait('Connected this session');
  await click('Copy skill instructions');
  const skill = await copied();
  assert.ok(skill.includes('private skill') && skill.includes('add_time'));
  assert.ok(
    !skill.includes(grokCode) &&
      !skill.includes(profile) &&
      !skill.includes(home) &&
      !skill.includes('--connection'),
  );
  await click('Add assistant');
  await selector().selectOption('grok');
  assert.equal(await page.getByLabel('Assistant name').inputValue(), 'Grok Bot 2');
  await click('Cancel');
  const project = (await localCommand('projects')).projects[0];
  await page.getByLabel('Permissions for Grok Bot').selectOption('routine');
  await click('Allow routine changes');
  await waitForState((s) => s.clients[0].access, 'routine');
  const localDate = (daysAgo) => {
    const d = new Date(Date.now() - daysAgo * 86400000);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  };
  const reported = await localCommand('report ' + localDate(2) + ' ' + localDate(2));
  const recorded = await localCommand(
    'add ' + project.id + ' ' + localDate(2) + ' 30 grokTest1 --note "Fixed login, then tests."',
  );
  assert.equal(Date.parse(recorded.end) - Date.parse(recorded.start), 30 * 60000);
  const saved = (await data()).entries.find((entry) => entry.id === recorded.entryId);
  assert.equal(saved.note, 'Fixed login, then tests.');
  const after = await localCommand('report ' + localDate(2) + ' ' + localDate(2));
  assert.equal(after.projectMs - reported.projectMs, 30 * 60000);
  assert.ok(Array.isArray((await localCommand('budgets')).budgets));
  assert.equal((await data()).activity[0].source, 'Grok Bot');
  await click('Recent activity');
  await page
    .getByRole('button', { name: /Undo Added/ })
    .first()
    .click();
  await wait('Undone');
  await click('Assistants');
  await page.getByTitle('Disconnect Grok Bot').click();
  await click('Disconnect');
  await waitForState((s) => s.clients?.length ?? 0, 0);
  await assert.rejects(localCommand('check'), /revoked/);
  console.log('Grok Bot desktop setup command, private skill, 30-minute entry, undo and disconnect OK');
  await off();
  await click('Connect an assistant');
  await page.getByLabel('Assistant name').fill('Work assistant');
  await click('Connect assistant');
  await click('Copy setup instructions');
  const instructions = await copied();
  const workProfile = instructions.match(/--profile ([a-f0-9]{32}) status/)?.[1];
  assert.ok(workProfile);
  const code = await readFile(join(home, 'helper-' + workProfile + '.key'), 'utf8');
  assert.ok(/^[a-f0-9]{64}$/.test(code) && !instructions.includes(code));
  assert(!JSON.stringify(await data()).includes(code));
  const paired = (...args) => helper('--profile', workProfile, ...args);
  await paired('status');
  await wait('Connected this session');
  const access = page.getByLabel('Permissions for Work assistant');
  assert.equal(await access.inputValue(), 'ask');
  await access.selectOption('routine');
  await click('Allow routine changes');
  await waitForState((s) => s.clients[0].access, 'routine');
  const runningProject = status.running[0];
  await paired('stop', String(runningProject.id));
  await count(1);
  await click('Recent activity');
  const undoStop = 'Undo Stopped timer for ' + runningProject.name;
  await click(undoStop);
  await wait('Resume with overlap?');
  assert.ok(await button('Cancel').evaluate((el) => el === document.activeElement));
  await page.keyboard.press('Escape');
  await count(1);
  await click(undoStop);
  await click('Run together');
  await count(2);
  await click('Assistants');
  await click('Add assistant');
  await page.getByLabel('Assistant name').fill('Review assistant');
  await click('Connect assistant');
  await page.getByLabel('Permissions for Review assistant').selectOption('read');
  await waitForState((s) => s.clients[1].access, 'read');
  await page.getByText('Advanced setup with MCP').click();
  await page.locator('.assistant-help').getByRole('button', { name: 'Copy MCP config' }).click();
  const secondConfig = JSON.parse(await copied()).mcpServers.clockstitch;
  assert.ok(secondConfig.env.CLOCKSTITCH_PROFILE && secondConfig.env.CLOCKSTITCH_PROFILE !== workProfile);
  assert.ok(!JSON.stringify(secondConfig).includes(code));
  assert.equal(secondConfig.env.CLOCKSTITCH_CONNECTION, undefined);
  const second = new Client({ name: 'clockstitch-connection-test', version: '1.0.0' });
  await second.connect(
    new StdioClientTransport({ ...secondConfig, env: { ...env, ...secondConfig.env }, stderr: 'pipe' }),
  );
  try {
    assert(!(await second.callTool({ name: 'running_timers', arguments: {} })).isError);
    const add = {
      name: 'add_time',
      arguments: { projectId: 1, date: '2024-04-17', minutes: 90, requestId: 'meeting' },
    };
    assert.equal((await second.callTool(add)).isError, true);
    const logged = await paired('add', '1', localDate(3), '120', 'session1');
    assert.ok(logged.entryId);
    assert.equal((await data()).pending, null);
    await click('Recent activity');
    await page.getByRole('button', { name: /Undo Added 2h/ }).click();
    await wait('Undone');
    await click('Assistants');
    await page.getByLabel('Permissions for Review assistant').selectOption('ask');
    await waitForState((s) => s.clients[1].access, 'ask');
    const requested = second.callTool(add);
    await wait('Add time?');
    await click('Deny');
    assert.equal((await requested).isError, true);
    await page.getByTitle('Disconnect Work assistant').click();
    await click('Disconnect');
    await waitForState((s) => s.clients.length, 1);
    await assert.rejects(paired('status'), /revoked/);
    assert(!(await second.callTool({ name: 'running_timers', arguments: {} })).isError);
  } finally {
    await second.close();
  }
  await click('Add assistant');
  await selector().selectOption('other');
  await page.getByLabel('Assistant name').fill('Routine assistant');
  await initialAccess().selectOption('routine');
  await click('Connect and allow routine changes');
  await waitForState((s) => s.clients?.[1]?.access, 'routine');
  await click('Disconnect all assistants');
  await click('Disconnect all');
  await waitForState((s) => !!s.clients, false);
  await off();

  assert((await call('running_timers')).isError);
  await client.close();
  client = null;
  // Simulate an existing installation upgrading across several highlight releases.
  await page.evaluate((key) => localStorage.setItem(key, '0.6.0'), newsKey);
  console.log('Local helper, packaged configuration, MCP read, denial, approval and revocation OK');
  await saveWindowCoverage(app);
  await app.close();
  app = null;
  await open();
  assert.equal((await page.evaluate(() => window.clockstitch.setup())).theme, 'dark');
  await button('Settings').locator('.news-dot').waitFor();
  await click('Settings');
  await button('What’s new').locator('.news-dot').waitFor();
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), newsKey), '0.6.0');
  await click('What’s new');
  assert.equal(await button('Settings').getAttribute('aria-current'), 'page');
  // 0.6.0 shares the current major version, so the page keeps every 0.x highlight
  // instead of a catch-up list. Unread archived items still appear once.
  await wait('Recent highlights in Clockstitch');
  await wait('Catch up on past releases');
  await wait('Update on your schedule');
  await wait('Connect multiple assistants');
  assert.equal(await button('Set up backups').count(), 1);
  await button('Settings').locator('.news-dot').waitFor({ state: 'detached' });
  await click('Connect an assistant');
  await click('Cancel');
  await wait('Connect multiple assistants');
  await button('Connect an assistant').and(page.locator(':focus')).waitFor();
  await click('Settings');
  await click('What’s new');
  await page.getByRole('heading', { name: 'What’s new' }).waitFor();
  assert.equal(await button('Set up backups').count(), 1, 'Reopening restores current setup shortcuts');
  await wait('Recent highlights in Clockstitch');
  await click('Settings');
  await page.getByRole('button', { name: 'Dark', pressed: true }).waitFor();
  await click('Timers');
  await count(2);
  assert.equal((await data()).projects.length, 5);
  await off();
  await click('Stop all');
  await page.locator('dialog').getByText('Stop all', { exact: true }).click();
  await count(0);
  await click('Start Coverling');
  await count(1);
  await click('Start Mat Draft');
  await wait('Time is still running');
  await snap('switch');
  await click('Switch projects');
  await count(1);
  assert.equal((await data()).entries.find((e) => e.end === null).projectId, 2);
  await click('Stop Mat Draft');
  await count(0);
  await click('Projects');
  // Keyboard reordering moves Homelab up one place and keeps focus on its handle.
  const handle = page.getByRole('button', { name: 'Move Homelab', exact: true });
  await handle.waitFor();
  const names = () =>
    page.evaluate(() => [...document.querySelectorAll('.project .name')].map((el) => el.textContent));
  const before = await names();
  const homelab = before.indexOf('Homelab');
  assert(homelab > 0, 'Homelab can move up');
  await handle.press('ArrowUp');
  await page.waitForFunction(
    (i) => document.querySelectorAll('.project .name')[i - 1]?.textContent === 'Homelab',
    homelab,
  );
  await handle.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await names(), before.toSpliced(homelab, 1).toSpliced(homelab - 1, 0, 'Homelab'));
  await page.getByTitle('Archive Homelab', { exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Archive Homelab?' })
    .getByRole('button', { name: 'Cancel' })
    .click();
  await page.getByTitle('Edit Homelab', { exact: true }).first().click();
  await click('Archive');
  await page
    .getByRole('dialog', { name: 'Archive Homelab?' })
    .getByRole('button', { name: 'Archive', exact: true })
    .click();
  await click('Archived');
  await click('Restore');
  await click('Time entries');
  await click('Add time');
  // Start, day, note and billing overrides stay optional. The primary fields match Edit time.
  assert.deepEqual(
    await page
      .getByRole('dialog')
      .locator('input')
      .evaluateAll((fields) => fields.map((el) => el.name)),
    ['hours', 'minutes'],
  );
  await page.getByLabel('Minutes', { exact: true }).fill('30');
  await page.getByLabel('Hours', { exact: true }).fill('1.75');
  assert.equal(await page.getByLabel('Minutes', { exact: true }).inputValue(), '');
  await snap('add-time');
  await click('Change day');
  const historical = new Date(Date.now() - 2 * 86400000);
  const day = [
    historical.getFullYear(),
    String(historical.getMonth() + 1).padStart(2, '0'),
    String(historical.getDate()).padStart(2, '0'),
  ].join('-');
  await page.locator('input[name=day]').fill(day);
  await click('Done');
  await click('Set start time');
  await page.locator('input[name=start]').fill('10:00');
  await click('Add note');
  await page.getByLabel('Note (optional)').fill('Manual session');
  await page.locator('form button[type=submit]').click();
  await wait('Manual session');
  await page.getByText('Manual session').click();
  await click('Adjust times');
  await page.locator('input[name=end]').fill(day + 'T12:00:00');
  await snap('adjust-time');
  await click('Save');
  const expectDuration = async (exact, readable) => {
    const time = page.locator('.entry-time').and(page.getByTitle(exact, { exact: true }));
    await time.waitFor();
    assert.equal(await time.innerText(), readable);
  };
  await expectDuration('02:00:00', '2h 00m');
  await click('Reports');
  await click('Day');
  const totals = () => page.locator('.reporthead .stat strong').allTextContents();
  await page.locator('.reporthead').waitFor();
  assert.deepEqual(await totals(), ['2h 00m']);
  assert.equal(await page.locator('.overlap-note').count(), 0);
  assert.match(await page.locator('.reporthead').innerText(), /Tracked hours/);
  await click('Time entries');
  await page.getByText('Manual session').click();
  await click('Adjust times');
  await page.locator('input[name=start]').fill(day + 'T11:30:00');
  await click('Save');
  await expectDuration('00:30:00', '0h 30m');
  await click('Reports');
  await page.locator('.reporthead').waitFor();
  assert.deepEqual(await totals(), ['0h 30m']);
  assert.equal(await page.locator('.overlap-note').count(), 0);
  console.log('Past session edited from 1h 45m to 2h to 30m with exact report totals.');
  await click('Time entries');
  await page.getByText('Manual session').click();
  const confirmDelete = page.getByRole('dialog', { name: 'Delete time entry?' });
  const draftNote = page.getByLabel('Note (optional)');
  await draftNote.fill('Unsaved note');
  await click('Adjust times');
  const exactStart = page.locator('input[name=start]');
  await exactStart.fill(day + 'T11:20:00');
  for (const cancel of ['Cancel', 'Escape']) {
    await click('Delete');
    if (cancel === 'Cancel') await click('Cancel', confirmDelete);
    else await page.keyboard.press('Escape');
    assert.equal(await draftNote.inputValue(), 'Unsaved note');
    assert.ok((await exactStart.inputValue()).startsWith(day + 'T11:20'));
  }
  await click('Delete');
  await click('Delete', confirmDelete);
  await wait('No entries this day');
  await page.waitForFunction(() => document.activeElement === document.querySelector('main h1'));
  await click('Undo');
  await page.getByText('Manual session').click();
  await click('Delete');
  await click('Delete', confirmDelete);
  await wait('No entries this day');
  await click('Add time');
  const hours = page.getByLabel('Hours', { exact: true }),
    minutes = page.getByLabel('Minutes', { exact: true });
  assert.ok(await hours.evaluate((el) => el === document.activeElement));
  assert.equal(await page.locator('input[type=datetime-local]').count(), 0);
  await hours.fill('1.5');
  await click('Add note');
  await page.getByLabel('Note (optional)').fill('Duration only');
  await page.locator('form button[type=submit]').click();
  await expectDuration('01:30:00', '1h 30m');
  const durationRow = page.getByText('Duration only', { exact: true });
  await durationRow.click();
  assert.equal(await hours.inputValue(), '1');
  assert.equal(await minutes.inputValue(), '30');
  await snap('edit-time');
  await hours.fill('2');
  await minutes.fill('0');
  await click('Adjust times');
  const initialStart = await page.locator('input[name=start]').inputValue();
  await click('Use hours and minutes');
  await click('Save');
  await expectDuration('02:00:00', '2h 00m');
  await durationRow.click();
  await hours.fill('0');
  await minutes.fill('45');
  await click('Save');
  await expectDuration('00:45:00', '0h 45m');
  await durationRow.click();
  await click('Adjust times');
  assert.equal(await page.locator('input[name=start]').inputValue(), initialStart);
  await click('Delete');
  await click('Delete', confirmDelete);
  await wait('No entries this day');
  console.log(
    'Duration entry, decimal hours, longer and shorter edits, fixed start and exact time controls OK',
  );
  await click('Projects');
  await click('Start Admin');
  await count(1);
  await click('Start Homelab');
  await wait('Time is still running');
  await click('Cancel');
  await button('Stop Admin').waitFor();
  await click('Time entries');
  await page.getByTitle('Edit Admin time entry', { exact: true }).first().click();
  const note = 'First line\nSecond line';
  await page.getByLabel('Note (optional)').fill(note);
  await page.evaluate(() => {
    window.stopNotices = 0;
    new MutationObserver((mutations) => {
      for (const m of mutations)
        for (const el of m.addedNodes)
          if (el instanceof HTMLDialogElement && el.getAttribute('aria-label') === 'Timer stopped')
            window.stopNotices++;
    }).observe(document.body, { subtree: true, childList: true });
  });
  await click('Save & stop');
  await count(0);
  await dialogsClosed(page);
  assert.equal(await page.evaluate(() => window.stopNotices), 0);
  assert.ok((await data()).entries.some((e) => e.note === note && e.end !== null));
  console.log('Onboarding, week navigation, Projects controls and save while stopping OK');
  console.log('Switch, reorder, archive confirmation, restore, manual entry and delete OK');
  console.log('Restart persistence and stop-all OK');
  await click('Timers');
  await click('Start Coverling');
  await count(1);
  await click('Settings');
  const synced = join(drive, 'Test Drive');
  await mkdir(synced);
  await app.evaluate(({ dialog }, folder) => {
    const open = dialog.showOpenDialog,
      confirm = dialog.showMessageBox;
    let tries = 0;
    dialog.showOpenDialog = async (_owner, options) => {
      if (!options.properties.includes('openDirectory')) throw Error('Expected folder picker');
      if (++tries === 1) return { canceled: true, filePaths: [] };
      dialog.showOpenDialog = open;
      return { canceled: false, filePaths: [folder] };
    };
    dialog.showMessageBox = async (_owner, options) => {
      if (!options.detail.includes(folder) || options.defaultId !== 0)
        throw Error('Missing folder confirmation');
      dialog.showMessageBox = confirm;
      return { response: 1, checkboxChecked: options.checkboxChecked };
    };
  }, synced);
  await click('Choose folder');
  await button('Choose folder').waitFor();
  await click('Choose folder');
  await page.getByText(/Last copied to folder on/).waitFor();
  await click('What’s new');
  await click('Release history');
  await click('Version 0.6.0');
  await page.getByRole('heading', { name: 'Keep a second copy of your backups' }).waitFor();
  assert.equal(await button('Manage backups').count(), 0);
  await click('Settings');
  await click('Manage backups');
  await wait('Automatic backups are on');
  const backupItems = async () =>
    page.evaluate(async () => (await window.clockstitch.backup({ kind: 'list' })).status.items);
  assert.ok((await backupItems()).some((item) => item.kind === 'auto'));
  const manual = (await backupItems()).find((item) => item.kind === 'manual');
  assert.ok(manual);
  await click('Back up now');
  const removeBackup = page.getByRole('button', { name: /^Delete Manual backup/ }).first();
  // Only stub the native response. The real main process owns the file lookup and decision.
  await app.evaluate(({ dialog, BrowserWindow }) => {
    const original = dialog.showMessageBox;
    globalThis.deletions = [];
    dialog.showMessageBox = async (owner, options) => {
      globalThis.deletions.push({
        parent: BrowserWindow.getAllWindows().includes(owner) && owner.webContents.getURL().endsWith('#main'),
        ...options,
      });
      if (globalThis.deletions.length === 1) return { response: 0 };
      dialog.showMessageBox = original;
      return { response: 1 };
    };
  });
  await removeBackup.click();
  await page.waitForFunction(() => !document.querySelector('.backup-entry .danger')?.disabled);
  const [prompt] = await app.evaluate(() => globalThis.deletions);
  assert.ok(prompt.parent);
  assert.match(prompt.detail, /Clockstitch-\d+-manual-.*\.sqlite/);
  assert.equal(prompt.message, 'Delete this backup?');
  assert.equal(prompt.defaultId, 0);
  assert.equal(prompt.cancelId, 0);
  assert.equal((await backupItems()).filter((item) => item.kind === 'manual').length, 2);
  await removeBackup.click();
  await wait('Backup deleted.');
  assert.equal((await backupItems()).filter((item) => item.kind === 'manual').length, 1);
  assert.equal(await page.getByRole('button', { name: /^Delete Automatic/ }).count(), 0);
  const external = join(synced, manual.file);
  assert.deepEqual(await readFile(external), await readFile(join(home, 'Backups', manual.file)));
  await click('Timers');
  await click('Stop Coverling');
  await count(0);
  await make('Research');
  await wait('Research');
  await click('Settings');
  await click('Integrations');
  config = await configure('Backup assistant');
  await helper('status');
  await click('Settings');
  await click('Manage backups');
  const restoreButton = (name) => page.getByRole('button', { name }).first();
  const manualButton = restoreButton(/^Restore Manual /);
  await manualButton.waitFor();
  await snap('backups');
  await manualButton.click();
  await wait('Restore this backup?');
  const resume = () => page.getByLabel('Keep running and count the time since this backup');
  assert.equal(await resume().isChecked(), false);
  await snap('restore');
  await click('Cancel');
  assert.equal((await data()).projects.length, 6);
  await manualButton.click();
  await click('Restore backup');
  const restored = () => wait('Backup restored. Choose the new “Before restore” copy to undo this change.');
  await restored();
  assert.equal((await data()).projects.length, 5);
  await off();
  assert((await data()).entries.some((e) => e.note === 'Private details'));
  assert((await data()).entries.some((e) => e.end === manual.created));
  await count(0);
  await assert.rejects(helper('status'), /revoked/);
  await restoreButton(/^Restore Before restore /).click();
  await click('Restore backup');
  await restored();
  assert.equal((await data()).projects.length, 6);
  await off();
  // Stub just the OS file chooser. The selected file goes through normal validation and restore.
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async (_owner, options) => {
      if (!options.defaultPath.endsWith('Test Drive')) throw Error('Expected the selected folder');
      return { canceled: false, filePaths: [path] };
    };
  }, external);
  await click('Restore from file');
  await wait('Restore this backup?');
  await resume().check();
  await click('Restore backup');
  await restored();
  await count(1);
  assert.equal((await data()).projects.length, 5);
  await tray.getByRole('button', { name: 'Stop Coverling' }).waitFor();
  await saveWindowCoverage(app);
  await app.close();
  app = null;
  await open();
  await count(1);
  assert.equal(
    await button('Settings').locator('.news-dot').count(),
    0,
    'Read state survives restore and restart',
  );
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), newsKey), initialNews);
  assert.equal((await data()).projects.length, 5);
  await off();
  assert.equal((await backupItems()).filter((item) => item.kind === 'safety').length, 3);
  console.log(
    'Automatic and manual backups, cancel, restore, safety undo, access revocation, external file, resume, tray and restart OK',
  );
  // Let the one-off launch check finish before making a change. The next
  // backup must come from the periodic check while the window stays open.
  await page.waitForFunction(() => performance.now() >= 3100, null, { polling: 100 });
  const previous = (await backupItems()).find((item) => item.kind === 'auto').file;
  await click('Stop Coverling');
  await count(0);
  await click('Settings');
  await click('What’s new');
  await click('Manage backups');
  await button('Change folder').waitFor();
  await click('Back to What’s new');
  await button('Manage backups').and(page.locator(':focus')).waitFor();
  await click('Settings');
  await click('Manage backups');
  await page.getByRole('heading', { name: 'Local backups' }).waitFor();
  // Distinguish a navigation request or a click on the interactive desktop from a failed refresh.
  await page.evaluate(() => {
    window.backupNavigation = [];
    const onClick = (event) => {
      const target = event.target.closest('.navitem');
      if (target)
        window.backupNavigation.push('navigation click ' + target.querySelector('span')?.textContent);
    };
    document.addEventListener('click', onClick, true);
    const off = window.clockstitch.onShow((page) => window.backupNavigation.push('show ' + page));
    window.stopNavigationTrace = () => {
      off();
      document.removeEventListener('click', onClick, true);
    };
  });
  // Only interactive local runs need to block desktop input during the idle wait.
  const win = process.env.CI || background ? null : await app.browserWindow(page);
  try {
    await win?.evaluate((w) => w.setEnabled(false));
    await page
      .waitForFunction(
        (old) => {
          if (document.querySelector('main h1')?.textContent !== 'Local backups')
            throw Error('Left the backup view before its periodic refresh');
          const title = document.querySelector('.backup-entry .tile.auto + .stack')?.getAttribute('title');
          return !!title && title !== old;
        },
        previous,
        { timeout: 37500, polling: 500 },
      )
      .catch(async (err) => {
        console.error(
          'Periodic check',
          await page.evaluate(() => window.backupNavigation),
          previous,
          (await backupItems()).map((i) => i.file),
          await page.locator('main').innerText(),
        );
        throw err;
      });
  } finally {
    await win?.evaluate((w) => w.setEnabled(true));
    await win?.dispose();
    await page.evaluate(() => window.stopNavigationTrace());
  }
  const latest = (await backupItems()).find((item) => item.kind === 'auto');
  assert.notEqual(latest.file, previous);
  assert.deepEqual(
    await readFile(join(synced, latest.file)),
    await readFile(join(home, 'Backups', latest.file)),
  );
  console.log('Folder selection, restore from a synced copy and automatic copies across restart OK');
  const latestRow = page
    .locator('.backup-entry')
    .filter({ has: page.getByTitle(latest.file, { exact: true }) });
  await latestRow.getByRole('button', { name: /^Restore Automatic / }).click();
  await wait('Restore this backup?');
  assert.equal(await resume().count(), 0);
  const stopped = await data();
  await click('Restore backup');
  await restored();
  assert.deepEqual((await data()).entries, stopped.entries);
  assert.deepEqual((await data()).projects, stopped.projects);
  console.log('Live 30-second automatic backup, preview and restore OK');
  await click('Settings');
  await click('Stop copying');
  await button('Choose folder').waitFor();
  assert.ok((await readFile(external)).length);
  await click('Integrations');
  config = await configure('Transfer assistant');
  client = new Client({ name: 'clockstitch-transfer-test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({ ...config, env: { ...env, ...config.env }, stderr: 'pipe' }),
  );
  await click('Timers');
  const create = call('create_project', { name: 'MCP Project' });
  await wait('Create project?');
  await click('Allow once');
  assert.equal(JSON.parse((await create).content[0].text).created, true);
  await wait('Project created');
  await button('Start MCP Project').waitFor();
  await button('Start MCP Project', tray).waitFor({ state: 'attached' });
  const localCreate = helper('create', 'Helper Project');
  await wait('Create project?');
  await click('Allow once');
  assert.equal((await localCreate).running, false);
  await button('Start Helper Project').waitFor();
  await count(0);
  // Only substitute OS interactions. Exercise the actual worker, DB and live renderers.
  const input = join(home, 'input.csv'),
    output = join(home, 'output.csv');
  await writeFile(
    input,
    'Project,Start,End,Note\nCSV Project,2025-01-01T12:00:00Z,2025-01-01T12:30:00Z,CSV note\n',
  );
  await app.evaluate(
    ({ dialog }, { input, output }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
      dialog.showMessageBox = async () => ({ response: 1 });
    },
    { input, output },
  );
  await app.evaluate(({ dialog }) => {
    const save = dialog.showSaveDialog;
    const open = dialog.showOpenDialog;
    dialog.showSaveDialog = async () => {
      dialog.showSaveDialog = save;
      return { canceled: true };
    };
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = open;
      return { canceled: false, filePaths: [process.env.CLOCKSTITCH_DATA_DIR] };
    };
  });
  const cancelled = call('export_csv');
  await wait('File request');
  await click('Allow once');
  assert.deepEqual(JSON.parse((await cancelled).content[0].text), { canceled: true });
  const invalid = call('import_csv');
  await wait('File request');
  await click('Allow once');
  const refused = await invalid;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /CSV transfer failed/);
  assert.ok(!refused.content[0].text.includes(home));
  const csv = call('export_csv');
  await wait('File request');
  await click('Allow once');
  const exported = JSON.parse((await csv).content[0].text);
  await wait('CSV export approved');
  assert.deepEqual(Object.keys(exported).sort(), ['projects', 'sessions', 'skipped']);
  assert.equal(exported.projects, 7);
  assert.match(await readFile(output, 'utf8'), /Private details/);
  const imported = helper('import');
  await wait('File request');
  await click('Allow once');
  assert.deepEqual(await imported, { projects: 1, sessions: 1, skipped: 0 });
  await wait('CSV import approved');
  await button('Start CSV Project').waitFor();
  await button('Start CSV Project', tray).waitFor({ state: 'attached' });
  await click('Settings');
  await snap('settings');
  await page.getByText('Which CSV format can I import?').click();
  await waitForState((s) => s.projects.length, 8);
  await page.getByText(/Export a CSV to get a template/).waitFor();
  assert.ok((await backupItems()).some((item) => item.kind === 'import'));
  const csvFits = await button('Export CSV').evaluate(
    (el) => el.getBoundingClientRect().right <= el.closest('.setting').getBoundingClientRect().right + 1,
  );
  assert.ok(csvFits, 'CSV controls exceed the Settings column');
  await click('Import CSV');
  await page
    .getByRole('status')
    .filter({ hasText: /1 duplicate/ })
    .waitFor();
  await click('Export CSV');
  await page
    .getByRole('status')
    .filter({ hasText: /Exported/ })
    .waitFor();
  assert.match(await readFile(output, 'utf8'), /CSV note/);
  await app.evaluate(() => {
    globalThis.fetch = async () => new Response('{}');
  });
  await click('Check for updates');
  await page.getByText(/Could not verify the latest version/).waitFor();
  console.log('MCP and desktop project creation, live UI, CSV merge, export and invalid update rejection OK');
  await saveWindowCoverage(app);
  const exited = app.waitForEvent('close', { timeout: 10000 });
  await click('Quit Clockstitch');
  await exited;
  app = undefined;
  assert.deepEqual(errors, []);
} catch (err) {
  await captureFailure('desktop', app, err);
  throw err;
} finally {
  await client?.close();
  await app?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
  await rm(drive, { recursive: true, force: true, maxRetries: 3 });
}

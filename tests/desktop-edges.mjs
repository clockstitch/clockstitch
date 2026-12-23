// Exercise the built app and real preload with controlled native dialogs.
import { checkHistoricalEdits, checkUnavailableServices } from './desktop-renderer.mjs';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, realpath, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  launchElectron,
  runElectron,
  tempHome,
  clean,
  click,
  getState,
  captureFailure,
  desktopWindows,
  saveWindowCoverage,
} from './desktop-fixture.mjs';

const root = await realpath(await tempHome());
let app;
async function launch(home, recovery = {}) {
  const env = {
    ...process.env,
    CLOCKSTITCH_DATA_DIR: home,
    CLOCKSTITCH_NO_UPDATE_CHECK: '1',
    ...recovery,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  await mkdir(join(home, 'temp'), { recursive: true });
  app = await launchElectron({ env, args: [resolve('tests/desktop-host.cjs')] });
  const page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  await page.locator('.td').waitFor();
  assert.equal(await page.evaluate(async () => (await window.clockstitch.setup()).path), home);
  return page;
}
async function eventually(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await wait(50);
  }
  assert.fail(description);
}

async function checkDevice(page, tray, home) {
  const file = join(home, 'device-settings.json');
  for (const window of [page, tray])
    await window.evaluate(() => {
      globalThis.device = [];
      window.clockstitch.onDevice((value) => globalThis.device.push(value));
    });
  const set = (patch) => tray.evaluate((patch) => window.clockstitch.setDevice(patch), patch);
  await assert.rejects(set({ currency: 'euro' }), /Invalid device setting/);
  const { device } = await page.evaluate(() => window.clockstitch.setup());
  const saved = await set({ currency: 'EUR' });
  assert.deepEqual(saved, { ...device, currency: 'EUR' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), saved);
  for (const window of [page, tray]) {
    await window.waitForFunction(() => globalThis.device.length);
    assert.deepEqual(await window.evaluate(() => globalThis.device), [saved]);
    assert.deepEqual((await window.evaluate(() => window.clockstitch.setup())).device, saved);
  }
  await set({ currency: null });
}

async function checkRequests(page, tray) {
  for (const [method, value, reason] of [
    ['transfer', 'export', /main window/],
    ['backup', { kind: 'list' }, /main window/],
    ['updates', 'status', /main window/],
    ['setTheme', 'dark', /Invalid appearance/],
  ]) {
    await assert.rejects(
      tray.evaluate(([method, value]) => window.clockstitch[method](value), [method, value]),
      reason,
    );
  }
  await assert.rejects(
    page.evaluate(() => window.clockstitch.setLogin(true)),
    /Install Clockstitch/,
  );
  assert.equal(await page.evaluate(() => window.clockstitch.moveToApplications()), false);
  await assert.rejects(
    page.evaluate(() => window.clockstitch.setTheme('invalid')),
    /Invalid appearance/,
  );
  await assert.rejects(
    page.evaluate(() => window.clockstitch.checkHelper()),
    /connected assistant/,
  );
  await assert.rejects(
    page.evaluate(() => window.clockstitch.updates('bad')),
    /Unknown update/,
  );
  const status = await page.evaluate(() => window.clockstitch.updates('status'));
  assert.deepEqual(await page.evaluate(() => window.clockstitch.updates('install')), status);
  await assert.rejects(
    page.evaluate(() => window.clockstitch.copy('helper')),
    /connected assistant/,
  );
  const act = async (action) => {
    const revision = (await getState(page)).revision;
    assert.deepEqual(
      await page.evaluate(([rev, value]) => window.clockstitch.dispatch(rev, value), [revision, action]),
      {},
    );
  };
  await act({ kind: 'connect', name: 'Clipboard' });
  const [{ id }] = (await getState(page)).clients;
  const copy = (key) => page.evaluate(([key, id]) => window.clockstitch.copy(key, id), [key, id]);
  await assert.rejects(copy('invalid'), /Unknown setup option/);
  await assert.rejects(
    tray.evaluate((id) => window.clockstitch.copy('prompt', id), id),
    /main window/,
  );
  await assert.rejects(
    tray.evaluate((id) => window.clockstitch.checkHelper(id), id),
    /main window/,
  );
  assert.equal(await app.evaluate(() => globalThis.copied), undefined);
  await copy('skill');
  assert.equal(
    await app.evaluate(() => globalThis.copied),
    await readFile('skills/clockstitch/SKILL.md', 'utf8'),
  );
  await copy('mcp');
  const server = JSON.parse(await app.evaluate(() => globalThis.copied)).mcpServers.clockstitch;
  assert.match(server.env.CLOCKSTITCH_PROFILE, /^[a-f0-9]{32}$/);
  await copy('helper');
  assert.ok(
    (await app.evaluate(() => globalThis.copied)).endsWith(
      ' --profile ' + server.env.CLOCKSTITCH_PROFILE + ' status',
    ),
  );
  await act({ kind: 'disconnect', id });
  await assert.rejects(copy('helper'), /no longer exists/);
  const conflict = await page.evaluate(() => window.clockstitch.dispatch(-1, { kind: 'stopAll' }));
  assert.match(conflict.error, /changed/);
  const backup = (task) => page.evaluate((task) => window.clockstitch.backup(task), task);
  assert.match((await backup({ kind: 'unknown' })).error, /Unsupported backup/);
  assert.match((await backup({ kind: 'delete', file: 'missing' })).error, /manual or safety/);
  assert.ok((await backup({ kind: 'restore', token: 'expired', resume: false })).error);
  assert.deepEqual(await backup({ kind: 'browse' }), {});
  assert.equal(await page.evaluate(() => window.open('app://clockstitch/index.html') === null), true);
  assert.equal(
    await app.evaluate(async ({ net }) => (await net.fetch('app://clockstitch/unknown')).status),
    404,
  );
}

// Keep native confirmation open until the competing action has finished.
// Waiting on the dialog avoids racing the worker's response.
async function holdConfirmation(start) {
  await app.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox;
    dialog.showMessageBox = () =>
      new Promise((resolve) => {
        dialog.showMessageBox = original;
        globalThis.answerPrompt = (response) => {
          delete globalThis.answerPrompt;
          resolve({ response });
        };
      });
  });
  const pending = start();
  await eventually(() => app.evaluate(() => !!globalThis.answerPrompt), 'No confirmation dialog');
  return async (response) => {
    await app.evaluate((_, response) => globalThis.answerPrompt(response), response);
    return pending;
  };
}

async function checkTransfers(page, home) {
  const transfer = (op) => page.evaluate((op) => window.clockstitch.transfer(op), op);
  for (const op of ['import', 'export']) assert.deepEqual(await transfer(op), { canceled: true });
  const input = join(home, 'input.csv');
  await writeFile(input, 'not a CSV');
  await app.evaluate((_, input) => {
    globalThis.selection = input;
  }, input);
  assert.ok((await transfer('import')).error);
  await writeFile(
    input,
    'Project,Start,End,Note\nImported,2025-01-01T10:00:00Z,2025-01-01T10:30:00Z,private\n',
  );
  assert.deepEqual(await transfer('import'), { canceled: true });
  // Edit the tracker while the import confirmation is open.
  const confirm = await holdConfirmation(() => transfer('import'));
  assert.match((await transfer('export')).error, /Finish the current request/);
  const created = await page.evaluate(async () => {
    const api = window.clockstitch;
    return api.dispatch((await api.get()).revision, {
      kind: 'create',
      name: 'Local',
      color: 1,
      icon: 1,
      pinned: false,
      start: false,
    });
  });
  assert.deepEqual(created, {});
  assert.match((await confirm(1)).error, /Review the CSV again/);
  const state = await getState(page);
  assert.deepEqual(
    state.projects.map((p) => p.name),
    ['Local'],
  );
  assert.deepEqual(state.entries, []);
}

async function checkWindows(page, home) {
  const win = await app.browserWindow(page);
  const bounds = join(home, 'window-state.json');
  await win.evaluate((w) => w.setSize(833, 614));
  await eventually(
    async () => JSON.parse(await readFile(bounds, 'utf8')).width === 833,
    'size was not saved',
  );
  for (const event of ['will-navigate', 'will-attach-webview']) {
    const blocked = await win.evaluate((w, event) => {
      let blocked = false;
      w.webContents.emit(event, {
        preventDefault: () => {
          blocked = true;
        },
      });
      return blocked;
    }, event);
    assert.equal(blocked, true);
  }
  await win.evaluate((w) => w.close());
  assert.equal(await win.evaluate((w) => w.isVisible()), false);
  await app.evaluate(({ app }) => app.emit('activate'));
  assert.ok(await win.evaluate((w) => w.isVisible()));
  await page.evaluate(() => window.clockstitch.hide());
  await eventually(() => win.evaluate((w) => !w.isVisible()), 'hide did not hide main');
  await app.evaluate(({ app }) => app.emit('second-instance'));
  assert.ok(await win.evaluate((w) => w.isVisible()));
  const file = join(home, 'diagnostics.log');
  const failure = () =>
    app.evaluate(({ app }) => app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed' }));
  await failure();
  assert.match(await readFile(file, 'utf8'), /GPU crashed/);
  await writeFile(file, 'x'.repeat(65537));
  await failure();
  assert.equal((await readFile(file + '.old')).length, 65537);
  assert.match(await readFile(file, 'utf8'), /GPU crashed/);
  // Exercise the reload policy without killing any processes.
  await saveWindowCoverage(app, 'main');
  const gone = () =>
    win.evaluate((w) => w.webContents.emit('render-process-gone', {}, { reason: 'crashed' }));
  await Promise.all([page.waitForEvent('load'), gone()]);
  await page.locator('.td').waitFor();
  await gone();
  assert.ok(await app.evaluate(() => globalThis.prompts.at(-1).title));
  assert.equal((await readFile(file, 'utf8')).match(/renderer crashed/g).length, 2);
}

async function checkTrayAndPower(page) {
  const toggled = await app.evaluate(({ BrowserWindow }) => {
    const mini = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('#tray'));
    globalThis.advance = 1000;
    globalThis.tray.emit('click');
    const visible = mini.isVisible();
    globalThis.tray.emit('click');
    const hidden = !mini.isVisible();
    mini.emit('blur');
    globalThis.tray.emit('click');
    globalThis.advance = 0;
    return [visible, hidden, mini.isVisible()];
  });
  assert.deepEqual(toggled, [true, true, false]);
  await app.evaluate(() => globalThis.tray.emit('right-click'));
  const choose = (label) =>
    app.evaluate((_, label) => globalThis.menu.items.find((item) => item.label === label).click(), label);
  await choose('Settings');
  await page.getByRole('button', { name: 'Manage backups' }).waitFor();
  await choose('Time entries');
  await page.getByRole('heading', { name: 'Time entries' }).waitFor();
  await choose('Open Clockstitch');
  await page.getByTitle('Edit Local', { exact: true }).click();
  await click(page, 'Archive');
  await page
    .getByRole('dialog', { name: 'Archive Local?' })
    .getByRole('button', { name: 'Archive', exact: true })
    .click();
  await page.getByText('All projects archived').waitFor();
  await click(page, 'Manage projects');
  await page.getByRole('heading', { name: 'Projects' }).waitFor();
  await click(page, 'Active');
  await page.getByText('No active projects').waitFor();
  await click(page, 'Archived');
  await click(page, 'Edit Local');
  await page.getByRole('dialog').getByRole('button', { name: 'Restore' }).click();
  await page.getByText('Project restored', { exact: true }).waitFor();
  const away = (answer) =>
    app.evaluate(({ powerMonitor }, answer) => {
      globalThis.answer = answer;
      powerMonitor.emit('lock-screen');
      globalThis.advance = 31 * 60000;
      powerMonitor.emit('unlock-screen');
      globalThis.advance = 0;
    }, answer);
  const reviews = () =>
    app.evaluate(() => globalThis.prompts.filter((p) => p.message?.includes('away')).length);
  await away(1);
  assert.equal(await reviews(), 0);
  await choose('Open Clockstitch');
  await click(page, 'Start Local');
  await page.getByRole('button', { name: 'Stop Local' }).waitFor();
  const before = await getState(page);
  await away(0);
  await away(1);
  await page.getByRole('heading', { name: 'Time entries' }).waitFor();
  assert.equal(await reviews(), 2);
  assert.deepEqual((await getState(page)).entries, before.entries);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await click(page, 'Settings');
  await page.getByRole('switch', { name: 'Show seconds' }).click();
  await page.getByRole('switch', { name: 'Show seconds', checked: false }).waitFor();
  await click(page, 'Reports');
  await page.locator('.reporthead').waitFor();
  await click(page, 'Week');
  await page.getByTitle('Choose week').click();
  await page.locator('.weekrow:has([aria-current=date])').click();
  assert.ok(await page.getByTitle('Next week').isDisabled());
  await click(page, 'Timers');
  await click(page, 'New project');
  await page.getByLabel('Project name').fill('Local');
  await click(page, 'Create project');
  await page
    .getByRole('dialog')
    .getByText(/already/i)
    .waitFor();
  await click(page, 'Cancel');
}

async function checkBackups(page, home) {
  const go = (name) => click(page, name);
  await go('Settings');
  const folder = join(root, 'sync');
  await mkdir(folder);
  await app.evaluate((_, folder) => {
    globalThis.answer = 0;
    globalThis.selection = folder;
  }, folder);
  const choose = () => page.evaluate(() => window.clockstitch.backup({ kind: 'chooseDestination' }));
  const cancel = await holdConfirmation(choose);
  const concurrent = await page.evaluate(() => window.clockstitch.backup({ kind: 'stopCopies' }));
  assert.match(concurrent.error, /Finish choosing/);
  assert.deepEqual(await cancel(0), {});
  assert.deepEqual(await readdir(folder), []);
  await app.evaluate(() => {
    globalThis.answer = 1;
  });
  assert.equal((await choose()).status.destination.folder, folder);
  await page.getByText('Automatic cleanup is off.').waitFor();
  await app.evaluate(() => {
    globalThis.answer = 0;
  });
  assert.deepEqual(await choose(), {});
  assert.equal(await app.evaluate(() => globalThis.picker.defaultPath), folder);
  assert.equal(await app.evaluate(() => globalThis.prompts.at(-1).checkboxChecked), false);
  await go('Manage backups');
  await go('Open folder');
  await page.getByText('Could not open the Backups folder.').waitFor();
  await go('Back up now');
  await page.getByText('Backup saved on this computer.').waitFor();
  const manual = await page.evaluate(async () =>
    (await window.clockstitch.backup({ kind: 'list' })).status.items.find((i) => i.kind === 'manual'),
  );
  const file = join(home, 'Backups', manual.file);
  const remove = () =>
    page.evaluate((file) => window.clockstitch.backup({ kind: 'delete', file }), manual.file);
  const keep = await holdConfirmation(remove);
  assert.match((await remove()).error, /Finish the current deletion/);
  assert.deepEqual(await keep(0), {});
  await app.evaluate((_, file) => {
    globalThis.selection = file;
  }, file);
  await go('Restore from file');
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/your current running timer/).waitFor();
  await dialog.getByText(/1 project · 1 entry/).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal((await getState(page)).entries[0].end, null);
  return file;
}

// These startup flows exit before a window exists, so observe the process
// result, native prompts and the untouched database directly.
async function checkAbandonedRecovery(file, profile) {
  for (const step of ['prompt', 'picker', 'preview', 'newer']) {
    const home = join(root, step);
    await mkdir(join(home, 'temp'), { recursive: true });
    const path = join(home, 'clockstitch.sqlite');
    if (step === 'newer') {
      const db = new DatabaseSync(path);
      // Use the schema created by the built app so this stays one version ahead.
      const current = new DatabaseSync(join(profile, 'clockstitch.sqlite'), { readOnly: true });
      try {
        const version = current.prepare('PRAGMA user_version').get().user_version;
        db.exec('PRAGMA user_version=' + (version + 1));
      } finally {
        current.close();
        db.close();
      }
    } else await writeFile(path, 'damaged database');
    const before = await readFile(path);
    const env = {
      ...process.env,
      CLOCKSTITCH_DATA_DIR: home,
      CLOCKSTITCH_NO_UPDATE_CHECK: '1',
      CLOCKSTITCH_TEST_EXIT: step,
      RECOVERY_FILE: file,
      RECOVERY_DECISION: '0',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    await runElectron([resolve('tests/desktop-host.cjs')], env);
    assert.deepEqual(await readFile(path), before);
    assert.ok(!(await readdir(home)).some((name) => name.startsWith('Recovery-')));
    const prompts = JSON.parse(await readFile(join(home, 'prompts.json'), 'utf8'));
    assert.equal(prompts.length, step === 'preview' ? 2 : 1);
    if (step === 'newer') assert.match(prompts[0].detail, /newer version/);
    else assert.match(prompts[0].message, /can’t read/);
  }
}

async function checkRecovery(file, resume) {
  const home = join(root, resume ? 'resume' : 'stop');
  await mkdir(home);
  await writeFile(join(home, 'clockstitch.sqlite'), 'damaged database');
  const bounds = resume
    ? { x: 99999, y: 99999, width: 830, height: 630, maximized: true }
    : { width: 750, height: 550 };
  await writeFile(join(home, 'window-state.json'), JSON.stringify(bounds));
  const page = await launch(home, { RECOVERY_FILE: file, RECOVERY_DECISION: resume ? '2' : '1' });
  const prompts = await app.evaluate(() => globalThis.prompts);
  assert.match(prompts[0].message, /can’t read/);
  assert.match(prompts[1].detail, /Running timers in the backup \(1\)/);
  assert.ok(prompts[1].buttons.includes('Restore and keep running'));
  const state = await getState(page);
  assert.equal(state.projects[0].name, 'Local');
  assert.equal(state.entries[0].end === null, resume);
  assert.equal(state.clients, undefined);
  assert.ok(!(await readdir(home)).includes('local-access.json'));
  const saved = (await readdir(home)).find((name) => name.startsWith('Recovery-'));
  assert.equal(await readFile(join(home, saved, 'clockstitch.sqlite'), 'utf8'), 'damaged database');
  const win = await app.browserWindow(page);
  assert.ok((await win.evaluate((w) => w.getBounds())).x < 99999);
  // Exercise installed-app callbacks with no access to real login items or Applications.
  await app.evaluate(({ app }) => {
    let settings = { openAtLogin: false };
    app.getLoginItemSettings = () => settings;
    app.setLoginItemSettings = (value) => {
      settings = value;
    };
    app.isInApplicationsFolder = () => false;
    app.moveToApplicationsFolder = () => true;
    Object.defineProperty(app, 'isPackaged', { value: true });
  });
  assert.equal(await page.evaluate(() => window.clockstitch.setLogin(true)), true);
  assert.deepEqual(await app.evaluate(({ app }) => app.getLoginItemSettings()), {
    openAtLogin: true,
    args: ['--hidden'],
  });
  assert.equal(
    await page.evaluate(() => window.clockstitch.moveToApplications()),
    process.platform === 'darwin',
  );
  assert.equal(await page.evaluate(async () => (await window.clockstitch.setup()).installed), true);
  await saveWindowCoverage(app);
  // Observe the synchronous quit request before Playwright detaches its debugger.
  // The first before-quit is deferred while the backup worker flushes.
  const requested = await app.evaluate(({ app, powerMonitor }, resume) => {
    let requested = false;
    app.once('before-quit', () => {
      requested = true;
    });
    if (resume) powerMonitor.emit('shutdown');
    else {
      globalThis.tray.emit('right-click');
      globalThis.menu.items.find((item) => item.label === 'Quit Clockstitch').click();
    }
    return requested;
  }, resume);
  assert.equal(requested, true);
  await app.close();
  const reopened = new DatabaseSync(join(home, 'clockstitch.sqlite'), { readOnly: true });
  try {
    assert.equal(reopened.prepare('SELECT end FROM sessions').get().end === null, resume);
  } finally {
    reopened.close();
  }
  app = undefined;
}

const dispatch = async (page, action) => {
  const { revision } = await getState(page);
  const reply = await page.evaluate(
    ([revision, action]) => window.clockstitch.dispatch(revision, action),
    [revision, action],
  );
  assert.deepEqual(reply, {});
};

// Damage old history that the app never loads, then follow the guidance.
async function checkDamagedHistory() {
  const home = join(root, 'damaged');
  const file = join(home, 'clockstitch.sqlite');
  let page = await launch(home);
  await dispatch(page, { kind: 'create', name: 'Private client', color: 1, icon: 1, start: false });
  await app.close();
  const db = new DatabaseSync(file);
  try {
    const insert = db.prepare('INSERT INTO sessions(projectId,start,end,note) VALUES(1,?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < 2000; i++)
      insert.run(1.6e12 + i * 3600000, 1.6e12 + i * 3600000 + 60000, `Old entry ${i} `.repeat(10).trim());
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  page = await launch(home);
  const saved = await page.evaluate(() => window.clockstitch.backup({ kind: 'create' }));
  assert.ok(saved.status.items.some((item) => item.kind === 'manual'));
  await app.close();
  const bytes = await readFile(file);
  const at = bytes.indexOf('Old entry 1000 ');
  assert.ok(at > 0);
  bytes.fill(0xff, at - (at % 4096), at - (at % 4096) + 4096);
  await writeFile(file, bytes);

  page = await launch(home);
  await dispatch(page, { kind: 'create', name: 'After backup', color: 1, icon: 1, start: false });
  await click(page, 'Settings');
  await click(page, 'Manage backups');
  await page.getByText('Some of your saved data is damaged').waitFor({ timeout: 15000 });
  if (process.env.CLOCKSTITCH_TEST_SHOTS)
    await page.screenshot({ path: join(process.env.CLOCKSTITCH_TEST_SHOTS, 'damaged.png') });
  await click(page, 'Review latest backup');
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/move the damaged database to a Recovery folder/).waitFor();
  await dialog.getByText(/1 project · 2000 entries/).waitFor();
  await click(page, 'Restore backup');
  await page.getByText(/^Backup restored\. The damaged files are in a Recovery folder/).waitFor();
  await page.getByText('Automatic backups are on').waitFor();
  assert.deepEqual(
    (await getState(page)).projects.map((p) => p.name),
    ['Private client'],
  );
  const kept = (await readdir(home)).filter((name) => name.startsWith('Recovery-'));
  assert.equal(kept.length, 1);
  assert.ok((await readdir(join(home, kept[0]))).includes('clockstitch.sqlite'));
  await dispatch(page, { kind: 'start', id: 1 });

  await click(page, 'Back to Settings');
  await click(page, 'Copy diagnostics');
  await page.getByText('Diagnostics copied. Read the text before you share it.').waitFor();
  if (process.env.CLOCKSTITCH_TEST_SHOTS)
    await page.screenshot({ path: join(process.env.CLOCKSTITCH_TEST_SHOTS, 'diagnostics.png') });
  const copied = await app.evaluate(() => globalThis.copied);
  assert.match(copied, /^Clockstitch \d.*\n.+\n\n.*automatic damaged \[worker, .*\]\n {2}Error SQLITE 11\n/);
  assert.doesNotMatch(copied, /client|Old entry/i);
  assert.ok(!copied.includes(home));
  await app.close();
  app = undefined;
}

// Node waits for every worker before it exits. A stalled one must not keep the
// app from quitting, and the copy it was making must wait for the next launch.
async function checkStalledFolder() {
  if (process.platform === 'win32') return;
  const home = join(root, 'stalled');
  const drive = join(root, 'drive');
  await mkdir(home);
  await mkdir(drive);
  execFileSync('mkfifo', [join(home, 'pipe')]);
  const config = join(home, 'backup-destination.json');
  await writeFile(config, JSON.stringify({ folder: drive, pending: [], cleanup: false, managed: [] }));
  const page = await launch(home, { CLOCKSTITCH_TEST_STALL: '1' });
  await dispatch(page, { kind: 'create', name: 'Kept', color: 1, icon: 1, start: true });
  const creating = page.evaluate(() => window.clockstitch.backup({ kind: 'create' }));
  await eventually(async () => (await readdir(home)).includes('stalled'), 'the copy never started');
  const began = Date.now();
  const report = await page.evaluate(
    (day) => window.clockstitch.billingReport({ day, period: 'day' }, 1),
    began,
  );
  assert.equal(report.projects.length, 1);
  assert.equal((await creating).status.items.length, 1);
  const { pid } = app.process();
  await app.close();
  app = undefined;
  assert.ok(Date.now() - began < 25000, 'Quitting waited for the stalled folder');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const { pending } = JSON.parse(await readFile(config, 'utf8'));
  assert.deepEqual(pending.map(({ file }) => file).sort(), (await readdir(join(home, 'Backups'))).sort());
  assert.equal(pending.length, 2);
}

try {
  const home = join(root, 'profile');
  const temp = join(home, 'temp');
  const old = new Date(Date.now() - 2 * 86400000);
  for (const [suffix, file] of [
    ['abc123', 'Clockstitch.dmg'],
    ['def456', 'notes'],
    ['ghi789', 'Clockstitch-Setup.exe'],
  ]) {
    const path = join(temp, 'clockstitch-update-' + suffix);
    await mkdir(path, { recursive: true });
    if (suffix === 'ghi789') await mkdir(join(path, file));
    else await writeFile(join(path, file), 'fixture');
    await utimes(path, old, old);
  }
  await writeFile(join(home, 'window-state.json'), '{"width":1,"height":1}');
  await writeFile(join(home, 'appearance.txt'), 'not-a-theme');
  await writeFile(join(home, 'device-settings.json'), '{');
  const page = await launch(home);
  const { tray } = await desktopWindows(app);
  await checkRequests(page, tray);
  await checkDevice(page, tray, home);
  await tray.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await click(page, 'Time entries');
  await click(page, 'Timeline');
  await page.getByText('Add a project to see your timeline').waitFor();
  await click(page, 'Timers');
  await checkTransfers(page, home);
  await checkWindows(page, home);
  await checkTrayAndPower(page);
  const file = await checkBackups(page, home);
  await eventually(
    async () => !(await readdir(temp)).includes('clockstitch-update-abc123'),
    'old installer was retained',
  );
  assert.equal(await readFile(join(temp, 'clockstitch-update-def456', 'notes'), 'utf8'), 'fixture');
  assert.deepEqual(await readdir(join(temp, 'clockstitch-update-ghi789')), ['Clockstitch-Setup.exe']);
  await checkHistoricalEdits(page);
  await checkUnavailableServices(app, page);
  // Observe the real preload sending quit, then let the harness close the app
  // after saving the renderer counters.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeAllListeners('quit');
    ipcMain.once('quit', () => {
      globalThis.quitRequested = true;
    });
  });
  await click(page, 'Quit Clockstitch');
  await eventually(() => app.evaluate(() => globalThis.quitRequested), 'Quit request was lost');
  await saveWindowCoverage(app, 'main');
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('setup');
    ipcMain.handle('setup', () => {
      throw Error('Profile unavailable');
    });
  });
  await page.reload();
  await page
    .getByRole('alert')
    .filter({ hasText: /could not open your timers.*Profile unavailable/ })
    .waitFor();
  await saveWindowCoverage(app);
  await app.close();
  app = undefined;
  await checkAbandonedRecovery(file, home);
  await checkRecovery(file, true);
  await checkRecovery(file, false);
  await checkDamagedHistory();
  await checkStalledFolder();
  console.log(
    'Desktop request validation, CSV cancellation, window recovery, idle review, database recovery, damaged history and a stalled backup folder passed.',
  );
} catch (error) {
  await captureFailure('desktop-edges', app, error);
  throw error;
} finally {
  await clean(root, app);
}

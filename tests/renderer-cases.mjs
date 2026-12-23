// Exercise renderer races with the real preload. Hold IPC replies until the
// corresponding state, navigation or backup event has reached the window.
import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { require as tsRequire } from 'tsx/cjs/api';
import { highlightDefines } from '../scripts/highlights.mjs';
import {
  launchElectron,
  captureFailure,
  clean,
  click,
  discardChanges,
  getState,
  saveWindowCoverage,
  tempHome,
  dialogsClosed,
} from './desktop-fixture.mjs';

const home = await tempHome();
const now = new Date(2026, 6, 15, 14, 32, 15).getTime();
const env = { ...process.env, CLOCKSTITCH_DATA_DIR: home, FIXTURE_TIME: String(now) };
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  // Expose unmount only in this test build to verify subscription cleanup.
  const view = join(home, 'view');
  await cp('build', view, { recursive: true });
  const { metafile } = await build({
    metafile: true,
    stdin: {
      contents: "import { root } from './src/ui/App'; window.dispose = () => root.unmount();",
      resolveDir: process.cwd(),
    },
    platform: 'browser',
    target: 'chrome135',
    bundle: true,
    minify: true,
    outfile: join(view, 'ui.js'),
    define: { 'process.env.NODE_ENV': '"production"', ...highlightDefines() },
  });
  // Billing forms validate drafts locally. The IPC schemas and Zod's
  // complete translation catalog do not belong in either window.
  assert.ok(!Object.keys(metafile.inputs).includes('src/validation.ts'));
  const inputs = Object.values(metafile.outputs).flatMap((file) => Object.entries(file.inputs));
  const locales = inputs.filter(([path, part]) => path.includes('zod/v4/locales/') && part.bytesInOutput);
  assert.ok(
    locales.every(([path]) => path.endsWith('/en.js')),
    'Unused validation locales in renderer',
  );
  app = await launchElectron({ args: [resolve('tests/visual-app.cjs')], env });
  const page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(now);
  const initial = await getState(page);
  initial.clients = [{ id: 1, name: 'Work', access: 'ask' }];
  const status = (await page.evaluate(() => window.clockstitch.backup({ kind: 'list' }))).status;
  // Native time fields follow this computer. Switch to a 12-hour clock to check exact labels.
  const device = { ...(await page.evaluate(() => window.clockstitch.setup())).device, clock: 'system' };
  const { projects, entries } = initial;
  entries.forEach((e) => (e.note = 'Session ' + e.id));
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { value: 'Win32' }));
  await app.evaluate(
    ({ ipcMain, BrowserWindow }, { state, device }) => {
      const web = BrowserWindow.getAllWindows()[0].webContents;
      globalThis.fixture = {
        state,
        web,
        updates: [],
        history: [],
        reports: [],
        bounds: [],
        backups: [],
        actions: [],
        moves: 0,
        copies: [],
      };
      const f = globalThis.fixture;
      function defer(queue, value) {
        const reply = Promise.withResolvers();
        queue.push({ ...reply, value });
        return reply.promise;
      }
      for (const channel of ['act', 'snapshot', 'backup', 'setup', 'updates']) ipcMain.removeHandler(channel);
      ipcMain.handle('snapshot', () => f.state);
      ipcMain.handle('updates', (_, op) => defer(f.updates, op));
      ipcMain.handle('billing-report', (_, query, revision) => defer(f.reports, { query, revision }));
      ipcMain.handle('history', (_, day, revision) => defer(f.history, { day, revision }));
      ipcMain.handle('edit-bounds', (_, ...args) => defer(f.bounds, args));
      ipcMain.handle('act', (_, revision, action) => defer(f.actions, { revision, action }));
      ipcMain.handle('backup', (_, task) => defer(f.backups, task));
      ipcMain.handle('setup', () => ({
        path: 'Local storage',
        theme: 'system',
        device,
        moveToApplications: true,
      }));
      ipcMain.handle('move-to-applications', () => {
        f.moves++;
        return true;
      });
      ipcMain.handle('open-data-folder', () => {
        throw Error('Folder unavailable');
      });
      f.pages = [];
      f.plans = [];
      f.installs = [];
      ipcMain.handle('activity', (_, limit) => defer(f.pages, limit));
      ipcMain.handle('preview-undo', (_, scope, revision) => defer(f.plans, { scope, revision }));
      ipcMain.handle('install-assistant', (_, id) => defer(f.installs, id));
      ipcMain.handle('copy', (_, key, id) => {
        f.copies.push({ key, id });
        if (key === 'prompt') throw Error('Clipboard unavailable');
      });
    },
    { state: initial, device },
  );
  const go = (name) => click(page, name);
  const dialog = page.getByRole('dialog');
  const see = (text) => page.getByText(text, { exact: true }).waitFor();
  const gone = (locator) => locator.waitFor({ state: 'detached' });
  const nextFrame = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
  async function push(channel, value) {
    await app.evaluate((_, { channel, value }) => globalThis.fixture.web.send(channel, value), {
      channel,
      value,
    });
    await nextFrame();
  }
  let state = initial;
  async function update(changes, { skip = false, changed, project, projects } = {}) {
    state = { ...state, ...changes, revision: state.revision + (skip ? 2 : 1) };
    await app.evaluate((_, state) => {
      globalThis.fixture.state = state;
    }, state);
    await push(
      'state',
      skip || changed || project || projects
        ? { revision: state.revision, pending: null, changed: changed ?? [], project, projects }
        : state,
    );
    await page.locator('[data-revision="' + state.revision + '"]').waitFor();
  }
  async function pending(queue) {
    return app.evaluate((_, queue) => globalThis.fixture[queue].map(({ value }) => value), queue);
  }
  async function reply(queue, result) {
    const error = result instanceof Error ? result.message : '';
    const request = await app.evaluate(
      (_, { queue, result, error }) => {
        const request = globalThis.fixture[queue].shift();
        if (!request) throw Error('Missing ' + queue + ' request');
        if (error) request.reject(Error(error));
        else request.resolve(result);
        return request.value;
      },
      { queue, result, error },
    );
    await nextFrame();
    return request;
  }
  await page.goto(pathToFileURL(join(view, 'index.html')).href + '#main');
  await page.locator('.td').waitFor();
  await nextFrame();

  // An in-flight status reply cannot erase a newly announced update.
  await push('update-status', { stage: 'ready', current: '0.5.0', latest: '0.6.0' });
  assert.equal(await reply('updates', { stage: 'idle', current: '0.5.0' }), 'status');
  await see('Clockstitch 0.6.0 is ready.');
  await push('update-status', { stage: 'current', current: '0.6.0' });
  await gone(page.locator('.update-banner'));

  // A fresh warning and destination take precedence over stale list replies.
  const fresh = {
    ...status,
    warning: 'Needs attention',
    destination: { folder: 'Extra copies', cleanup: false },
  };
  await push('backups', fresh);
  await reply('backups', Error('late list'));
  await page.getByTitle('Settings · Needs attention').waitFor();
  await go('Settings');
  await push('backups', fresh);
  await reply('backups', { status });
  await see('Extra copies');
  assert.equal(await page.getByText(/Last copied to folder/).count(), 0);
  await go('Move to Applications');
  await go('Open data folder');
  await see('Could not open the data folder. Check your folder permissions.');
  assert.equal(await app.evaluate(() => globalThis.fixture.moves), 1);
  assert.equal(await page.getByText(/Quit Clockstitch and drag/).count(), 0);
  await go('Manage backups');
  await push('backups', fresh);
  await reply('backups', Error('late refresh'));
  await see('Needs attention');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await reply('backups', {});
  await see('Cannot read backups.');
  assert.equal(await page.getByText('No backups yet').count(), 0);
  await push('backups', { items: [], warning: '' });
  await see('No backups yet');
  await push('backups', status);
  await gone(page.getByText('No backups yet'));
  const preview = async (token) => {
    await page.getByText('Restore', { exact: true }).first().click();
    await reply('backups', {
      preview: { created: now, revision: state.revision, projects: 4, sessions: 5, running: [], token },
    });
    await see('This replaces your 2 running timers.');
    await dialog.getByText(/All assistants will disconnect/).waitFor();
  };
  const restore = dialog.getByRole('button', { name: 'Restore backup' });
  await preview('stale');
  await update({ clients: [{ ...initial.clients[0], access: 'read' }] });
  await see('Data changed. Cancel and preview this backup again.');
  assert.equal(await restore.isDisabled(), true);
  await go('Cancel');
  await preview('selected');
  await restore.evaluate((button) => {
    button.click();
    button.click();
  });
  await page.keyboard.press('Escape');
  assert.equal(await restore.isDisabled(), true);
  assert.deepEqual(await pending('backups'), [{ kind: 'restore', token: 'selected', resume: false }]);
  await reply('backups', { restored: true });
  await dialogsClosed(page);
  await see('Backup restored. Choose the new “Before restore” copy to undo this change.');
  await go('Back to Settings');
  await push('backups', fresh);
  await reply('backups', Error('late destination'));
  await see('Extra copies');
  assert.equal(await page.getByText(/Could not load the backup destination/).count(), 0);
  await go('Integrations');
  await go('Set up Work');
  await page.getByText('Advanced setup with MCP').click();
  await go('Copy test command');
  await see('Copied');
  assert.deepEqual(await app.evaluate(() => globalThis.fixture.copies), [{ key: 'helper', id: 1 }]);
  await see('Copy test command');
  console.log('Backup, restore and settings races passed');

  await go('Timers');
  await push('page', 'edit:999');
  await push('page', 'unavailable');
  assert.equal(await dialog.count(), 0);
  await page.getByRole('heading', { name: 'Timers' }).waitFor();
  // The gallery fixture disables background throttling, so signal both
  // visibility states explicitly and check that the clock catches up on return.
  const clock = page.locator('.timerow .clock').first();
  const before = await clock.innerText();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.setFixedTime(now + 60000);
  await nextFrame();
  assert.equal(await clock.innerText(), before);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await nextFrame();
  assert.notEqual(await clock.innerText(), before);
  await page.clock.setFixedTime(now);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await go('Add time');
  const hours = dialog.locator('[name=hours]');
  const start = dialog.locator('[name=start]');
  await hours.fill('1');
  await go('Set start time');
  await start.fill('23:59');
  await see('This would end in the future. Choose an earlier start or change the day.');
  await start.fill('13:30');
  await see('This overlaps another entry for the same project.');
  await go('Change day');
  const day = dialog.locator('[name=day]');
  // Clearing the day keeps the field open for typing. Leaving it empty changes nothing.
  await day.fill('');
  assert.equal(await day.inputValue(), '');
  await day.blur();
  assert.equal(await day.inputValue(), '2026-07-15');
  await day.fill('2026-07-14');
  await start.fill('23:30');
  assert.match(await dialog.locator('.time-summary').innerText(), /Jul 15/);
  await dialog.locator('[type=submit]').click();
  const saved = await reply('actions', {});
  assert.deepEqual(saved.action, {
    kind: 'save',
    projectId: 1,
    start: Date.parse('2026-07-14T23:30'),
    end: Date.parse('2026-07-15T00:30'),
    note: '',
  });
  await dialogsClosed(page);
  await see('Time entry saved');
  await gone(page.locator('.toast'));

  // Simulate losing a state event. The renderer must refresh the full snapshot.
  const since = Date.parse('2026-07-13T00:00');
  await update({ projects: [], entries: [], since }, { skip: true });
  await page.getByText(/stays in your system tray/).waitFor();
  await update({ projects, entries });
  await go('Add time');
  await hours.fill('1');
  await go('Change day');
  for (const date of ['2026-05-04', '2026-05-11', '2026-05-18']) {
    await day.fill(date);
    await nextFrame();
  }
  await reply('history', []);
  await reply('history', Error('outdated'));
  await see('Checking this week…');
  await reply('history', []);
  await dialog.locator('.time-summary').filter({ hasText: /1h/ }).waitFor();
  const archived = projects.map((p) => ({ ...p, archived: p.id === 1 }));
  await update({ projects: archived, entries: entries.slice(1) });
  await see('Choose an active project.');
  assert.equal(await dialog.locator('select[name=project] option[value="1"]').count(), 0);
  assert.equal(await hours.inputValue(), '1');
  await discardChanges(page);
  await reply('history', []);
  await go('Stop all');
  await see('Finish and save the running timer.');
  await update({ projects, entries });
  await dialogsClosed(page);
  console.log('Window state and add-time races passed');

  // Duplicate requests are suppressed per revision. A later action can
  // proceed while the first revision's acknowledgement is still in flight.
  const editLive = page.getByTitle('Edit Studio time entry');
  await editLive.click();
  const original = await start.inputValue();
  // A rename in the other window must refresh the choices without losing the draft.
  const liveNote = dialog.locator('textarea');
  await liveNote.fill('Review changes');
  await update({ projects: projects.map((p) => (p.id === 2 ? { ...p, name: 'Field work' } : p)) });
  assert.equal(
    await dialog.locator('select[name=project] option[value="2"]').textContent(),
    'Field work (already running)',
  );
  assert.equal(await liveNote.inputValue(), 'Review changes');
  assert.equal(await start.inputValue(), original);
  await update({ projects });
  await start.fill('');
  await go('Save & stop');
  assert.equal(await start.evaluate((field) => field.validity.valueMissing), true);
  assert.deepEqual(await pending('actions'), []);
  await start.fill(original);
  await go('Save & stop');
  await go('Save & stop');
  assert.equal((await pending('actions')).length, 1);
  const stopped = entries.map((e) => (e.id === 1 ? { ...e, end: now } : e));
  await update({ entries: stopped });
  await dialog.getByText('Edit running timer').waitFor();
  assert.equal((await reply('actions', {})).action.end, 'now');
  await dialogsClosed(page);
  await update({ entries });
  // Exercise both a full snapshot and a committed timer patch arriving
  // before the first click's acknowledgement.
  const stoppedResearch = entries.map((e) => (e.id === 2 ? { ...e, end: now } : e));
  for (const changed of [undefined, [stoppedResearch[1]]]) {
    await go('Stop Research');
    await update({ entries: stoppedResearch }, { changed });
    await page.getByRole('button', { name: 'Start Research', exact: true }).waitFor();
    await go('Stop Studio');
    const first = await reply('actions', {});
    await go('Stop Studio');
    const second = await reply('actions', {});
    assert.deepEqual([first.action.id, second.action.id], [2, 1]);
    assert.equal(first.revision + 1, second.revision);
    assert.deepEqual(await pending('actions'), []);
    await update({ entries });
  }
  // Showing Stop all must not move Start or Stop away from the pointer.
  const firstTimer = page.locator('.timerow .action').first();
  const timerTop = () => firstTimer.evaluate((el) => el.getBoundingClientRect().top);
  const runningTop = await timerTop();
  const finished = entries.map((e) => (e.end === null ? { ...e, end: now } : e));
  await go('Stop all');
  await dialog.getByRole('button', { name: 'Stop all', exact: true }).click();
  await update({ entries: finished }, { changed: finished.filter((_, i) => entries[i].end === null) });
  await dialogsClosed(page);
  assert.equal(await timerTop(), runningTop);

  // A stop that fails keeps the note being typed. Stopping again sends it again.
  const failedStop = 'Could not stop these timers.';
  await reply('actions', {});
  await update({ entries });
  await go('Session 1, edit note for Studio');
  const typedNote = page.getByLabel('Note for Studio', { exact: true });
  await typedNote.press('ControlOrMeta+a');
  await typedNote.pressSequentially('Words to keep');
  const notes = [{ id: 1, note: 'Words to keep' }];
  await go('Stop Studio');
  assert.deepEqual((await reply('actions', { error: failedStop })).action, { kind: 'stop', id: 1, notes });
  await see(failedStop);
  assert.equal(await typedNote.inputValue(), 'Words to keep');
  await page.getByTitle('Dismiss').click();
  await go('Stop all');
  await dialog.getByRole('button', { name: 'Stop all', exact: true }).click();
  const noted = finished.map((e) => (e.id === 1 ? { ...e, note: 'Words to keep' } : e));
  await update({ entries: noted }, { changed: noted.filter((_, i) => entries[i].end === null) });
  assert.deepEqual((await pending('actions')).at(-1).action, { kind: 'stopAll', notes });

  // An acknowledgement for an earlier dialog must not close its replacement.
  await go('New project');
  const pendingName = dialog.getByLabel('Project name');
  await pendingName.fill('New draft');
  assert.equal((await reply('actions', {})).action.kind, 'stopAll');
  assert.equal(await pendingName.count(), 1, 'Late Stop all acknowledgement dismissed the new project');
  assert.equal(await pendingName.inputValue(), 'New draft');
  assert.equal(await typedNote.count(), 0, 'A saved note closes its field');
  await discardChanges(page, () => page.keyboard.press('Escape'));
  await dialogsClosed(page);
  await update({ entries });
  assert.equal(await timerTop(), runningTop);

  // A timer can commit before its acknowledgement. A later draft belongs
  // to a different action and must survive that reply.
  await go('Stop Research');
  await update({ entries: stoppedResearch }, { changed: [stoppedResearch[1]] });
  await editLive.click();
  await liveNote.fill('Draft after stopping Research');
  assert.equal((await reply('actions', {})).action.id, 2);
  assert.equal(await liveNote.count(), 1, 'Late timer acknowledgement dismissed the editor');
  assert.equal(await liveNote.inputValue(), 'Draft after stopping Research');
  await discardChanges(page, () => page.keyboard.press('Escape'));
  await dialogsClosed(page);
  await update({ entries });

  await go('Reports');
  await go('Week');
  await page.getByTitle('Choose week').click();
  const month = page.getByLabel('Jump to month');
  // A cleared field stays open for typing. Leaving it shows the current month again.
  await month.fill('');
  assert.equal(await month.inputValue(), '');
  await month.blur();
  assert.equal(await month.inputValue(), '2026-07');
  await page.keyboard.press('Escape');
  await go('Time entries');
  // Travel without replacing the entry or advancing the clock. Both the
  // list and its timeline must pick up the new clock format on focus.
  await push('device', { ...device, clock: '12' });
  const session = await page.context().newCDPSession(page);
  const startUTC = Date.UTC(2026, 6, 15, 15);
  await page.clock.setFixedTime(startUTC + 3600000);
  await update({ since: undefined, entries: [{ ...entries[2], start: startUTC, end: startUTC + 1800000 }] });
  try {
    for (const timezoneId of ['UTC', 'America/Chicago', 'UTC']) {
      await session.send('Emulation.setTimezoneOverride', { timezoneId });
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await nextFrame();
      const range = timezoneId === 'UTC' ? '3:00 PM – 3:30 PM' : '10:00 AM – 10:30 AM';
      assert.equal(await page.locator('.entry .range').innerText(), range);
      await go('Timeline');
      assert.equal(await page.locator('.block').getAttribute('title'), 'Planning · ' + range);
      await go('List');
    }
  } finally {
    await session.send('Emulation.setTimezoneOverride', { timezoneId: '' });
    await session.detach();
    await page.clock.setFixedTime(now);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await push('device', device);
    await update({ entries, since });
  }
  const date = page.getByLabel('Choose day');
  await date.fill('');
  assert.equal(await date.inputValue(), '');
  await date.blur();
  assert.equal(await date.inputValue(), '2026-07-15');
  for (const value of ['2026-05-04', '2026-05-11', '2026-05-18']) {
    await date.fill(value);
    await nextFrame();
  }
  await reply('history', Error('stale error'));
  await reply('history', []);
  await see('Loading entries…');
  await go('New project');
  await page.getByLabel('Project name').fill('Delayed');
  await page.getByLabel('Start timer now').check();
  await go('Create project');
  const conflict = page.getByRole('dialog', { name: 'Time is still running' });
  await conflict.waitFor();
  const past = Date.parse('2026-05-18T14:00');
  const historicalRows = [
    { id: 10, projectId: 3, start: past, end: past + 60000, note: 'One' },
    { id: 11, projectId: 4, start: past, end: past + 60000, note: 'Two' },
    { id: 12, projectId: 2, start: past, end: null, note: 'Outside the history window' },
  ];
  await reply('history', historicalRows);
  await conflict.getByRole('button', { name: 'Cancel' }).click();
  await discardChanges(page);
  const rows = page.locator('.project.entry');
  assert.equal(await rows.count(), 2);
  assert.match(await rows.first().innerText(), /Two/);
  // Going back to an unchanged week reuses its committed rows.
  await date.fill('2026-05-25');
  await see('Loading entries…');
  await reply('history', []);
  await see('No entries this day');
  await date.fill('2026-05-18');
  await see('One');
  await nextFrame();
  assert.deepEqual(await pending('history'), []);
  // A refresh can finish after the user starts typing in an old week.
  // Keep the draft through loading, failure and a retry of the same entry.
  await page.getByText('One', { exact: true }).click();
  const draft = dialog.locator('textarea');
  await draft.fill('Unsubmitted note');
  const saveEntry = dialog.getByRole('button', { name: 'Save', exact: true });
  const minute = 60000;
  await hours.fill('1');
  await nextFrame();
  assert.equal(await saveEntry.isDisabled(), true);
  assert.deepEqual(await pending('bounds'), [[3, 10, past, past + minute, state.revision]]);
  await update({});
  // A late reply for the previous revision cannot re-enable Save.
  await reply('bounds', { earliest: 0, latest: now });
  assert.equal(await saveEntry.isDisabled(), true);
  assert.equal(await draft.inputValue(), 'Unsubmitted note');
  await reply('history', Error('History unavailable'));
  await reply('bounds', Error('History changed'));
  assert.equal(await saveEntry.isDisabled(), true);
  assert.equal(await draft.inputValue(), 'Unsubmitted note');
  await update({});
  await reply('history', historicalRows);
  await reply('bounds', Error('Unavailable'));
  await go('Try again');
  await nextFrame();
  await reply('bounds', { earliest: past - 30 * minute, latest: past + 20 * minute });
  await dialog.getByRole('button', { name: 'Use 31 min (maximum)' }).waitFor();
  assert.equal(await draft.inputValue(), 'Unsubmitted note');
  // Once the refreshed week confirms a conflicting edit, explain it and keep the draft.
  await update({});
  await reply('history', [{ ...historicalRows[0], end: past + 120000, note: 'Changed elsewhere' }]);
  const changedAlert = dialog.getByRole('alert').filter({ hasText: 'changed while you were editing' });
  await changedAlert.getByText('Changed elsewhere').waitFor();
  await changedAlert.getByText('saving replaces the new time and note with yours').waitFor();
  assert.equal(await saveEntry.isDisabled(), true);
  assert.equal(await draft.inputValue(), 'Unsubmitted note');
  await reply('bounds', { earliest: 0, latest: now });
  await go('Load new values');
  await gone(changedAlert);
  assert.equal(await draft.inputValue(), 'Changed elsewhere');
  await go('Cancel');
  await dialogsClosed(page);
  await see('Changed elsewhere');
  assert.deepEqual(await pending('actions'), []);

  // Removing time away can end an old timer before the live window and start a
  // new one in the same change. The old week must show the entry only once.
  const ended = { ...historicalRows[0], end: past + 180000, note: 'Ended before leaving' };
  const resumed = { id: 90, projectId: 3, start: now - 60000, end: null, note: '' };
  await update({ entries: [resumed, ...state.entries] }, { changed: [resumed, ended] });
  await reply('history', [ended]);
  await see('Ended before leaving');
  assert.equal(await rows.count(), 1);
  await update({ entries: state.entries.slice(1) });
  await reply('history', [ended]);

  await go('Today');
  console.log('Command ordering and stale history passed');

  // Include a very short adjacent entry and a zero-duration stopped timer.
  const adjacent = {
    ...entries[0],
    id: 20,
    start: entries[0].start - 2648,
    end: entries[0].start,
    note: 'Adjacent',
  };
  const instant = { ...entries[1], id: 21, start: now - 3600000, end: now - 3600000, note: 'Instant' };
  const timeline = [...entries, adjacent, instant].sort((a, b) => b.start - a.start);
  await update({ projects: projects.map((p) => ({ ...p, archived: p.id === 4 })), entries: timeline });
  await go('Timeline');
  // A digit typed into the date field belongs to the picker, not a timer.
  await date.evaluate((input) =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })),
  );
  assert.equal(await date.inputValue(), '2026-07-15');
  await page.locator('main h1').focus();
  await page.keyboard.press('9');
  assert.deepEqual(await pending('actions'), []);
  await go('Studio · 2 time entries');
  await dialog.getByText('Running', { exact: false }).waitFor();
  await go('Close');
  await page.locator('button.block[title^="Operations"]').click();
  assert.equal(await dialog.locator('option:checked').innerText(), 'Operations');
  await go('Delete');
  await page
    .getByRole('dialog', { name: 'Delete time entry?' })
    .getByRole('button', { name: 'Delete' })
    .click();
  assert.deepEqual((await reply('actions', {})).action, { kind: 'delete', id: 5 });
  await see('Time entry deleted');
  assert.equal(await page.locator('.undo-notice').count(), 0);
  await go('List');
  await page.getByText('Adjacent', { exact: true }).click();
  assert.match(await dialog.locator('.time-preview').innerText(), /\b2[.,]648s recorded/);
  await go('Cancel');
  await page.getByText('Instant', { exact: true }).click();
  assert.match(await dialog.locator('.time-preview').innerText(), /\b0s recorded/);
  await go('Cancel');
  await page.getByText('Session 4').click();
  assert.equal(await dialog.locator('option').count(), 3);
  await hours.fill('3.5');
  await dialog.getByText(/Moved the start earlier.*to avoid another entry/).waitFor();
  await go('Save');
  const shifted = (await reply('actions', {})).action;
  assert.equal(shifted.start, entries[3].end - 210 * minute);
  assert.equal(shifted.end, entries[3].end);
  await page.getByText('Session 3').click();
  await hours.fill('5');
  await dialog.getByText(/Moved the start earlier.*future/).waitFor();
  // A programmatic change can exceed the keyboard's maxlength. Reject a
  // duration at the Date limit when adding it to a nonzero start overflows.
  await dialog.locator('[name=minutes]').fill('0');
  await hours.evaluate((input) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2400000000');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await dialog.getByText(/No open time fits/).waitFor();
  await hours.fill('');
  await go('Adjust times');
  assert.notEqual(await start.inputValue(), '');
  const exactEnd = dialog.locator('[name=end]');
  await exactEnd.fill('2026-07-15T15:00');
  await go('Save');
  await see('Times cannot be in the future.');
  assert.match(await exactEnd.inputValue(), /^2026-07-15T15:00(:00)?$/);
  assert.deepEqual(await pending('actions'), []);
  await discardChanges(page);
  await page.getByText('Instant').click();
  await go('Adjust times');
  await go('Save');
  const { action } = await reply('actions', {});
  assert.equal(action.start, instant.start);
  assert.equal(action.end, instant.start);

  await push('device', { ...device, clock: '12' });
  // Editing the same stopped entry from Timeline and List uses one preview.
  const recent = { id: 22, projectId: 3, start: now - 15 * minute, end: now, note: 'Just stopped' };
  await update({ entries: [recent, entries[1]] });
  await go('Timeline');
  await page.locator('button.block[title^="Planning"]').click();
  const minutes = dialog.locator('[name=minutes]');
  await minutes.fill('30');
  const previewText = await dialog.locator('.time-preview').innerText();
  assert.match(previewText, /2:02:15\s*PM – 2:32:15\s*PM/);
  assert.match(previewText, /Moved the start earlier by 15 min to avoid a future end time/);
  // Waiting to save must not change which endpoint stays fixed.
  await page.clock.setFixedTime(now + 30 * minute);
  await draft.fill('Keep this stop');
  await go('Save');
  const corrected = (await reply('actions', {})).action;
  assert.equal(corrected.start, now - 30 * minute);
  assert.equal(corrected.end, now);
  assert.equal(corrected.note, 'Keep this stop');
  await page.clock.setFixedTime(now);
  await go('List');
  const previous = { ...recent, id: 23, start: now - 45 * minute, end: now - 20 * minute, note: 'Earlier' };
  await update({ entries: [recent, entries[1], previous] });
  await page.getByText('Just stopped', { exact: true }).click();
  await draft.fill('Keep this draft');
  await minutes.fill('30');
  await dialog
    .getByText(/Only 20 minutes fit before 2:32:15\s*PM\. The requested duration would end in the future/)
    .waitFor();
  assert.ok(await saveEntry.isDisabled());
  await minutes.press('Enter');
  assert.deepEqual(await pending('actions'), []);
  assert.equal(await minutes.inputValue(), '30');
  await go('Use 20 min (maximum)');
  await nextFrame();
  assert.ok(await saveEntry.evaluate((button) => button === document.activeElement));
  assert.equal(await minutes.inputValue(), '20');
  assert.equal(await draft.inputValue(), 'Keep this draft');
  assert.deepEqual(await pending('actions'), []);
  await go('Save');
  const maximum = (await reply('actions', { error: 'History changed. Review this entry.' })).action;
  assert.equal(maximum.start, previous.end);
  assert.equal(maximum.end, now);
  await see('History changed. Review this entry.');
  assert.equal(await draft.inputValue(), 'Keep this draft');
  // An external correction of just the start is explained and blocks Save. The draft stays.
  await update({ entries: [{ ...recent, start: recent.start + minute }, entries[1], previous] });
  await dialog.getByRole('alert').filter({ hasText: 'changed while you were editing' }).waitFor();
  assert.ok(await saveEntry.isDisabled());
  assert.equal(await draft.inputValue(), 'Keep this draft');
  assert.deepEqual(await pending('actions'), []);
  await discardChanges(page);
  await dialogsClosed(page);
  await push('device', device);
  console.log('Duration previews, exact time validation and stale edits passed');

  await go('Projects');
  // A second move of the same project can precede the first acknowledgement.
  const handle = page.getByRole('button', { name: 'Move Studio', exact: true });
  const order = () =>
    page.evaluate(() => [...document.querySelectorAll('.project .name')].map((el) => el.textContent));
  await handle.waitFor();
  const studioOrder = await order();
  const away = studioOrder.indexOf('Studio') ? 'ArrowUp' : 'ArrowDown';
  await handle.press(away);
  await page.waitForFunction((names) => {
    const now = [...document.querySelectorAll('.project .name')].map((el) => el.textContent);
    return now.join() !== names.join();
  }, studioOrder);
  const ids = (names) => names.map((name) => state.projects.find((p) => p.name === name).id);
  const [{ action: first }] = await pending('actions');
  assert.equal(first.kind, 'reorder');
  assert.notDeepEqual(first.ids, ids(studioOrder));
  // The committed order arrives before the first acknowledgement.
  const placed = (list) => state.projects.map((p) => ({ ...p, position: list.indexOf(p.id) }));
  const unmoved = state.projects;
  const committed = placed(first.ids);
  await update({ projects: committed }, { projects: committed });
  await handle.press(away === 'ArrowUp' ? 'ArrowDown' : 'ArrowUp');
  const moved = await reply('actions', {});
  const back = await reply('actions', {});
  assert.deepEqual(back.action.ids, ids(studioOrder));
  assert.equal(back.revision, moved.revision + 1);
  await update({ projects: unmoved }, { projects: unmoved });
  assert.deepEqual(await order(), studioOrder);

  await go('Archived');
  await go('Restore');
  await reply('actions', { error: 'Cannot restore this project' });
  await see('Cannot restore this project');
  assert.equal(
    await page.getByRole('button', { name: 'Archived', exact: true }).getAttribute('aria-pressed'),
    'true',
  );
  console.log('Timeline, edit validation and archive failures passed');

  await go('Settings');
  await reply('backups', { status });
  await go('Integrations');
  await go('Recent activity');
  await see('No assistant changes yet.');
  await go('Assistants');
  const grok = { id: 1, name: 'Grok Bot', assistant: 'grok', access: 'read', connected: true };
  const cli = { id: 2, name: 'Work', assistant: 'codex', access: 'ask', connected: false };
  await update({ clients: [grok, cli], projects, entries });
  await go('Set up Grok Bot');
  await page.getByText(/can only read data/).waitFor();
  await update({ clients: [{ ...grok, access: 'ask' }, cli], projects: [], entries: [] });
  await page.getByText(/Create a project called Studio/).waitFor();
  await go('Close setup for Grok Bot');
  await go('Set up Work');
  await see('Connect with Codex');
  await go('Copy install command');
  await see('Copy failed. Try again.');
  for (const [assistant, app] of [
    ['cursor', 'Cursor'],
    ['vscode', 'VS Code'],
    ['claudeDesktop', 'Claude Desktop'],
  ]) {
    await update({ clients: [grok, { ...cli, assistant }] });
    await see('Connect with ' + app);
    await page.getByText(/asks before (adding it|installing)\. Clockstitch does not change/).waitFor();
    await go('Open in ' + app);
    assert.equal(await reply('installs', 'opened'), 2);
    await see('Finish the setup in ' + app + '.');
    await go('Open in ' + app);
    await reply('installs', 'failed');
    await page.getByText('Could not open ' + app, { exact: false }).waitFor();
  }
  await go('Open in Claude Desktop');
  await reply('installs', 'folder');
  await page.getByText(/opened the folder with the extension file/).waitFor();
  await go('Open in Claude Desktop');
  await reply('installs', Error('This connection no longer exists.'));
  await page.getByText(/Could not open Claude Desktop/).waitFor();
  await update({ clients: [grok, { id: 2, name: 'Work', access: 'ask' }], projects, entries });
  await see('Finish setup in your assistant');

  await go('Add assistant');
  const assistant = page.getByLabel('Assistant', { exact: true });
  const nickname = page.getByLabel('Assistant name');
  await assistant.selectOption('grok');
  assert.equal(await nickname.inputValue(), 'Grok Bot 2');
  await assistant.selectOption('other');
  assert.equal(await nickname.inputValue(), '');
  await nickname.fill('Personal');
  await assistant.selectOption('codex');
  assert.equal(await nickname.inputValue(), 'Personal');
  await go('Connect assistant');
  const connect = await reply('actions', { error: 'Name already used' });
  assert.deepEqual(connect.action, { kind: 'connect', name: 'Personal', assistant: 'codex', access: 'ask' });
  await see('Name already used');
  await go('Cancel');
  await go('Disconnect all assistants');
  await go('Disconnect all');
  const disable = await reply('actions', { error: 'Access could not be disabled' });
  assert.deepEqual(disable.action, { kind: 'disconnectAll' });
  await dialog.getByText(/disconnects all assistants/).waitFor();
  await go('Cancel');
  await page.getByRole('button', { name: 'Set up Grok Bot' }).waitFor();
  await page.getByRole('button', { name: 'Set up Work' }).waitFor();
  console.log('Assistant naming, setup, clipboard and permission failures passed');

  await go('Recent activity');
  const started = {
    id: 1,
    source: 'Work',
    project: 'Studio',
    op: 'start',
    start: now - 60000,
    end: null,
    automatic: true,
    undone: false,
    at: now,
    canUndo: true,
  };
  await update({ activity: [started] });
  await go('Undo Started timer for Studio');
  await go('Cancel');
  assert.deepEqual(await pending('actions'), []);
  await go('Undo Started timer for Studio');
  await go('Discard time');
  assert.equal((await reply('actions', {})).action.id, 1);
  await dialogsClosed(page);
  for (const [overlap, label] of [
    [undefined, 'Resume timer'],
    ['recorded', 'Count overlap and resume'],
  ]) {
    await update({ activity: [{ ...started, id: 2, op: 'stop', end: overlap ? now : null, overlap }] });
    await go('Undo Stopped timer for Studio');
    if (overlap) await dialog.getByText(/Another project already has time/).waitFor();
    await go(label);
    const undo = await reply('actions', {});
    assert.equal(undo.action.kind, 'undoAutomatic');
    assert.equal(undo.action.overlap, overlap);
    await dialogsClosed(page);
  }
  // The state carries 30 changes. Older ones load on demand and follow later revisions.
  const row = (id, extra) => ({
    ...started,
    id,
    op: 'add',
    end: now,
    clientId: 1,
    source: 'Grok Bot',
    project: 'Change ' + id,
    ...extra,
  });
  const newest = Array.from({ length: 30 }, (_, i) => row(90 - i));
  const earlier = Array.from({ length: 50 }, (_, i) => row(60 - i));
  await update({ activity: newest, clients: [{ ...grok, access: 'routine' }] });
  const shown = page.locator('.assistant-row');
  assert.equal(await shown.count(), 30);
  await go('Show more');
  assert.equal(await reply('pages', Error('Unavailable')), 80);
  await see('Could not load older changes. Try again.');
  await go('Show more');
  assert.equal(await reply('pages', { rows: [...newest, ...earlier, row(10)], more: false }), 130);
  assert.equal(await shown.count(), 81);
  assert.equal(await page.getByText('Could not load older changes', { exact: false }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Show more' }).count(), 0);
  await go('Undo Added 0h 01m for Change 40');
  assert.equal((await reply('actions', {})).action.id, 40);
  await update({ activity: newest });
  await reply('pages', {
    rows: [
      ...newest,
      ...earlier.map((r) => (r.id === 40 ? { ...r, undone: true, canUndo: false } : r)),
      row(10),
    ],
    more: false,
  });
  assert.equal(await shown.count(), 81);
  await shown.filter({ hasText: 'Change 40' }).getByText('Undone').waitFor();

  await go('Undo several');
  await dialog.getByText('Checking changes…').waitFor();
  const plan = { add: 0, timers: 0, running: 0, create: 0, stopped: 0, changed: 0 };
  const undoButton = dialog.getByRole('button', { name: /^Undo / });
  let undoRequest = await reply('plans', plan);
  assert.deepEqual(undoRequest.scope, { source: 'Grok Bot', client: 1, since: now - 3600000 });
  assert.equal(undoRequest.revision, state.revision);
  await dialog.getByText('There is nothing to undo here.').waitFor();
  assert.ok(await undoButton.isDisabled());
  await dialog.getByLabel('Since').selectOption('custom');
  await dialog.getByLabel('Date and time').fill('');
  await dialog.getByText('Choose a date and time.').waitFor();
  await app.evaluate(() => (globalThis.fixture.plans.length = 0));
  await dialog.getByLabel('Since').selectOption('week');
  // Never offer the counts from an earlier choice while the new ones load.
  assert.ok(await undoButton.isDisabled());
  undoRequest = await reply('plans', { add: 41, timers: 1, running: 1, create: 0, stopped: 2, changed: 1 });
  assert.equal(undoRequest.scope.since, now - 7 * 86400000);
  await dialog.getByText('41 added time entries').waitFor();
  await dialog.getByText('1 running timer, including the time so far').waitFor();
  await dialog.getByText('1 change will stay because the records have changed since.').waitFor();
  await dialog.getByText(/2 stopped timers will stay stopped/).waitFor();
  await update({ activity: newest });
  await app.evaluate(() => (globalThis.fixture.pages.length = 0));
  assert.ok(await undoButton.isDisabled());
  await reply('plans', Error('Activity changed'));
  await dialog.getByText(/Could not check these changes/).waitFor();
  await dialog.getByLabel('Since').selectOption('today');
  await reply('plans', { ...plan, create: 1 });
  await go('Undo 1 change');
  const undone = await reply('actions', {});
  assert.deepEqual(undone.action, {
    kind: 'undoSince',
    source: 'Grok Bot',
    client: 1,
    since: new Date(2026, 6, 15).getTime(),
  });
  await dialogsClosed(page);
  await see('Automatic changes undone');
  console.log('Older activity and bulk undo passed');
  // Assistant times follow the clock chosen in Settings too.
  const asked = { id: 'clock', source: 'Work', expires: now + 60000, op: 'edit', projectId: projects[0].id };
  for (const [clock, time, typed] of [
    ['12', /2:3[12](:\d\d)?\sPM/, '1:05 PM'],
    ['24', /14:3[12]/, '13:05'],
  ]) {
    await push('device', { ...device, clock });
    await update({ activity: [started] });
    const row = page.locator('.assistant-row');
    await row.getByText(time).waitFor();
    if (clock === '24') assert.doesNotMatch(await row.innerText(), /PM/);
    await go('Undo several');
    await dialog.getByLabel('Since').selectOption('custom');
    const group = dialog.getByRole('group', { name: 'Date and time' });
    if (await group.count()) {
      await group.getByLabel('Date and time date').fill('2026-07-14');
      await group.getByLabel('Date and time time').fill(typed);
    } else await dialog.getByLabel('Date and time').fill('2026-07-14T13:05');
    await nextFrame();
    const last = await app.evaluate(() => globalThis.fixture.plans.splice(0).at(-1).value.scope.since);
    assert.equal(last, new Date(2026, 6, 14, 13, 5).getTime());
    await go('Cancel');
    await dialogsClosed(page);
    await update({
      pending: { ...asked, entryId: 1, start: now - 60000, end: now - 30000, previousEnd: now },
    });
    const copy = dialog.locator('.dialogcopy').first();
    await copy.getByText(time).waitFor();
    if (clock === '24') assert.doesNotMatch(await copy.innerText(), /PM/);
    await update({ pending: null });
    await dialogsClosed(page);
  }
  await push('device', device);
  for (const [extra, text] of [
    [
      { end: now, note: 'New text', replacesNote: true },
      /The time stays unchanged\. The note below replaces/,
    ],
    [{ end: now, note: '', replacesNote: true }, /This removes the current note/],
    [{ end: now, note: '', replacesNote: false }, /There is no note to remove/],
    [
      { end: now - 5000, note: 'New text', replacesNote: false, overlap: true },
      /This overlaps another project/,
    ],
    [{ end: now, limited: true }, /reached its limit of 100 automatic changes an hour or 300 a day/],
  ]) {
    await update({
      pending: {
        id: 'note',
        source: 'Work',
        expires: now + 125000,
        op: 'edit',
        projectId: projects[0].id,
        entryId: 1,
        start: now - 60000,
        previousEnd: now,
        ...extra,
      },
    });
    await dialog.getByText(text).waitFor();
    await dialog.getByText('Expires in 2m 5s').waitFor();
    assert.equal(await dialog.locator('.request-note').count(), extra.note ? 1 : 0);
    await update({ pending: null });
    await dialogsClosed(page);
  }
  await update({
    pending: {
      id: 'started',
      source: 'Work',
      expires: now + 30000,
      op: 'start',
      projectId: projects[2].id,
      note: '<b>Plan</b>',
    },
  });
  // Text from an assistant is shown exactly as text.
  await dialog.locator('.request-note').getByText('<b>Plan</b>', { exact: true }).waitFor();
  await update({ pending: null });
  await dialogsClosed(page);
  for (const [op, warning] of [
    ['add', /This overlaps another project/],
    ['edit', /The note stays unchanged/],
    ['delete', /This also deletes the note/],
  ]) {
    const request = {
      id: op,
      source: 'Work',
      expires: now + 30000,
      op,
      projectId: projects[0].id,
      start: now - 60000,
      end: now,
    };
    await update({
      pending:
        op === 'add' ? { ...request, overlap: true } : { ...request, entryId: 1, previousEnd: now - 10000 },
    });
    await dialog.getByText(warning).waitFor();
    // A click meant for an earlier request must not approve this one.
    const early = await page.evaluate(() => {
      const [deny, allow] = [...document.querySelectorAll('dialog[open] .right button')].slice(-2);
      return { deny: deny.disabled, allow: allow.disabled };
    });
    assert.deepEqual(early, { deny: false, allow: true });
    await go(op === 'delete' ? 'Delete entry' : 'Allow once');
    const answer = await reply('actions', {});
    assert.deepEqual(answer.action, { kind: 'answer', request: op, decision: 'allow' });
    await update({ pending: null });
    await dialogsClosed(page);
  }
  // An assistant can be disconnected before the reply reaches this window.
  // A denied request must never be announced as a successful timer change.
  await update({
    pending: {
      id: 'disconnect',
      source: 'Work',
      expires: now + 30000,
      op: 'stop',
      projectId: projects[0].id,
      note: 'Fixed login',
    },
  });
  await dialog.locator('.request-note', { hasText: 'Fixed login' }).waitFor();
  await go('Deny & disconnect');
  await update({ pending: null, clients: [] });
  await dialogsClosed(page);
  assert.deepEqual((await reply('actions', {})).action, {
    kind: 'answer',
    request: 'disconnect',
    decision: 'disconnect',
  });
  await nextFrame();
  assert.equal(
    await page.locator('[role="status"] .toast').innerText(),
    'Request denied and assistant disconnected',
  );
  console.log('Assistant undo and entry request confirmations passed');

  // Check Chromium's accessibility tree before scrolling or focusing a row.
  // Keyboard focus alone can reveal content that a screen reader cannot find.
  const many = Array.from({ length: 80 }, (_, i) => ({
    ...projects[0],
    id: i + 1,
    name: 'Sample ' + (i + 1),
  }));
  await go('Timers');
  await update({
    projects: many,
    entries: many.map(({ id }) => ({ id, projectId: id, start: now - 60000, end: now, note: 'Note ' + id })),
  });
  const accessibility = await page.context().newCDPSession(page);
  try {
    await accessibility.send('Accessibility.enable');
    for (const screen of ['Timers', 'Time entries', 'Timeline', 'Projects', 'Reports']) {
      if (screen !== 'Timers') await go(screen);
      await nextFrame();
      const { nodes } = await accessibility.send('Accessibility.getFullAXTree');
      const role = screen === 'Reports' ? 'StaticText' : 'button';
      const names = new Set(
        nodes.filter((n) => !n.ignored && n.role.value === role).map((n) => n.name?.value),
      );
      const check = (label) =>
        assert.ok(names.has(label), screen + ' is missing ' + label + ' from the accessibility tree');
      for (const { id, name } of many) {
        if (screen === 'Reports') check(name);
        else if (screen === 'Time entries') {
          check(name + ' Note ' + id);
          check('Edit ' + name + ' time entry');
        } else {
          check('Start ' + name);
          if (screen === 'Projects') {
            check(name);
            check('Archive ' + name);
            check('Move ' + name);
            check('Edit ' + name);
          }
        }
      }
    }
  } finally {
    await accessibility.detach();
  }
  console.log('Offscreen controls and labels passed');

  // Keep the same project visible in both weeks. Its disclosure must
  // close even though its button and summary can be reused.
  const prior = now - 7 * 86400000;
  await update({
    since: undefined,
    entries: [state.entries[0], { ...state.entries[0], id: 81, start: prior - 120000, end: prior }],
  });
  await go('Week');
  const weeklyProject = page.locator('.time-project > summary');
  await weeklyProject.press('Enter');
  await page.locator('.time-project[open] .report-day').waitFor();
  await page.getByTitle('Previous week').click();
  await gone(page.locator('.time-project[open]'));
  assert.match(await weeklyProject.innerText(), /2m|2 min/);
  await page.getByTitle('Next week').click();
  assert.equal(await page.locator('.time-project[open]').count(), 0);

  const { report } = tsRequire('../src/billing-report.ts', import.meta.url);
  const calculated = page.locator('.reporthead');
  async function completeReport(time = now) {
    await see('Calculating report…');
    await nextFrame();
    const requests = await pending('reports');
    assert.equal(requests.length, 1);
    const [{ query, revision }] = requests;
    assert.equal(revision, state.revision);
    assert.equal(query.period, 'month');
    await reply('reports', report(state, query, time));
    await calculated.waitFor();
  }
  await go('Month');
  await see('Calculating report…');
  await nextFrame();
  await reply('reports', Error('Unavailable'));
  await go('Try again');
  await completeReport();
  await go('Day');
  await go('Month');
  await calculated.waitFor();
  assert.deepEqual(await pending('reports'), []);
  // Neither a new committed revision nor an active timer can use that copy.
  await update({ entries: [{ ...state.entries[0], end: null }] });
  await completeReport();
  await go('Day');
  await go('Month');
  await completeReport();
  await update({ entries: [] });
  await completeReport();
  await go('Day');
  const tomorrow = now + 86400000;
  await page.clock.setFixedTime(tomorrow);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await go('Month');
  await completeReport(tomorrow);
  console.log('Report retries, reuse, timer changes and date rollover passed');

  // A budget alert is only sent once. Hold it until the window is visible and
  // keep it after an ordinary message has gone.
  const budget = {
    period: 'month',
    basis: 'tracked',
    minutes: 60,
    overage: 'warn',
    thresholds: [],
    desktop: true,
  };
  const terms = { billable: false, rate: null, currency: 'USD', rounding: null, budget };
  const billing = {
    defaults: [],
    policies: [{ projectId: 1, effective: '2026-01-01', terms }],
    reviews: [],
    hideAmounts: false,
  };
  await update({ billing });
  await completeReport(tomorrow);
  const show = (hidden) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await show(true);
  await push('budget-update', {
    revision: state.revision,
    day: new Date(tomorrow).setHours(0, 0, 0, 0),
    meters: [],
    alerts: [{ projectId: 1, key: 'over', message: '1h 05m of 1h tracked', desktop: true }],
  });
  const notice = page.locator('.budget-notice');
  assert.equal(await notice.count(), 0);
  await show(false);
  await notice.filter({ hasText: state.projects[0].name + ' · 1h 05m of 1h tracked' }).waitFor();
  await go('Settings');
  await page.getByRole('switch', { name: 'Show seconds' }).click();
  await reply('actions', { error: 'Try that again.' });
  await see('Try that again.');
  // Dismissing a message leaves the budget alert in place.
  const messages = page.locator('.toast');
  while (await messages.count()) {
    const shown = await messages.count();
    await messages.first().getByRole('button', { name: 'Dismiss' }).click();
    await page.waitForFunction((n) => document.querySelectorAll('.toast').length < n, shown);
  }
  assert.equal(await notice.count(), 1);
  await go('Dismiss budget alert');
  await gone(notice);
  console.log('Lasting budget alerts passed');

  // Approving time in a billed period says what it will not change.
  const began = tomorrow - 7200000;
  const request = {
    id: '6dbf5b8e-2f0e-4bb4-8f0a-2a4b3a5f2a10',
    source: 'Work',
    expires: tomorrow + 60000,
    op: 'add',
    projectId: 1,
    start: began,
    end: began + 3600000,
    overlap: false,
  };
  const lock = { id: 1, projectId: 1, start: '2026-07-16', end: '2026-07-16', created: began, entries: '' };
  const billed = (from, until) => ({ ...billing, locks: [{ ...lock, from, until }] });
  await update({ billing: billed(began, tomorrow), pending: request });
  await dialog.getByText(/You already marked this period as billed\./).waitFor();
  await update({ billing: billed(began - 3600000, began) });
  await dialog.getByText(/You already marked another part of this day as billed\./).waitFor();
  await update({ billing });
  await gone(dialog.getByText(/marked/));
  await update({ pending: null });
  await dialogsClosed(page);

  await page.evaluate(() => window.dispose());
  await gone(page.locator('.td'));
  await saveWindowCoverage(app);
} catch (error) {
  await captureFailure('renderer-cases', app, error);
  throw error;
} finally {
  await clean(home, app);
}

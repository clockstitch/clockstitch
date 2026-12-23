import assert from 'node:assert/strict';
import { click, discardChanges, getState, saveWindowCoverage } from './desktop-fixture.mjs';

// Use local dates so these remain overnight entries regardless of the OS time zone.
export async function checkHistoricalEdits(page) {
  const go = (name) => click(page, name);
  const act = async (action) => {
    const reply = await page.evaluate(async (action) => {
      const api = window.clockstitch;
      return api.dispatch((await api.get()).revision, action);
    }, action);
    assert.equal(reply.error, undefined);
  };
  const [live] = (await getState(page)).entries;
  await act({ ...live, kind: 'save', start: Date.now() - 86400000 });
  await act({ kind: 'create', name: 'Other', color: 2, icon: 0, start: false, pinned: false });
  await go('Timers');
  await go('Settings');
  await go('Integrations');
  await go('Connect an assistant');
  await page.getByLabel('Assistant name').fill('Local helper');
  await go('Connect assistant');
  await page.getByText('Can’t connect?').click();
  await go('Test local helper');
  await page.getByText('The local helper is working. Ask your assistant to check the connection.').waitFor();
  assert.equal((await getState(page)).clients[0].connected, false);
  await go('Timers');
  await go('Start Other');
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/Since /).waitFor();
  await go('Cancel');
  for (const [start, end, note] of [
    // Outside Monday's history response but still limits a backward edit.
    ['14T23:00', '14T23:30', 'Prior week'],
    ['14T23:59', '15T00:01', 'Overnight'],
    ['15T00:01', '15T00:02', 'Adjacent'],
    ['15T23:00', '16T01:00', 'Late'],
  ]) {
    await act({
      kind: 'save',
      projectId: 1,
      start: Date.parse('2024-01-' + start),
      end: Date.parse('2024-01-' + end),
      note,
    });
  }
  await go('Time entries');
  const date = page.getByLabel('Choose day');
  await date.fill('2024-01-15');
  await page.getByText('Overnight').waitFor();
  assert.equal(await page.locator('.project.entry').count(), 3);
  await page.getByText(/Earlier –/).waitFor();
  await page.getByText(/– Next day/).waitFor();
  await go('Timeline');
  await page.locator('.linetitle .name').first().click();
  await dialog.getByText('Edit project').waitFor();
  await go('Cancel');
  const group = page.getByRole('button', { name: 'Local · 2 time entries' });
  await group.click();
  assert.equal(await dialog.locator('.entry-choice').count(), 2);
  await page.keyboard.press('Escape');
  await group.click();
  await dialog.getByText(/Overnight/).click();
  const hours = page.getByLabel('Hours', { exact: true });
  const minutes = page.getByLabel('Minutes', { exact: true });
  await minutes.fill('15');
  await dialog.getByText(/Moved the start earlier.*to avoid another entry/).waitFor();
  await go('Adjust times');
  assert.match(await dialog.locator('input[name=start]').inputValue(), /^2024-01-14T23:46(:00)?$/);
  assert.match(await dialog.locator('input[name=end]').inputValue(), /^2024-01-15T00:01(:00)?$/);
  await go('Use hours and minutes');
  await hours.fill('1.5');
  assert.equal(await minutes.inputValue(), '');
  await dialog
    .getByRole('alert')
    .filter({ hasText: /overlaps another entry/ })
    .waitFor();
  const saveEdit = dialog.getByRole('button', { name: 'Save', exact: true });
  assert.ok(await saveEdit.isDisabled());
  await hours.press('Enter');
  await dialog.getByRole('button', { name: 'Use 31 min (maximum)' }).waitFor();
  await dialog.locator('select[name=project]').selectOption({ label: 'Other' });
  await minutes.fill('5');
  assert.ok(await saveEdit.isDisabled());
  await minutes.press('Enter');
  await dialog
    .getByRole('alert')
    .filter({ hasText: /Use decimal hours/ })
    .waitFor();
  await hours.fill('0');
  await go('Adjust times');
  const end = dialog.locator('input[name=end]');
  await end.fill('');
  await go('Use hours and minutes');
  assert.equal(await end.evaluate((field) => field.validity.valueMissing), true);
  await end.fill('2024-01-14T19:00:00');
  await go('Use hours and minutes');
  await dialog.getByText('The end must be after the start.').waitFor();
  await go('Save');
  await dialog.getByText('The end must be after the start.').waitFor();
  await discardChanges(page);
  await go('List');
  await page.getByText('Overnight').waitFor();
  await go('Add time');
  await dialog.locator('button[type=submit]').click();
  await dialog.getByText(/Enter hours like/).waitFor();
  await go('Set start time');
  await hours.fill('1');
  await dialog.locator('input[name=start]').fill('00:00');
  await dialog.getByText(/overlaps another entry/).waitFor();
  await discardChanges(page);
  assert.equal(await page.locator('.project.entry').count(), 3);

  await page.getByText('Late', { exact: true }).click();
  await go('Adjust times');
  assert.equal(await dialog.locator('textarea').inputValue(), 'Late');
  await go('Cancel');
  await go('Timers');
  // An editor must not save over a time entry concurrently removed elsewhere.
  await page.getByTitle('Edit Local time entry').click();
  await dialog.getByLabel('Note (optional)').fill('Unsaved');
  await act({ kind: 'stop', id: 1 });
  await page.getByRole('dialog', { name: 'Timer stopped' }).waitFor();
  await dialog.locator('textarea').fill('Edited after stop');
  await go('Save note');
  const saved = (await getState(page)).entries.find((row) => row.id === live.id);
  assert.equal(saved.note, 'Edited after stop');
  await go('Time entries');
  // Use a recent entry for the DST check. Moving a historical Monday across
  // midnight can load the previous week and legitimately replace its rows.
  await page.getByText('Edited after stop').click();
  await go('Adjust times');
  // Emulate travel, then try a wall time skipped by daylight saving time.
  const session = await page.context().newCDPSession(page);
  const timezone = async (timezoneId) => {
    await session.send('Emulation.setTimezoneOverride', { timezoneId });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  try {
    await timezone('Asia/Tokyo');
    await timezone('America/Chicago');
    await dialog.locator('input[name=start]').fill('2024-03-10T02:15');
    await end.fill('2024-03-10T03:45');
    await go('Save');
    await dialog.getByText('Choose a valid local time.').waitFor();
    await discardChanges(page);
    await go('Add time');
    await go('Set start time');
    await go('Change day');
    await dialog.locator('input[name=day]').fill('2024-03-10');
    await hours.fill('1');
    await dialog.locator('input[name=start]').fill('02:15');
    await dialog.getByText('Choose a valid start time.').waitFor();
    await discardChanges(page);
  } finally {
    await timezone('');
    await session.detach();
  }

  await page.getByText('Edited after stop').click();
  await dialog.waitFor();
  // A change elsewhere is explained and must not replace or lose either version.
  const note = dialog.getByLabel('Note (optional)');
  await note.fill('My draft');
  await act({ ...saved, kind: 'save', end: saved.end - 1000, note: 'Theirs' });
  const change = dialog.getByRole('alert').filter({ hasText: 'changed while you were editing' });
  await change.getByText('Theirs').waitFor();
  await change.getByText('saving replaces the new note with yours').waitFor();
  assert.ok(await saveEdit.isDisabled());
  assert.equal((await getState(page)).entries.find((row) => row.id === saved.id).note, 'Theirs');
  await go('Keep my edits');
  await change.waitFor({ state: 'detached' });
  assert.equal(await note.inputValue(), 'My draft');
  await go('Save');
  await dialog.waitFor({ state: 'hidden' });
  const merged = (await getState(page)).entries.find((row) => row.id === saved.id);
  assert.deepEqual([merged.end, merged.note], [saved.end - 1000, 'My draft']);

  await page.getByText('My draft').click();
  await note.fill('Dropped');
  await act({ ...merged, kind: 'save', note: 'Newest' });
  await go('Load new values');
  assert.equal(await note.inputValue(), 'Newest');
  await change.waitFor({ state: 'detached' });
  await go('Cancel');
  await dialog.waitFor({ state: 'hidden' });

  await page.getByText('Newest').click();
  await note.fill('Added back');
  await act({ kind: 'delete', id: saved.id });
  await dialog.getByRole('alert').filter({ hasText: 'was deleted while you were editing' }).waitFor();
  await go('Save as new entry');
  await dialog.waitFor({ state: 'hidden' });
  const added = (await getState(page)).entries.find((row) => row.note === 'Added back');
  assert.notEqual(added.id, saved.id);
  assert.deepEqual([added.start, added.end], [merged.start, merged.end]);
}

// Keep the real renderer, isolated preload, and window lifecycle. Substitute
// replies at the IPC boundary to reproduce unavailable services deterministically.
export async function checkUnavailableServices(app, page) {
  const go = (name) => click(page, name);
  const text = (part) => page.getByText(part).first().waitFor();
  const setup = await page.evaluate(() => window.clockstitch.setup());
  await saveWindowCoverage(app, 'main');
  await app.evaluate(({ ipcMain }, setup) => {
    const offline = () => {
      throw Error('Service offline');
    };
    const replies = {
      setup: () => ({ ...setup, installed: true, login: false, moveToApplications: true }),
      login: () => false,
      'move-to-applications': () => false,
      'set-theme': offline,
      backup: offline,
      history: offline,
      'check-helper': offline,
      transfer: (_, op) => (op === 'export' ? offline() : { error: 'Could not read the selected CSV.' }),
      act: (_, __, action) =>
        action.kind === 'start' ? { error: 'Timer was changed elsewhere.' } : offline(),
    };
    for (const [channel, reply] of Object.entries(replies)) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, reply);
    }
  }, setup);
  await page.reload();
  await page.getByTitle(/Settings · Check backups/).waitFor();
  await go('Start Local');
  await text('Timer was changed elsewhere.');
  await go('Time entries');
  await go('Add time');
  await go('Change day');
  await page.locator('input[name=day]').fill('2021-01-12');
  await page.getByLabel('Hours', { exact: true }).fill('1');
  await text(/Could not load that week/);
  await discardChanges(page);
  await go('Settings');
  await text('Could not load the backup destination.');
  await go('Integrations');
  await go('Set up Local helper');
  await page.getByText('Can’t connect?').click();
  await go('Test local helper');
  await text('Could not reach the local helper. Reopen Clockstitch and try again.');
  await go('Back to settings');
  await go('Choose folder');
  await text('Could not change the backup destination.');
  await go('Manage backups');
  await text('Cannot read backups. Reopen this page to retry.');
  await go('Back up now');
  await text(/Could not reach Clockstitch/);
  const win = await app.browserWindow(page);
  const send = (channel, data) =>
    win.evaluate((w, [channel, data]) => w.webContents.send(channel, data), [channel, data]);
  const warning = {
    items: [{ kind: 'manual', file: 'test.sqlite', created: 1700000000000, size: 1572864 }],
    warning: '',
    destination: { folder: '', warning: 'The sync folder is offline.' },
  };
  await send('backups', warning);
  await text(/1.5 MB/);
  await text('The sync folder is offline.');
  await go('Back to Settings');
  await send('backups', warning);
  await go('Clear setting');
  await text('Could not change the backup destination.');
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('backup');
    ipcMain.handle('backup', (_, task) => ({
      error: task.kind === 'list' ? 'List unavailable' : 'Permission denied',
    }));
  });
  await go('Timers');
  await go('Settings');
  await text('List unavailable');
  await go('Choose folder');
  await text('Permission denied');
  await go('Manage backups');
  await text('List unavailable');
  await go('Back to Settings');
  await go('Import CSV');
  await text('Could not read the selected CSV.');
  await go('Export CSV');
  await text('Could not complete CSV transfer.');
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('transfer');
    ipcMain.handle('transfer', (_, op) =>
      op === 'export' ? { canceled: true } : { counts: { projects: 0, sessions: 1, skipped: 2 } },
    );
  });
  await go('Import CSV');
  await text('Imported 0 projects and 1 entry. 2 duplicates skipped.');
  await go('Export CSV');
  await page.getByText('Imported 0 projects and 1 entry. 2 duplicates skipped.').waitFor({ state: 'hidden' });
  await go('Move to Applications');
  await text('Quit Clockstitch and drag the app to Applications.');
  await page.getByRole('switch', { name: 'Open at login' }).click();
  await text(/Could not change startup/);
  await page.getByRole('switch', { name: 'Show seconds' }).click();
  await text('Could not save. Please reopen Clockstitch.');
  await go('Dark');
  await text('Could not save appearance on this computer.');
  for (const [stage, label] of [
    ['checking', 'Checking…'],
    ['current', 'You have the latest version.'],
  ]) {
    await send('update-status', { stage, current: '0.5.0' });
    await text(label);
  }
  await send('update-status', { stage: 'downloading', current: '0.5.0', latest: '0.6.0' });
  await text('Downloading…');
  const progress = page.getByRole('progressbar', { name: 'Download progress' });
  await progress.waitFor();
  assert.equal(await progress.getAttribute('value'), null);
  assert.equal(await page.locator('.update-banner').count(), 0);
  assert.equal(await page.locator('main').evaluate((el) => el.inert), false);
  for (const [stage, label] of [
    ['installing', 'Installing…'],
    ['restarting', 'Restarting…'],
  ]) {
    await send('update-status', { stage, current: '0.5.0', latest: '0.6.0' });
    await page.getByRole('button', { name: label, disabled: true }).waitFor();
    assert.equal(await page.locator('main').evaluate((el) => el.inert), true);
  }
  await send('update-status', { stage: 'current', current: '0.6.0' });
  await page.locator('.update-banner').waitFor({ state: 'detached' });
  // An available update waits for a click, and its banner stays through the download.
  const offer = page.getByRole('region', { name: 'Clockstitch update' });
  await send('update-status', { stage: 'available', current: '0.5.0', latest: '0.6.0' });
  await offer.getByText('Clockstitch 0.6.0 is available.').waitFor();
  await offer.getByRole('button', { name: 'Download update', disabled: false }).waitFor();
  assert.equal(await page.locator('main').evaluate((el) => el.inert), false);
  await send('update-status', { stage: 'downloading', current: '0.5.0', latest: '0.6.0', progress: 40 });
  await offer.getByText('Downloading Clockstitch 0.6.0.').waitFor();
  await offer.getByRole('button', { name: 'Downloading…', disabled: true }).waitFor();
  // A withdrawn release is a note in Settings, never a failed update.
  const notice = 'Clockstitch 0.6.0 is no longer the latest release.';
  await send('update-status', { stage: 'withdrawn', current: '0.5.0', notice, manualDownload: true });
  await offer.waitFor({ state: 'detached' });
  await text(notice);
  assert.equal(await page.getByRole('button', { name: 'Open releases' }).count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Check for updates' }).count(), 1);
  assert.equal(await page.locator('main').evaluate((el) => el.inert), false);
}

// Correct, discard and undo timers in the built app, with a controlled clock,
// idle time, shortcut registry and native dialogs from desktop-host.cjs.
import assert from 'node:assert/strict';
import { mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import axe from 'axe-core';
import {
  captureFailure,
  clean,
  click,
  desktopWindows,
  discardChanges,
  getState,
  launchElectron,
  saveWindowCoverage,
  tempHome,
} from './desktop-fixture.mjs';

const minute = 60000;
const home = await realpath(await tempHome());
await mkdir(join(home, 'temp'), { recursive: true });
const env = { ...process.env, CLOCKSTITCH_DATA_DIR: home, CLOCKSTITCH_NO_UPDATE_CHECK: '1' };
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await launchElectron({ env, args: [resolve('tests/desktop-host.cjs')] });
  const { main: page, tray } = await desktopWindows(app);
  const errors = [];
  for (const w of [page, tray]) {
    w.setDefaultTimeout(8000);
    w.on('pageerror', (e) => errors.push(e.message));
  }
  await page.setViewportSize({ width: 1056, height: 754 });
  const go = (name) => click(page, name);
  const dispatch = (action) =>
    page.evaluate(async (action) => {
      const api = window.clockstitch;
      return api.dispatch((await api.get()).revision, action);
    }, action);
  const act = async (action) => assert.equal((await dispatch(action)).error, undefined);
  const entries = async () => (await getState(page)).entries;
  const named = (name) => page.getByRole('dialog', { name, exact: true });
  const toast = (w, text) => w.locator('.toast').filter({ hasText: text });
  const undo = (w = page) => w.locator('.toast').getByRole('button', { name: 'Undo', exact: true });
  const value = (time) =>
    page.evaluate((time) => {
      const d = new Date(time - new Date(time).getTimezoneOffset() * 60000);
      return d.toISOString().slice(0, 19);
    }, time);
  const audit = async (name, w = page) => {
    if (!(await w.evaluate(() => !!window.axe))) await w.evaluate(axe.source);
    const issues = await w.evaluate(async () => {
      const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
      const result = await window.axe.run(document, { runOnly: { type: 'tag', values: tags } });
      return result.violations.map((v) => [v.id, ...v.nodes.map((n) => n.target.join(' '))]);
    });
    assert.deepEqual(issues, [], name);
  };
  // Start a timer some time ago, so corrections have room before now.
  async function runSince(id, minutes, note = '') {
    await act({ kind: 'start', id, mode: 'parallel' });
    const entry = (await entries()).find((e) => e.projectId === id && e.end === null);
    const start = Math.floor(Date.now() / 1000) * 1000 - minutes * minute;
    await act({ kind: 'save', ...entry, start, note });
    return { ...entry, start, note };
  }
  for (const [color, name] of ['Website', 'Research', 'Planning'].entries())
    await act({ kind: 'create', name, color, icon: color, start: false });

  // Correct the project and the end of a timer that ran too long, in one step.
  const forgotten = await runSince(1, 120, 'Homepage');
  await runSince(2, 30);
  await go('Timers');
  await page.getByTitle('Edit Website time entry').click();
  const live = named('Edit running timer');
  const project = live.getByRole('combobox', { name: 'Project' });
  assert.ok(await project.locator('option', { hasText: 'Research' }).evaluate((el) => el.disabled));
  await project.selectOption({ label: 'Planning' });
  await go('Stopped at…');
  const stoppedAt = live.getByLabel('Stopped at');
  assert.ok(await stoppedAt.evaluate((el) => el === document.activeElement));
  await stoppedAt.fill(await value(forgotten.start - minute));
  await go('Save & stop');
  await live.getByRole('alert').filter({ hasText: 'The end must be after the start.' }).waitFor();
  await stoppedAt.fill(await value(forgotten.start + 45 * minute));
  await live.getByText('Saves 0h 45m').waitFor();
  await audit('Live editor');
  await go('Save & stop');
  await live.waitFor({ state: 'detached' });
  const corrected = (await entries()).find((e) => e.id === forgotten.id);
  assert.deepEqual(
    [corrected.projectId, corrected.end, corrected.note],
    [3, forgotten.start + 45 * minute, 'Homepage'],
  );
  await toast(page, 'Timer stopped').getByText('including the time since').waitFor();
  await undo().click();
  await toast(page, 'Timer running again').waitFor();
  const { note, start } = (await entries()).find((e) => e.id === forgotten.id && e.end === null);
  assert.deepEqual([start, note], [forgotten.start, 'Homepage']);
  // The Undo button is gone. Keep keyboard focus on the page.
  assert.notEqual(await page.evaluate(() => document.activeElement.tagName), 'BODY');

  // Reassigning keeps the timer running.
  await page.getByTitle('Edit Website time entry').click();
  await project.selectOption({ label: 'Planning' });
  await go('Save');
  await page.getByRole('button', { name: 'Stop Planning' }).waitFor();
  assert.equal((await entries()).find((e) => e.id === forgotten.id).end, null);

  // Discard names what is lost, and can be taken back.
  await page.getByTitle('Edit Planning time entry').click();
  await go('Discard timer');
  const confirm = named('Discard this timer?');
  assert.match(await confirm.innerText(), /deletes 2h 00m tracked on Planning since/);
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state: 'detached' });
  await go('Discard timer');
  await click(confirm, 'Discard timer');
  await toast(page, 'Timer discarded').waitFor();
  assert.ok(!(await entries()).some((e) => e.id === forgotten.id));
  await undo().press('Enter');
  await toast(page, 'Timer restored').waitFor();
  assert.equal((await entries()).find((e) => e.id === forgotten.id).start, forgotten.start);
  console.log('Late stops, reassignment, discarding and undo passed');

  // Unchanged forms close at once. Changed forms ask every time, even if the
  // user presses Escape again and again.
  await go('Add time');
  await page.keyboard.press('Escape');
  await named('Add time').waitFor({ state: 'detached' });
  await go('Add time');
  const hours = page.getByLabel('Hours', { exact: true });
  await hours.fill('2');
  const discard = named('Discard your changes?');
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Escape');
    await discard.waitFor();
    assert.equal(
      await page.evaluate(() => document.activeElement.textContent),
      'Keep editing',
      'The safe choice has the focus',
    );
    await page.keyboard.press('Escape');
    await discard.waitFor({ state: 'detached' });
    assert.ok(await hours.evaluate((el) => el === document.activeElement));
  }
  assert.equal(await hours.inputValue(), '2');
  await hours.fill('');
  await go('Cancel');
  await named('Add time').waitFor({ state: 'detached' });
  await page.getByTitle('Edit Website', { exact: true }).click();
  await go('Budget');
  await page.getByLabel('Hour budget').check();
  await go('Cancel');
  await audit('Discard changes');
  await click(discard, 'Keep editing');
  assert.ok(await page.getByLabel('Hour budget').isChecked());
  await discardChanges(page, () => go('Close'));
  await page.getByTitle('Edit Planning time entry').click();
  await page.getByLabel('Note (optional)').fill('Draft');
  await discardChanges(page, () => page.keyboard.press('Escape'));
  assert.equal((await entries()).find((e) => e.id === forgotten.id).note, 'Homepage');

  // The same warning protects a running timer that changes elsewhere.
  await page.getByTitle('Edit Planning time entry').click();
  await page.getByLabel('Note (optional)').fill('Mine');
  const row = (await entries()).find((e) => e.id === forgotten.id);
  await act({ kind: 'save', ...row, start: row.start + minute, note: 'Theirs' });
  const changed = live.getByRole('alert').filter({ hasText: 'changed while you were editing' });
  await changed.getByText('saving replaces the new note with yours').waitFor();
  assert.ok(await live.getByRole('button', { name: 'Save', exact: true }).isDisabled());
  await audit('Changed entry');
  await go('Keep my edits');
  await go('Save');
  await live.waitFor({ state: 'detached' });
  const kept = (await entries()).find((e) => e.id === forgotten.id);
  assert.deepEqual([kept.start, kept.note], [row.start + minute, 'Mine']);
  await page.getByTitle('Edit Planning time entry').click();
  await act({ kind: 'discard', id: forgotten.id });
  await live.getByRole('alert').filter({ hasText: 'was discarded while you were editing' }).waitFor();
  await go('Cancel');
  await live.waitFor({ state: 'detached' });
  await act({ kind: 'stopAll' });
  console.log('Unsaved changes and changes made elsewhere passed');

  // Undo a stop and a switch from the mini timer.
  await act({ kind: 'start', id: 1 });
  const first = (await entries())[0];
  await click(tray, 'Stop Website');
  await undo(tray).click();
  await tray.getByRole('button', { name: 'Stop Website' }).waitFor();
  assert.deepEqual((await entries())[0], first);
  await click(tray, 'Start Research');
  const conflict = tray.getByRole('dialog', { name: 'Time is still running' });
  await conflict.getByLabel(/Remember my choice/).check();
  await click(conflict, 'Switch projects');
  await toast(tray, 'Switched to Research').waitFor();
  await audit('Mini timer message', tray);
  await undo(tray).click();
  await tray.getByRole('button', { name: 'Stop Website' }).waitFor();
  assert.deepEqual(
    (await entries()).filter((e) => e.end === null).map((e) => e.id),
    [first.id],
  );
  // The remembered choice applies in both windows without asking.
  await click(page, 'Start Research');
  await page.getByRole('button', { name: 'Start Website' }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await go('Settings');
  const onStart = page.getByRole('combobox', { name: 'When another timer is running' });
  assert.equal(await onStart.inputValue(), 'switch');
  await onStart.selectOption({ label: 'Always run together' });
  await go('Timers');
  await go('Start Website');
  await page.getByText('2 running').waitFor();
  await go('Settings');
  await onStart.selectOption({ label: 'Ask every time' });

  // An unrelated setting must not end the offer. Stop all shows the count.
  await go('Timers');
  await go('Stop all');
  await click(named('Stop all timers?'), 'Stop all');
  await toast(page, '2 timers stopped').hover();
  await act({ kind: 'settings', key: 'seconds', value: false });
  await undo().click();
  await page.getByText('2 running').waitFor();
  await act({ kind: 'settings', key: 'seconds', value: true });
  await act({ kind: 'stopAll' });
  console.log('Mini timer undo, stop all and the remembered choice passed');

  // Messages pause while the pointer or focus is on them. Errors stay.
  await page.clock.install();
  await go('Start Website');
  const started = toast(page, 'Timer started');
  await started.hover();
  await page.clock.fastForward(60000);
  assert.ok(await started.isVisible());
  await undo().focus();
  await page.mouse.move(1, 1);
  await page.clock.fastForward(60000);
  assert.ok(await started.isVisible(), 'Focus keeps the message');
  await page.locator('main h1').focus();
  await page.clock.fastForward(11000);
  await started.waitFor({ state: 'detached' });
  await app.evaluate(({ ipcMain }) => {
    const handlers = ipcMain._invokeHandlers;
    globalThis.act = handlers.get('act');
    ipcMain.removeHandler('act');
    ipcMain.handle('act', () => ({ error: 'Test refusal' }));
  });
  await go('Stop Website');
  const refusal = page.getByRole('alert').filter({ hasText: 'Test refusal' });
  await refusal.waitFor();
  await page.clock.fastForward(120000);
  await go('Projects');
  await go('Timers');
  assert.ok(await refusal.isVisible());
  await audit('Error message');
  await page.emulateMedia({ forcedColors: 'active' });
  assert.ok(
    await page.locator('.toast.failed').evaluate((el) => parseFloat(getComputedStyle(el).borderWidth) > 0),
  );
  await page.emulateMedia({ forcedColors: 'none' });
  await click(refusal, 'Dismiss');
  await refusal.waitFor({ state: 'detached' });
  await go('Stop Website');
  await refusal.waitFor();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('act');
    ipcMain.handle('act', globalThis.act);
  });
  await go('Stop Website');
  await toast(page, 'Timer stopped').waitFor();
  assert.equal(await refusal.count(), 0, 'A successful retry clears the error');
  await page.clock.resume();
  console.log('Message timing and lasting errors passed');

  // A clock warning stays beside the confirmation, so the stop can be undone.
  // The steady clock keeps counting, so only the wall clock moves back.
  await act({ kind: 'create', name: 'Travel', color: 3, icon: 3, start: false });
  await go('Start Travel');
  await toast(page, 'Timer started').waitFor();
  const warning = toast(page, 'clock moved back');
  await app.evaluate(() => (globalThis.advance = -120 * 60000));
  await go('Stop Travel');
  await warning.waitFor();
  await toast(page, 'Timer stopped').hover();
  await audit('Clock warning');
  await undo().click();
  await warning.waitFor({ state: 'detached' });
  await go('Stop Travel');
  await warning.waitFor();
  await click(warning, 'Dismiss');
  await warning.waitFor({ state: 'detached' });
  await app.evaluate(() => (globalThis.advance = 0));
  console.log('Clock warning passed');

  // Away time uses the real main process. The stub answers the native question.
  const away = async (answer, leave, enter) => {
    const prompts = await app.evaluate(() => globalThis.prompts.length);
    await app.evaluate(
      ({ powerMonitor }, { answer, leave }) => {
        globalThis.answer = answer;
        // Leave in the past, so the return is now.
        globalThis.advance = -40 * 60000;
        powerMonitor.emit(leave);
        globalThis.advance = 0;
      },
      { answer, leave },
    );
    await app.evaluate(({ powerMonitor }, enter) => powerMonitor.emit(enter), enter);
    assert.equal(await app.evaluate(() => globalThis.prompts.length), prompts + 1);
  };
  const long = await runSince(3, 90, 'Workshop');
  await away(1, 'lock-screen', 'unlock-screen');
  await toast(page, 'Away time removed').waitFor();
  const pieces = (await entries()).filter((e) => e.note === 'Workshop').sort((a, b) => a.start - b.start);
  assert.equal(pieces.length, 2);
  assert.deepEqual([pieces[0].id, pieces[0].start, pieces[1].end], [long.id, long.start, null]);
  assert.ok(Math.abs(pieces[1].start - pieces[0].end - 40 * minute) < minute);
  await undo().click();
  await toast(page, 'Away time counted again').waitFor();
  assert.deepEqual(
    (await entries()).filter((e) => e.note === 'Workshop').map((e) => [e.id, e.start, e.end]),
    [[long.id, long.start, null]],
  );
  await away(2, 'suspend', 'resume');
  await toast(page, 'Timer stopped at the time you left').waitFor();
  assert.ok((await entries()).find((e) => e.id === long.id).end < Date.now() - 39 * minute);
  console.log('Time away passed');

  await go('Settings');
  const idle = page.getByRole('combobox', { name: 'Ask about idle time' });
  assert.equal(await idle.inputValue(), '0');
  await idle.selectOption({ label: 'After 10 minutes' });
  await page.getByText(/doesn’t record what you type, click or open/).waitFor();
  await page.waitForFunction(async () => (await window.clockstitch.setup()).device.idleMinutes === 10);

  // Capture a shortcut with the keyboard alone.
  const status = page.locator('.shortcut');
  const registered = () => app.evaluate(() => [...globalThis.hotkeys.keys()]);
  await page.getByRole('button', { name: 'Set shortcut' }).press('Enter');
  await page.getByText('Press the new shortcut, or Escape to cancel.').waitFor({ state: 'attached' });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Set shortcut' }).press('Enter');
  await page.keyboard.press('Control+c');
  await page.getByRole('alert').filter({ hasText: 'at least two' }).waitFor();
  assert.deepEqual(await registered(), []);
  await app.evaluate(() => (globalThis.takenKeys = 'Control+Alt+J'));
  await page.getByRole('button', { name: 'Set shortcut' }).press('Enter');
  await page.keyboard.press('Control+Alt+j');
  await page.getByRole('alert').filter({ hasText: 'already in use' }).waitFor();
  await page.getByRole('button', { name: 'Set shortcut' }).press('Enter');
  await page.keyboard.press('Control+Alt+k');
  await status.locator('kbd').waitFor();
  assert.deepEqual(await registered(), ['Control+Alt+K']);
  await audit('Time tracking settings');
  const mini = await app.browserWindow(tray);
  const visible = () => mini.evaluate((w) => w.isVisible());
  const shown = await visible();
  await app.evaluate(() => globalThis.hotkeys.get('Control+Alt+K')());
  assert.equal(await visible(), !shown);
  await app.evaluate(() => globalThis.hotkeys.get('Control+Alt+K')());
  assert.equal(await visible(), shown);
  await go('Remove mini timer shortcut');
  await status.locator('kbd').waitFor({ state: 'detached' });
  assert.deepEqual(await registered(), []);

  // Every new control stays reachable at the smallest window and high zoom.
  await act({ kind: 'create', name: 'Support', color: 4, icon: 4, start: false });
  const { id: support } = (await getState(page)).projects.find((p) => p.name === 'Support');
  const small = await runSince(support, 20, 'Zoom');
  await go('Timers');
  for (const [width, height] of [
    [680, 520],
    [340, 260],
  ]) {
    await page.setViewportSize({ width, height });
    await page.getByTitle('Edit Support time entry').click();
    await go('Stopped at…');
    for (const button of await live.getByRole('button').all()) {
      await button.scrollIntoViewIfNeeded();
      const box = await button.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, 'Clipped at ' + width);
    }
    assert.ok(await live.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    // The buttons must not cover a field that has the focus.
    const field = live.getByLabel('Stopped at');
    await field.focus();
    assert.ok(
      await field.evaluate((el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + height / 2) === el;
      }),
      'Covered at ' + width,
    );
    await go('Cancel');
    await live.waitFor({ state: 'detached' });
  }
  await page.setViewportSize({ width: 340, height: 260 });
  await go('Stop Support');
  await toast(page, 'Timer stopped').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const box = await toast(page, 'Timer stopped').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 340 && box.y + box.height <= 260);
  await undo().click();
  await page.waitForFunction(
    async (id) => (await window.clockstitch.get()).entries.find((e) => e.id === id).end === null,
    small.id,
  );
  console.log('Idle setting, shortcut capture and small windows passed');
  assert.deepEqual(errors, []);
  await saveWindowCoverage(app);
} catch (error) {
  await captureFailure('timer-corrections', app, error);
  throw error;
} finally {
  await clean(home, app);
}

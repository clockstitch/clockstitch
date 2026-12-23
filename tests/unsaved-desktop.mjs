// Values typed one key at a time, and work that must survive until it is saved.
import assert from 'node:assert/strict';
import {
  actionTimeout,
  captureFailure,
  clean,
  click,
  getState,
  openDesktop,
  saveWindowCoverage,
  tempHome,
  dialogsClosed,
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
  const dialog = p.getByRole('dialog');
  // One dialog can still be open above another.
  const closed = () => dialogsClosed(p);
  const field = (name) => p.getByLabel(name, { exact: true });
  const menu = (label) =>
    app.evaluate(({ Menu }, label) => {
      const items = Menu.getApplicationMenu().items.flatMap((item) => item.submenu?.items ?? []);
      items.find((item) => item.label === label).click();
    }, label);
  const act = (action) =>
    p.evaluate(async (action) => {
      const result = await window.clockstitch.dispatch((await window.clockstitch.get()).revision, action);
      if (result.error) throw Error(result.error);
    }, action);
  const setDevice = (patch) => p.evaluate((patch) => window.clockstitch.setDevice(patch), patch);
  const entries = async () => (await getState(p)).entries;
  const running = async () => (await entries()).filter((e) => e.end === null);
  // Every check starts from an idle app, even after one that failed.
  const failures = [];
  async function check(name, work) {
    try {
      await work();
      console.log(name + ' OK');
    } catch (error) {
      failures.push(name);
      console.error(name + ' FAILED', error);
      await captureFailure('unsaved-desktop-' + failures.length, app, error);
    }
    for (let i = 0; i < 6 && (await dialog.count()); i++) {
      const discard = p.getByRole('button', { name: 'Discard changes', exact: true });
      if (await discard.count()) await discard.click();
      else await p.keyboard.press('Escape');
      await p.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    }
    if ((await running()).length) await act({ kind: 'stopAll' });
    const open = p.locator('.timer-note textarea');
    if (await open.count()) await open.first().press('Escape');
    await setDevice({ clock: 'system', onStart: 'ask' });
    await go('Timers');
  }
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (days) =>
    p.evaluate((days) => {
      const day = new Date();
      day.setDate(day.getDate() - days);
      return [day.getFullYear(), day.getMonth() + 1, day.getDate()]
        .map((n) => String(n).padStart(2, '0'))
        .join('-');
    }, days);
  // The parts of a native date or time field in the order they are typed.
  const dateKeys = (date) => {
    const [year, month, day] = date.split('-');
    return p.evaluate(
      ([year, month, day]) =>
        new Intl.DateTimeFormat()
          .formatToParts()
          .map(({ type }) => ({ year, month, day })[type] ?? '')
          .join(''),
      [year, month, day],
    );
  };
  async function typeKeys(text) {
    for (const key of text) await p.keyboard.press(key === ' ' ? 'Space' : key);
  }
  async function type(locator, text) {
    await locator.blur();
    await locator.focus();
    if ((await locator.getAttribute('type')) !== 'date') await locator.press('ControlOrMeta+a');
    await typeKeys(text);
  }
  // Native fields follow the computer. They are wider when they show AM and PM.
  const nativeTwelve = await p.evaluate(() => {
    const time = document.createElement('input');
    time.type = 'time';
    time.style.cssText = 'position:fixed;width:auto;padding:0;border:0;font:100px/1 monospace';
    document.body.append(time);
    const { width } = time.getBoundingClientRect();
    time.remove();
    return width > 430;
  });
  // Types a time in whichever field the clock setting shows.
  async function typeTime(locator, hour, minute, seconds = false) {
    const native = (await locator.getAttribute('type')) !== 'text';
    const twelve = native ? nativeTwelve : /[AP]M/i.test(await locator.getAttribute('placeholder'));
    const parts = [pad(twelve ? hour % 12 || 12 : hour), pad(minute), ...(seconds ? ['00'] : [])];
    const half = twelve ? (hour < 12 ? 'AM' : 'PM') : '';
    // A native field that already has the focus stays on the part typed last.
    if ((await locator.getAttribute('type')) === 'time') await locator.blur();
    await locator.focus();
    if (native) await typeKeys(parts.join('') + half.slice(0, 1));
    else await type(locator, parts.join(':') + (half && ' ' + half));
  }

  async function typeMonth(locator, year) {
    await locator.focus();
    await typeKeys('03');
    // The month is a list of names, so it never moves on by itself.
    await p.keyboard.press('ArrowRight');
    await typeKeys(String(year));
  }

  await act({ kind: 'create', name: 'Studio', color: 0, icon: 0, start: false });
  await act({ kind: 'create', name: 'Research', color: 1, icon: 1, start: false });
  await act({ kind: 'create', name: 'Planning', color: 2, icon: 2, start: false });
  const past = await iso(3);
  const at = (date, hour, minute = 0) =>
    p.evaluate(([date, h, m]) => new Date(date + 'T00:00').setHours(h, m), [date, hour, minute]);

  for (const clock of ['system', '12', '24'])
    await check('Add time in any typing order, ' + clock + ' clock', async () => {
      await setDevice({ clock });
      const start = dialog.locator('[name=start]');
      const end = dialog.locator('[name=end]');
      const openTimes = async () => {
        await menu('Add time');
        await go('Change day');
        await dialog.locator('[name=day]').fill(past);
      };
      const expectTimes = async (from, to, hours, minutes) => {
        const summary = await dialog.locator('.time-summary').innerText();
        const shown = [await field('Hours').inputValue(), await field('Minutes').inputValue()];
        assert.deepEqual(shown, [hours, minutes], summary);
        const times = [await start.inputValue(), await end.inputValue()];
        // Text fields show the chosen clock. Read both the same way.
        const read = (text) => {
          const [, hour, minute, half] = /^(\d+):(\d+)\s*([AP]M)?$/.exec(text);
          return pad(half ? (hour % 12) + (half === 'PM' ? 12 : 0) : hour) + ':' + minute;
        };
        assert.deepEqual(times.map(read), [from, to]);
      };
      // The end first. Partial starts must not move it.
      await openTimes();
      await go('Set end time');
      await typeTime(end, 17, 0);
      await typeTime(start, 14, 15);
      await expectTimes('14:15', '17:00', '2', '45');
      // Correcting the start keeps the end that was typed.
      await typeTime(start, 13, 30);
      await expectTimes('13:30', '17:00', '3', '30');
      // A typed duration now wins, so another start moves the end.
      await type(field('Hours'), '1');
      await type(field('Minutes'), '15');
      await typeTime(start, 10, 0);
      await expectTimes('10:00', '11:15', '1', '15');
      await dialog.getByRole('button', { name: 'Add time', exact: true }).click();
      await closed();
      const [from, to] = [await at(past, 10), await at(past, 11, 15)];
      const saved = (await entries()).find((e) => e.start === from);
      assert.equal(saved?.end, to);
      await act({ kind: 'delete', id: saved.id });
      // The start first, then the end.
      await openTimes();
      await go('Set start time');
      await typeTime(start, 14, 15);
      await typeTime(end, 17, 0);
      await expectTimes('14:15', '17:00', '2', '45');
      await go('Cancel');
      await go('Discard changes');
      await closed();
      // The end, then a duration. Together they decide the start.
      await openTimes();
      await go('Set end time');
      await typeTime(end, 17, 0);
      await type(field('Hours'), '1');
      await type(field('Minutes'), '30');
      await expectTimes('15:30', '17:00', '1', '30');
      await dialog.getByRole('button', { name: 'Add time', exact: true }).click();
      await closed();
      const last = (await entries()).find((e) => e.end - e.start === 90 * 60000);
      assert.equal(last?.end, await at(past, 17));
      await act({ kind: 'delete', id: last.id });
      // The duration, then an end. The suggested start moves, not the duration.
      await openTimes();
      await type(field('Hours'), '1');
      await type(field('Minutes'), '30');
      await go('Set end time');
      await typeTime(end, 17, 0);
      await expectTimes('15:30', '17:00', '1', '30');
      // A start typed after that keeps the end.
      await typeTime(start, 14, 15);
      await expectTimes('14:15', '17:00', '2', '45');
    });

  for (const clock of ['system', '12', '24'])
    await check('Exact and running times typed key by key, ' + clock + ' clock', async () => {
      await setDevice({ clock });
      const start = await at(past, 9);
      await act({ kind: 'save', projectId: 1, start, end: start + 3600000, note: 'Exact ' + clock });
      await menu('Time entries');
      await field('Choose day').fill(past);
      await p.getByRole('button', { name: 'Studio Exact ' + clock }).click();
      await go('Adjust times');
      // The focus moves to the start a frame later, which would interrupt the typing.
      await p.waitForFunction(() => ['date', 'datetime-local'].includes(document.activeElement?.type));
      const typed = async (name, date, hour, minute) => {
        const input = dialog.locator(`[type=datetime-local][name=${name === 'Start' ? 'start' : 'end'}]`);
        if (await input.count()) {
          await input.focus();
          await typeKeys(await dateKeys(date));
          // A year can have six digits, so the field waits for more.
          await p.keyboard.press('ArrowRight');
          return typeTime(input, hour, minute, true);
        }
        const group = dialog.getByRole('group', { name, exact: true });
        await type(group.locator('input[type=date]'), await dateKeys(date));
        await typeTime(group.locator('.time-text'), hour, minute, true);
      };
      await typed('Start', past, 13, 5);
      await typed('End', past, 14, 20);
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await closed();
      const row = (await entries()).find((e) => e.note === 'Exact ' + clock);
      assert.deepEqual([row.start, row.end], [await at(past, 13, 5), await at(past, 14, 20)]);
      await act({ kind: 'delete', id: row.id });
      // The running timer keeps the start that was typed while the end changes.
      await go('Timers');
      await act({ kind: 'start', id: 1 });
      await p.getByTitle('Edit Studio time entry').click();
      await typed('Start', past, 8, 10);
      await go('Stopped at…');
      await typed('Stopped at', past, 9, 45);
      await go('Save & stop');
      await closed();
      const stopped = (await entries()).find((e) => e.projectId === 1);
      assert.deepEqual([stopped.start, stopped.end], [await at(past, 8, 10), await at(past, 9, 45)]);
      await act({ kind: 'delete', id: stopped.id });
    });

  await check('Dates can be typed in every date field', async () => {
    await act({
      kind: 'save',
      projectId: 2,
      start: await at(past, 9),
      end: await at(past, 10),
      note: 'Dated',
    });
    await menu('Search time entries');
    const from = field('From');
    const to = field('To');
    await type(from, await dateKeys(past));
    assert.equal(await from.inputValue(), past);
    await type(to, await dateKeys(past));
    assert.equal(await to.inputValue(), past);
    await p.getByText('1 entry', { exact: true }).waitFor();
    // A year that cannot be right stays visible and is explained.
    await type(from, await dateKeys('0026' + past.slice(4)));
    // Past the calendar button, out of the field.
    await p.keyboard.press('Tab');
    await p.keyboard.press('Tab');
    await p.getByText('Enter a From date from 1970 or later.').waitFor();
    assert.equal(await from.inputValue(), '0026' + past.slice(4));
    await go('Clear filters');
    assert.equal(await from.inputValue(), '');
    await go('Close search');
    // The focus returns to this button a frame later. Keys typed before that are lost.
    await p.waitForFunction(() => document.activeElement?.matches('.open-search'));
    // Move the list and the reports with typed dates.
    const day = field('Choose day');
    for (const date of ['2025-03-05', past]) {
      await type(day, await dateKeys(date));
      assert.equal(await day.inputValue(), date);
    }
    await p.getByText('Dated').waitFor();
    await menu('Reports');
    await go('Month');
    const year = Number(past.slice(0, 4)) - 1;
    const month = field('Choose month');
    await typeMonth(month, year);
    assert.equal(await month.inputValue(), year + '-03');
    await go('Week');
    await p.getByTitle(/Choose week/).click();
    const jump = field('Jump to month');
    await typeMonth(jump, year);
    assert.equal(await jump.inputValue(), year + '-03');
    await p.keyboard.press('Escape');
    await menu('Add time');
    await go('Change day');
    const added = dialog.locator('[name=day]');
    for (const date of ['2025-03-05', past]) {
      await type(added, await dateKeys(date));
      assert.equal(await added.inputValue(), date);
    }
    await type(field('Hours'), '1');
    await type(added, await dateKeys('0026' + past.slice(4)));
    await dialog.getByRole('button', { name: 'Add time', exact: true }).click();
    await dialog.getByText('Choose a day from 1970 through today.').waitFor();
    assert.equal(await added.inputValue(), '0026' + past.slice(4));
  });

  await check('A typed note survives other pages', async () => {
    await act({ kind: 'start', id: 1 });
    await go('Add note for Studio');
    await field('Note for Studio').pressSequentially('Unsaved words');
    for (const page of ['Reports', 'Time entries', 'Settings']) {
      await go(page);
      await go('Timers');
      assert.equal(await field('Note for Studio').inputValue(), 'Unsaved words', page);
      // Coming back must not move the focus into the field.
      assert.equal(await field('Note for Studio').evaluate((el) => el === document.activeElement), false);
    }
    await field('Note for Studio').press('Enter');
    await p.getByRole('button', { name: 'Unsaved words, edit note for Studio' }).waitFor();
    assert.equal((await running())[0].note, 'Unsaved words');
  });

  await check('Every way to stop keeps the note being typed', async () => {
    await setDevice({ onStart: 'parallel' });
    const type = async (name, text) => {
      await go('Add note for ' + name);
      await field('Note for ' + name).pressSequentially(text);
    };
    const newest = async (projectId) =>
      (await entries()).filter((e) => e.projectId === projectId).sort((a, b) => b.id - a.id)[0];
    await act({ kind: 'start', id: 1 });
    await act({ kind: 'start', id: 2, mode: 'parallel' });
    await type('Studio', 'First');
    await type('Research', 'Second');
    await go('Stop all');
    await dialog.getByRole('button', { name: 'Stop all', exact: true }).click();
    await closed();
    assert.deepEqual([(await newest(1)).note, (await newest(2)).note], ['First', 'Second']);
    assert.equal(await p.locator('.timer-note textarea').count(), 0);
    // Undo returns the timers and the notes they had.
    await p.locator('.toasts').getByRole('button', { name: 'Undo' }).click();
    await p.getByRole('button', { name: 'Stop Studio', exact: true }).waitFor();
    assert.deepEqual(
      (await running()).map((e) => e.note),
      ['', ''],
    );
    await act({ kind: 'stopAll' });
    // A number shortcut, from outside the field.
    await act({ kind: 'start', id: 1 });
    await type('Studio', 'Shortcut');
    await p.locator('main h1').focus();
    await p.keyboard.press('1');
    await p.getByRole('button', { name: 'Start Studio', exact: true }).waitFor();
    assert.equal((await newest(1)).note, 'Shortcut');
    // The row's own button.
    await act({ kind: 'start', id: 1 });
    await type('Studio', 'Row');
    await go('Stop Studio');
    await p.getByRole('button', { name: 'Start Studio', exact: true }).waitFor();
    assert.equal((await newest(1)).note, 'Row');
    // Switching projects, and a new project that switches.
    await setDevice({ onStart: 'switch' });
    await act({ kind: 'start', id: 1 });
    await type('Studio', 'Switched');
    await go('Start Research');
    await p.getByRole('button', { name: 'Stop Research', exact: true }).waitFor();
    assert.equal((await newest(1)).note, 'Switched');
    await type('Research', 'New project');
    await menu('New project');
    await field('Project name').fill('Replacement');
    await field('Start timer now').check();
    await go('Create project');
    await closed();
    assert.equal((await newest(2)).note, 'New project');
    // Another page can stop a timer whose note is still open on Timers.
    await act({ kind: 'stopAll' });
    await act({ kind: 'start', id: 1 });
    await type('Studio', 'From Projects');
    await go('Projects');
    await go('Stop Studio');
    await p.getByRole('button', { name: 'Start Studio', exact: true }).waitFor();
    assert.equal((await newest(1)).note, 'From Projects');
  });

  await check('Archiving asks before it drops other edits', async () => {
    await go('Projects');
    await p.getByTitle('Edit Planning').last().click();
    await field('Project name').fill('Planning 2');
    await go('Archive');
    await p.getByRole('heading', { name: 'Discard your changes?' }).waitFor();
    await go('Keep editing');
    assert.equal(await field('Project name').inputValue(), 'Planning 2');
    await go('Archive');
    await go('Discard changes');
    await dialog.last().getByRole('button', { name: 'Archive', exact: true }).click();
    await closed();
    let project = (await getState(p)).projects.find((x) => x.id === 3);
    assert.deepEqual([project.name, project.archived], ['Planning', true]);
    await go('Archived');
    await p.getByTitle('Edit Planning').last().click();
    await field('Project name').fill('Planning 3');
    await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
    await p.getByRole('heading', { name: 'Discard your changes?' }).waitFor();
    await go('Discard changes');
    await closed();
    project = (await getState(p)).projects.find((x) => x.id === 3);
    assert.deepEqual([project.name, project.archived], ['Planning', false]);
    // Without edits there is nothing to ask.
    await go('Active');
    await p.getByTitle('Edit Planning').last().click();
    await go('Archive');
    await p.getByRole('heading', { name: 'Archive Planning?' }).waitFor();
  });

  await check('The search shortcut shows no empty message', async () => {
    await act({ kind: 'start', id: 1 });
    await go('Stop Studio');
    await p.locator('.toast').getByText('Timer stopped').waitFor();
    await menu('Search time entries');
    await field('Search time entries').waitFor();
    assert.equal(await p.locator('.toast').count(), 0);
  });

  await check('A stopped timer that was deleted cannot take a note', async () => {
    await act({ kind: 'start', id: 1 });
    await p.getByTitle('Edit Studio time entry').click();
    await dialog.locator('[name=note]').pressSequentially('My note');
    await act({ kind: 'stop', id: 1 });
    await p.getByRole('heading', { name: 'Timer stopped' }).waitFor();
    const id = (await entries()).sort((a, b) => b.id - a.id)[0].id;
    await act({ kind: 'delete', id });
    await dialog
      .getByRole('alert')
      .getByText(/was deleted/)
      .waitFor();
    assert.equal(await p.getByRole('button', { name: 'Save note' }).count(), 0);
    // The words are still there to copy.
    assert.equal(await dialog.locator('textarea').inputValue(), 'My note');
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await closed();
  });

  await check('Billing settings ask before they drop edits', async () => {
    const effective = await iso(3);
    await act({
      kind: 'update',
      id: 2,
      name: 'Research',
      color: 1,
      icon: 1,
      billing: {
        effective,
        terms: { billable: true, rate: 100, currency: 'USD', rounding: null, budget: null },
      },
    });
    await go('Settings');
    for (const [open, change] of [
      ['Edit default rounding', () => dialog.getByLabel('Rounding').first().selectOption('up')],
      ['Change billing time zone', () => dialog.locator('select').selectOption('Pacific/Auckland')],
    ]) {
      await go(open);
      await dialog.waitFor();
      // Nothing changed yet.
      await p.keyboard.press('Escape');
      await closed();
      for (const leave of [() => p.keyboard.press('Escape'), () => go('Cancel')]) {
        await go(open);
        await change();
        await leave();
        await p.getByRole('heading', { name: 'Discard your changes?' }).waitFor();
        await go('Keep editing');
        assert.equal(await dialog.count(), 1);
        await p.keyboard.press('Escape');
        await go('Discard changes');
        await closed();
      }
    }
  });

  await check('Start again and the search count speak clearly', async () => {
    await act({ kind: 'start', id: 1, note: 'Long call' });
    await act({ kind: 'stop', id: 1 });
    await act({ kind: 'start', id: 2 });
    await menu('Search time entries');
    await field('Search time entries').pressSequentially('long call');
    const status = p.locator('.search .groupname [role=status]');
    await status.getByText('1 entry', { exact: true }).waitFor();
    assert.equal((await status.innerText()).trim(), '1 entry', 'Only the count is announced');
    await p
      .locator('.search')
      .getByText(/ tracked$/)
      .waitFor();
    const again = p.getByRole('button', { name: 'Start again, Studio', exact: true });
    assert.match(await again.getAttribute('title'), /^Start again/);
    assert.match(await again.locator('svg').getAttribute('class'), /play/);
    assert.ok(await again.getByText('Start again', { exact: true }).isVisible());
    await p.setViewportSize({ width: 680, height: 520 });
    assert.equal(await again.getByText('Start again', { exact: true }).isVisible(), false);
    assert.ok(await again.isVisible());
    await p.setViewportSize({ width: 1024, height: 710 });
    await act({ kind: 'start', id: 1, mode: 'parallel' });
    await p.getByTitle('Start again when Studio stops').first().waitFor();
    assert.ok(await again.first().isDisabled());
    await go('Close search');
  });

  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
  await saveWindowCoverage(app);
} catch (error) {
  await captureFailure('unsaved-desktop', app, error);
  throw error;
} finally {
  await clean(home, app);
}

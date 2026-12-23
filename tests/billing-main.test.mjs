import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { test } from 'node:test';
import { desktop } from './main-fixture.mjs';
import { exact } from '../src/billing-model.ts';

const create = { kind: 'create', name: 'Studio', color: 1, icon: 1, pinned: false, start: false };
const query = { period: 'month', day: new Date(2026, 10, 1).getTime() };

test('report IPC checks revisions, input and cancellation before showing an export destination', async (t) => {
  const { calls, invoke, act, dialog } = await desktop(t);
  assert.equal(invoke('budgets'), undefined);
  act({
    ...create,
    billing: {
      effective: '2020-01-01',
      terms: { billable: true, rate: null, currency: 'USD', rounding: exact, budget: null },
    },
  });
  assert.throws(() => invoke('edit-bounds', 1, 1, 0, 10, 0), /changed/);
  for (const args of [
    [1, 1, 80, 10],
    [0, 1, 0, 5],
    [1, 0, 0, 1],
    [1, '1', 0, 1],
    [1, 2, -1, 0],
    [1, 1, 0, 8640000000000001],
  ])
    assert.throws(() => invoke('edit-bounds', ...args, 1), /Invalid time/);
  assert.equal(invoke('edit-bounds', 1, 1, 0, 10, 1).earliest, 0);
  await assert.rejects(invoke('billing-report', query, 0), /changed/);
  await assert.rejects(invoke('billing-report', { ...query, period: 'year' }, 1));
  await assert.rejects(invoke('billing-report', query, 1), /calculate/);
  await assert.rejects(invoke('billing-csv', { ...query, file: 'forbidden.csv' }, 1));
  assert.match((await invoke('billing-csv', query, 0)).error, /changed/);
  calls.worker.reply = () => ({ report: { totals: { tracked: 0 } } });
  assert.deepEqual(await invoke('billing-report', query, 1), { totals: { tracked: 0 } });
  const paused = Promise.withResolvers();
  calls.worker.reply = () => paused.promise;
  const request = invoke('billing-report', query, 1);
  act({ kind: 'hideAmounts', value: true });
  paused.resolve({ report: {} });
  await assert.rejects(request, /changed/);
  dialog.showSaveDialog = async () => ({ canceled: true });
  assert.deepEqual(await invoke('billing-csv', query, 2), { canceled: true });
  dialog.showSaveDialog = async () => {
    assert.match((await invoke('billing-csv', query, 2)).error, /Finish/);
    act({ kind: 'hideAmounts', value: false });
    return { filePath: 'stale.csv' };
  };
  assert.match((await invoke('billing-csv', query, 2)).error, /changed/);
  assert.ok(!calls.jobs.includes('billing-csv'));
  const jobs = [];
  dialog.showSaveDialog = async (_win, opts) => ({ filePath: opts.defaultPath });
  calls.worker.reply = (job) => {
    jobs.push(job);
    return {};
  };
  assert.deepEqual(await invoke('billing-csv', query, 3), {});
  act({ kind: 'hideAmounts', value: true });
  assert.deepEqual(await invoke('billing-csv', query, 4), {});
  assert.equal(jobs[0].trackingOnly, false);
  assert.equal(jobs[0].hidden, false);
  assert.equal(jobs[1].hidden, true);
  assert.match(jobs[1].file, /hours-month-2026-11-01/);
  await assert.rejects(invoke('billing-csv', { ...query, trackingOnly: 'yes' }, 4));
  assert.deepEqual(await invoke('billing-csv', { ...query, trackingOnly: true }, 4), {});
  assert.equal(jobs[2].trackingOnly, true);
  assert.match(jobs[2].file, /time-month-2026-11-01/);
  calls.worker.reply = () => ({ error: 'Drive unavailable.' });
  assert.equal((await invoke('billing-csv', query, 4)).error, 'Drive unavailable.');
  dialog.showSaveDialog = async () => {
    throw Error('secret filename');
  };
  assert.match((await invoke('billing-csv', query, 4)).error, /Could not export/);
  await calls.service.restoreWith(async () =>
    assert.throws(() => calls.service.claimBudgetAlerts(['test']), /Restore/),
  );
});

test('custom dates, chosen projects and notes reach the export only as requested', async (t) => {
  const { calls, invoke, act, dialog } = await desktop(t);
  const terms = { billable: true, rate: null, currency: 'USD', rounding: exact, budget: null };
  act({ ...create, billing: { effective: '2020-01-01', terms } });
  const jobs = [];
  calls.worker.reply = (job) => {
    jobs.push(job);
    return { report: {} };
  };
  const titles = [];
  dialog.showSaveDialog = async (_win, opts) => {
    titles.push(opts.title);
    return { filePath: opts.defaultPath };
  };
  const custom = { period: 'custom', from: '2026-11-01', to: '2026-11-14' };
  const save = (options) => invoke('billing-csv', { ...custom, ...options }, 1);
  for (const [options, file, title] of [
    [{}, 'billing-2026-11-01-to-2026-11-14', 'Export billing hours, rates and amounts'],
    [
      { to: custom.from, notes: true },
      'billing-2026-11-01',
      'Export billing hours, rates and amounts, with notes',
    ],
    [{ trackingOnly: true, notes: true }, 'time-2026-11-01-to-2026-11-14', 'Export tracked time, with notes'],
    // Billing decides what a file holds for the chosen projects alone.
    [{ projects: [2] }, 'time-2026-11-01-to-2026-11-14', 'Export tracked time'],
  ]) {
    assert.deepEqual(await save(options), {});
    const job = jobs.at(-1);
    assert.equal(job.file, 'Clockstitch-' + file + '.csv');
    assert.equal(titles.at(-1), title);
    assert.equal(job.notes, options.notes ?? false);
    assert.deepEqual(job.query.projects, options.projects);
  }
  await invoke('billing-report', { ...custom, projects: [1] }, 1);
  assert.deepEqual(jobs.at(-1).query, { ...custom, projects: [1] });
  const before = jobs.length;
  for (const bad of [
    { to: '2026-10-31' },
    { from: '2025-11-13' },
    { from: '1969-12-31', to: '1969-12-31' },
    { to: '2026-02-30' },
    { to: undefined },
    { day: query.day },
    { projects: [] },
    { projects: ['1'] },
  ])
    for (const channel of ['billing-report', 'billing-csv'])
      await assert.rejects(invoke(channel, { ...custom, ...bad }, 1), JSON.stringify(bad));
  await assert.rejects(save({ notes: 'yes' }));
  assert.equal(jobs.length, before);
});

test('the export dialog offers only tracked time when no billable project is active', async (t) => {
  const { calls, invoke, act, dialog } = await desktop(t);
  act(create);
  const jobs = [];
  calls.worker.reply = (job) => {
    jobs.push(job);
    return {};
  };
  dialog.showSaveDialog = async (_win, opts) => {
    assert.equal(opts.title, 'Export tracked time');
    assert.match(opts.defaultPath, /time-month-2026-11-01/);
    return { filePath: opts.defaultPath };
  };
  assert.deepEqual(await invoke('billing-csv', { ...query, trackingOnly: false }, 1), {});
  assert.equal(jobs.find((job) => job.kind === 'billing-csv').trackingOnly, true);
});

test('desktop budget delivery is opt-in, masks rates and cannot stop a replacement timer', async (t) => {
  for (const notifications of [true, false, 'denied', 'disabled']) {
    const { calls, invoke, act, time } = await desktop(t, { notifications });
    const budget = {
      minutes: 60,
      period: 'lifetime',
      basis: 'billable',
      overage: 'review',
      thresholds: [80, 90, 100],
      desktop: notifications !== 'disabled',
    };
    const billing = {
      effective: '2026-01-01',
      terms: { billable: true, rate: 123.45, currency: 'USD', rounding: exact, budget },
    };
    const meter = { projectId: 1, budget, used: 7200000, from: 0, until: Infinity };
    calls.worker.reply = (job) => (job.kind === 'meters' ? { meters: [meter] } : {});
    act({ ...create, billing, start: true });
    await flush();
    const update = invoke('budgets');
    assert.equal(update.alerts.length, 1);
    assert.deepEqual(invoke('budgets').alerts, [], 'a reload must not replay the last alert');
    assert.match(update.alerts[0].message, /over budget/);
    assert.doesNotMatch(update.alerts[0].message, /123|USD/);
    assert.equal(calls.notifications?.length ?? 0, notifications === true ? 1 : 0);
    if (notifications === 'denied')
      assert.ok(calls.errors.includes('Desktop budget notification unavailable.'));
    assert.equal(update.desktopUnavailable, notifications === 'denied' || notifications === false);
    calls.notifications?.[0].emit('click');
    time.take(5000)();
    const stale = invoke('snapshot').revision;
    act({ kind: 'stop', id: 1 });
    act({ kind: 'start', id: 1 });
    await flush();
    const current = invoke('snapshot').entries[0];
    assert.match(invoke('act', stale, { kind: 'stop', id: 1 }).error, /changed/);
    assert.deepEqual(invoke('snapshot').entries[0], current);
    assert.equal(current.end, null);
    assert.deepEqual(invoke('budgets').alerts, []);
    assert.equal(calls.notifications?.length ?? 0, notifications === true ? 1 : 0);
  }
});

test('desktop permission is checked again on test and only OS settings can open', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const options = { platform, macPermission: 'disabled', toastSetting: 'DisabledForApplication' };
    const { invoke, calls } = await desktop(t, options);
    assert.equal(await invoke('check-alert-permission'), 'disabled');
    assert.equal(await invoke('test-budget-alert'), 'disabled');
    assert.equal(calls.notifications, undefined);
    assert.equal(await invoke('open-notification-settings', 'https://example.invalid'), true);
    assert.deepEqual(calls.launches, [
      platform === 'darwin'
        ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
        : 'ms-settings:notifications',
    ]);
    if (platform === 'win32')
      assert.match(calls.permissionArgs.at(-1), /CreateToastNotifier\('app\.clockstitch\.timetracker'\)/);
    options.macPermission = 'allowed';
    options.toastSetting = 'Enabled';
    const test = invoke('test-budget-alert');
    await flush();
    calls.notifications[0].emit('show');
    assert.equal(await test, 'sent');
  }
});

test('Windows first use posts only on request and rechecks the newly registered sender', async (t) => {
  for (const [setting, expected] of [
    ['Enabled', 'sent'],
    ['DisabledForApplication', 'disabled'],
    ['NoSenderRecord', 'unconfirmed'],
  ]) {
    const options = { toastSetting: 'NoSenderRecord' };
    const { invoke, calls } = await desktop(t, options);
    assert.equal(await invoke('check-alert-permission'), 'first-use');
    assert.equal(calls.notifications, undefined);
    const pending = invoke('test-budget-alert');
    await flush();
    options.toastSetting = setting;
    calls.notifications[0].emit('show');
    assert.equal(await pending, expected);
    assert.equal(calls.notifications.length, 1);
  }
});

test('quiet banners and policy blocks do not send, and unknown permissions cannot confirm delivery', async (t) => {
  const mac = await desktop(t, { platform: 'darwin', macPermission: 'quiet' });
  assert.equal(await mac.invoke('test-budget-alert'), 'quiet');
  assert.equal(mac.calls.notifications, undefined);
  const options = { toastSetting: 'DisabledByGroupPolicy' };
  const win = await desktop(t, options);
  assert.equal(await win.invoke('test-budget-alert'), 'disabled');
  assert.equal(win.calls.notifications, undefined);
  options.toastSetting = '';
  assert.equal(await win.invoke('check-alert-permission'), 'unknown');
  const attempt = win.invoke('test-budget-alert');
  await flush();
  win.calls.notifications[0].emit('show');
  assert.equal(await attempt, 'unconfirmed');
});

test('a test alert reports native delivery, never changes usage and cannot replay a budget notification', async (t) => {
  const { calls, invoke, time, app } = await desktop(t);
  const before = invoke('snapshot');
  const failed = invoke('test-budget-alert', { title: 'private project name' });
  const repeat = invoke('test-budget-alert');
  await flush();
  assert.equal(calls.notifications.length, 1);
  const [testAlert] = calls.notifications;
  assert.equal(testAlert.options.title, 'Clockstitch · Test alert');
  assert.equal(testAlert.listenerCount('click'), 0);
  testAlert.emit('failed', {}, 'private OS details');
  assert.equal(await failed, 'unavailable');
  assert.equal(await repeat, 'unavailable');
  assert.deepEqual(calls.errors, ['Desktop budget notification unavailable.']);
  const recovered = invoke('test-budget-alert');
  await flush();
  calls.notifications.at(-1).emit('show');
  assert.equal(await recovered, 'sent');
  const silent = invoke('test-budget-alert');
  await flush();
  // Leave the update and backup timers alone.
  time.take(30000, { newest: true })();
  assert.equal(await silent, 'unconfirmed');
  assert.deepEqual(invoke('snapshot'), before);
  assert.equal(invoke('budgets'), undefined);
  app.emit('before-quit', { preventDefault() {} });
  assert.throws(() => invoke('test-budget-alert'), /main window/);
});

test('resume catches missed thresholds once and late OS failures leave the live timer alone', async (t) => {
  const { calls, invoke, act, powerMonitor } = await desktop(t);
  const budget = {
    minutes: 60,
    period: 'lifetime',
    basis: 'tracked',
    overage: 'warn',
    thresholds: [80, 90, 100],
    desktop: true,
  };
  const terms = { billable: false, rate: null, currency: 'USD', rounding: null, budget };
  const active = { id: 1, since: Date.now(), prior: 0, group: 0 };
  const meter = { projectId: 1, active, budget, used: 0, from: 0, until: Infinity };
  calls.worker.reply = () => ({ meters: [meter] });
  act({ ...create, billing: { effective: '2026-01-01', terms }, start: true });
  await flush();
  assert.equal(invoke('budgets').alerts.length, 0);
  active.since -= 55 * 60000;
  powerMonitor.emit('resume');
  powerMonitor.emit('unlock-screen');
  await flush();
  assert.equal(calls.notifications.length, 1);
  assert.match(calls.notifications[0].options.body, /90% threshold/);
  calls.notifications[0].emit('failed', {}, 'private OS details');
  assert.equal(invoke('budgets').desktopUnavailable, true);
  assert.equal(calls.messages.at(-1)[0], 'budget-update');
  assert.equal(calls.messages.at(-1)[1].desktopUnavailable, true);
  assert.deepEqual(calls.messages.at(-1)[1].alerts, []);
  active.since -= 6 * 60000;
  powerMonitor.emit('unlock-screen');
  await flush();
  assert.equal(calls.notifications.length, 2);
  assert.match(calls.notifications[1].options.body, /over budget/);
  calls.notifications[1].emit('show');
  assert.equal(invoke('budgets').desktopUnavailable, false);
  assert.equal(invoke('snapshot').entries[0].end, null);
});

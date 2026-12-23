import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, win32 } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { desktop } from './main-fixture.mjs';
import { unpackWeek } from '../src/model.ts';
import { profileId } from '../src/helper-profiles.ts';

const connect = { kind: 'connect', name: 'Desktop' };

test('Windows startup isolates the browser cache and repairs only our own shortcut', async (t) => {
  const { calls, paths, process, invoke, act, time, main } = await desktop(t);
  assert.equal(paths.userData, join(process.env.LOCALAPPDATA, 'Clockstitch Time Tracker'));
  assert.equal(paths.sessionData, join(paths.userData, 'Browser'));
  assert.match(main.config.icon, /mark\.ico$/);
  assert.equal(calls.shortcuts.length, 1);
  const [link, op, properties] = calls.shortcuts[0];
  assert.ok(link.endsWith('Clockstitch.lnk'));
  assert.equal(op, 'update');
  assert.deepEqual(properties, { target: process.execPath, appUserModelId: 'app.clockstitch.timetracker' });
  const other = await desktop(t, { shortcut: 'different-app.exe' });
  assert.deepEqual(other.calls.shortcuts, []);
  const setup = invoke('setup');
  for (const key of ['prompt', 'helper', 'mcp']) assert.ok(!(key in setup));
  act(connect);
  const profile = profileId(calls.service.connectionCode(1));
  await invoke('copy', 'prompt', 1);
  assert.match(calls.copied, /Windows PC/);
  await invoke('copy', 'helper', 1);
  assert.match(
    calls.copied,
    /^& \{ \$env:ELECTRON_RUN_AS_NODE='1'; & '.*Clockstitch\.exe' '.*connector\.cjs' @args \| Write-Output; if \(\$LASTEXITCODE\) \{ throw 'Clockstitch helper failed\.' \} \} --profile [a-f0-9]{32} status$/,
  );
  assert.ok(calls.copied.endsWith('--profile ' + profile + ' status'));
  await assert.rejects(invoke('check-helper', 1), /Invalid local response/);
  assert.deepEqual(calls.helper.args, [
    join(process.resourcesPath, 'connector.cjs'),
    '--profile',
    profile,
    'ping',
  ]);
  const image = calls.tray.image;
  time.take(100)();
  assert.equal(calls.tray.image, image);
  assert.ok(image.path.endsWith('tray-0.ico'));
  assert.equal(calls.tray.tip, 'Clockstitch · 0 running');
});

test('a second instance, unreadable initial snapshot and canceled recovery all stop startup', async (t) => {
  const second = await desktop(t, { locked: true });
  assert.equal(second.calls.quits, 1);
  assert.equal(second.windows.length, 0);
  const failed = await desktop(t, { failure: 'snapshot' });
  assert.deepEqual(failed.calls.errors, [['Unable to open Clockstitch', 'Unable to read history']]);
  assert.equal(failed.calls.storeClosed, true);
  assert.equal(failed.calls.quits, 1);
  const canceled = await desktop(t, { failure: 'corrupt' });
  assert.deepEqual(canceled.calls.prompt.buttons, ['Cancel', 'Restore backup']);
  assert.match(canceled.calls.prompt.detail, /0 projects · 0 time entries/);
  assert.doesNotMatch(canceled.calls.prompt.detail, /Running timers/);
  assert.equal(canceled.calls.quits, 1);
  assert.equal(canceled.windows.length, 0);
});

test('resizing replaces window state without modifying the previous snapshot', async (t) => {
  const { main, paths, time } = await desktop(t);
  const file = join(paths.userData, 'window-state.json');
  const previous = JSON.stringify({ width: 800, height: 600, maximized: false });
  writeFileSync(file, previous);
  // A hard link records in-place changes without holding the destination open on Windows.
  const snapshot = join(paths.userData, 'previous-window-state.json');
  linkSync(file, snapshot);
  main.getNormalBounds = () => ({ x: 0, y: 25, width: 833, height: 614 });
  main.isMaximized = () => false;
  main.emit('resize');
  time.take(300)();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...main.getNormalBounds(), maximized: false });
  assert.equal(readFileSync(snapshot, 'utf8'), previous);
});

for (const platform of ['darwin', 'win32']) {
  test(platform + ' menus reach every main destination and only open built-in links', async (t) => {
    const { calls, menu, shell } = await desktop(t, { platform });
    const items = calls.menu.flatMap((item) => item.submenu ?? []);
    const keys = items.map((item) => item.accelerator).filter(Boolean);
    assert.equal(new Set(keys).size, keys.length, 'Each shortcut has one meaning');
    for (const [label, accelerator, view] of [
      ['New project', 'CmdOrCtrl+N', 'new'],
      ['Add time', 'CmdOrCtrl+T', 'add'],
      ['Search time entries', 'CmdOrCtrl+F', 'search'],
      ['Time entries', 'CmdOrCtrl+2', 'history'],
      ['Projects', 'CmdOrCtrl+3', 'projects'],
      ['Reports', 'CmdOrCtrl+4', 'reports'],
      ['Keyboard shortcuts', 'CmdOrCtrl+/', 'shortcuts'],
    ]) {
      assert.equal(items.find((item) => item.label === label).accelerator, accelerator);
      menu(label);
      assert.deepEqual(calls.messages.at(-1), ['page', view]);
    }
    const guide = 'https://github.com/clockstitch/clockstitch/blob/main/docs/guide.md';
    const issues = 'https://github.com/clockstitch/clockstitch/issues/new/choose';
    menu('User guide');
    menu('Report a problem');
    assert.deepEqual(calls.launches, [guide, issues]);
    shell.openExternal = async () => {
      throw Error('No browser');
    };
    menu('User guide');
    await flush();
    assert.deepEqual(calls.errors, [['Could not open the page', 'Visit ' + guide]]);
  });
}

test('the delete confirmation shows a backup time on the chosen clock', async (t) => {
  const { calls, invoke } = await desktop(t);
  const created = new Date(2026, 6, 15, 14, 5).getTime();
  calls.worker.reply = () => ({ status: { items: [{ file: 'manual', kind: 'manual', created }] } });
  for (const [clock, time] of [
    ['12', /\b0?2:05/],
    ['24', /\b14:05/],
  ]) {
    invoke('set-device', { clock });
    await invoke('backup', { kind: 'delete', file: 'manual' });
    assert.match(calls.prompt.detail, time);
  }
});

test('native dialogs follow a 24-hour Mac while the setting is System', async (t) => {
  for (const [platform, macClock, time] of [
    ['darwin', 'AppleICUForce24HourTime', /\b14:05/],
    ['darwin', 'AppleICUForce12HourTime', /\b0?2:05/],
    ['win32', 'AppleICUForce24HourTime', undefined],
  ]) {
    const { calls, invoke } = await desktop(t, { platform, macClock });
    const created = new Date(2026, 6, 15, 14, 5).getTime();
    calls.worker.reply = () => ({ status: { items: [{ file: 'manual', kind: 'manual', created }] } });
    await invoke('backup', { kind: 'delete', file: 'manual' });
    const local = new Date(created).toLocaleTimeString(undefined, { timeStyle: 'medium' });
    if (time) assert.match(calls.prompt.detail, time);
    else assert.ok(calls.prompt.detail.includes(local), 'Windows keeps the format of its region');
  }
});

test('only the newest search for the current data reaches the window', async (t) => {
  const { act, calls, invoke, windows, menu } = await desktop(t);
  act({ kind: 'create', name: 'Studio', color: 0, icon: 0, start: false });
  const { revision } = calls.service.snapshot();
  const queries = [];
  const replies = [];
  calls.worker.reply = (job) => {
    if (job.kind !== 'search') return {};
    queries.push(job.query.text);
    return new Promise((resolve) => replies.push(resolve));
  };
  const search = (text, at = revision) => invoke('search', { text, limit: 100 }, at);
  const page = { entries: [], more: false };
  const first = search('a');
  await flush();
  const skipped = search('ab');
  const last = search('abc');
  await flush();
  assert.deepEqual(queries, ['a'], 'One search runs at a time');
  replies.shift()({ search: page });
  assert.equal(await first, undefined);
  assert.equal(await skipped, undefined);
  await flush();
  assert.deepEqual(queries, ['a', 'abc']);
  replies.shift()({ search: page });
  assert.equal(await last, page);
  // The data can change before or during a search.
  assert.equal(await search('old', revision - 1), undefined);
  const during = search('during');
  await flush();
  act({ kind: 'start', id: 1 });
  replies.shift()({ search: page });
  assert.equal(await during, undefined);
  const failed = search('fails', revision + 1);
  await flush();
  replies.shift()({ error: 'Unavailable' });
  await assert.rejects(failed, /Could not search/);
  await assert.rejects(search('x'.repeat(201)));
  assert.deepEqual(invoke('project-use', 1), { entries: true, billed: 0, billedMs: 0 });
  assert.throws(() => invoke('project-use', '1'), /Invalid project/);
  menu('Mini timer');
  const mini = windows[1].webContents;
  await assert.rejects(
    invoke.as(mini, 'search', { text: 'a', limit: 100 }, revision + 1),
    /Use the main window/,
  );
});

for (const platform of ['darwin', 'win32']) {
  test(platform + ' menu actions, login visibility, permissions and delayed window events', async (t) => {
    const { app, calls, main, menu, windows, nativeTheme, hasBounds, time } = await desktop(t, {
      platform,
      login: true,
    });
    app.emit('second-instance');
    main.hide();
    main.emit('ready-to-show');
    assert.equal(main.isVisible(), platform !== 'darwin');
    const session = main.webContents.session;
    assert.equal(session.check(main.webContents, 'geolocation'), false);
    const result = t.mock.fn();
    session.request(main.webContents, 'media', result);
    assert.deepEqual(result.mock.calls[0].arguments, [false]);
    main.minimized = true;
    main.emit('resize');
    time.take(300)();
    assert.equal(hasBounds(), false);
    menu('Open timers');
    assert.ok(main.visible && !main.minimized);
    assert.deepEqual(calls.messages.at(-1), ['page', 'timers']);
    menu('What’s new');
    assert.deepEqual(calls.messages.at(-1), ['page', 'highlights']);
    for (const label of [
      platform === 'darwin' ? 'Settings…' : 'Settings',
      'Local backups and integrations',
    ]) {
      menu(label);
      assert.deepEqual(calls.messages.at(-1), ['page', 'settings']);
    }
    nativeTheme.emit('updated');
    assert.ok(main.color);
    menu('Mini timer');
    const first = windows[1];
    menu('Mini timer');
    first.emit('ready-to-show');
    assert.equal(first.visible, false);
    menu('Mini timer');
    assert.ok(first.visible);
    assert.ok(first.bounds.y + first.bounds.height < 890);
    first.destroyed = true;
    menu('Mini timer');
    const stale = windows[2];
    stale.destroyed = true;
    menu('Mini timer');
    const current = windows[3];
    stale.emit('closed');
    stale.emit('ready-to-show');
    current.emit('ready-to-show');
    assert.ok(current.visible && !stale.visible);
    main.destroyed = true;
    main.hide();
    app.emit('activate');
    assert.equal(main.visible, false);
    main.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.deepEqual(calls.errors, []);
  });
}

test('window subscriptions transfer a second snapshot only if its revision changed', async (t) => {
  const { act, invoke } = await desktop(t);
  const { revision } = invoke('snapshot');
  assert.equal(invoke('snapshot', revision), undefined);
  act(connect);
  assert.deepEqual(invoke('snapshot', revision), invoke('snapshot'));
});

test('week transfers preserve entry order, notes and zero overrides across block boundaries', async (t) => {
  const { invoke, calls } = await desktop(t);
  const { revision } = invoke('snapshot');
  assert.throws(() => invoke('history', 0, revision + 1, 'blocks'), /History changed/);
  assert.deepEqual(unpackWeek(invoke('history', 0, revision, 'blocks')), []);
  const entries = Array.from({ length: 1025 }, (_, i) => ({
    id: i + 1,
    projectId: 1,
    start: 2050 - 2 * i,
    end: 2051 - 2 * i,
    note: 'Review 🕐, "quoted"\n' + i,
    ...(i === 512 ? { billableMinutes: 0 } : {}),
  }));
  t.mock.method(calls.service, 'history', () => entries);
  assert.deepEqual(invoke('history', 0, revision), entries);
  const reply = invoke('history', 0, revision, 'blocks');
  assert.ok('blocks' in reply, 'A busy week should cross the bridge in blocks.');
  assert.deepEqual(
    reply.blocks.map((block) => JSON.parse(block).length),
    [512, 512, 1],
  );
  assert.deepEqual(unpackWeek(reply), entries);
});

test('late local bridge errors revoke access once and preserve disabled state', async (t) => {
  const { calls, act, invoke } = await desktop(t);
  act(connect);
  const code = calls.service.connectionCode(1);
  assert.ok(calls.enabled);
  calls.bridgeError(Error('listen failed'));
  const before = invoke('snapshot');
  assert.equal(before.clients, undefined);
  assert.equal(calls.enabled, false);
  await assert.rejects(
    calls.service.tool('Local MCP', { op: 'status' }, new AbortController().signal, code),
    /revoked/,
  );
  calls.bridgeError(Error('late failure'));
  assert.deepEqual(invoke('snapshot'), before);
  assert.equal(calls.errors.length, 2);
  t.mock.method(calls.service, 'dispatch', () => {
    throw 'private';
  });
  assert.deepEqual(invoke('act', before.revision, connect), { error: 'Could not save changes.' });
});

test('worker errors preserve backup status and withhold unsafe details', async (t) => {
  const { calls, invoke, time } = await desktop(t);
  const check = time.take(30000);
  // The update check and automatic copy interval have the same delay.
  const automatic = time.take(30000);
  check();
  assert.deepEqual(calls.updates, ['check']);
  const status = { items: [{ file: 'manual' }], destination: { folder: 'drive' } };
  calls.worker.reply = () => ({ error: 'Drive offline', status });
  automatic();
  await flush();
  assert.deepEqual(calls.messages.at(-1), ['backups', { ...status, warning: 'Drive offline' }]);
  assert.deepEqual(await invoke('backup', { kind: 'delete', file: 'manual' }), { error: 'Drive offline' });
  assert.deepEqual(await invoke('backup', { kind: 'folder' }), { error: 'Drive offline', status });
  calls.worker.reply = () => {
    throw 'worker failure';
  };
  automatic();
  await flush();
  assert.deepEqual(calls.messages.at(-1), [
    'backups',
    { items: [], warning: 'Automatic backups unavailable.', destination: undefined },
  ]);
  assert.deepEqual(await invoke('backup', { kind: 'create' }), { error: 'Backup operation failed.' });
  calls.worker.reply = () => ({});
  assert.deepEqual(await invoke('backup', { kind: 'restore', token: 'bad', resume: false }), {
    error: 'Restore failed.',
  });
});

test('a revoked CSV request cannot write after a picker or commit after preview', async (t) => {
  const { calls, act, dialog } = await desktop(t);
  act(connect);
  const id = calls.service.snapshot().clients[0].id;
  const run = (op, signal) => calls.transfer(op, signal, id);
  assert.deepEqual(await run('export', AbortSignal.abort()), { canceled: true });
  dialog.showSaveDialog = async () => {
    act({ kind: 'permission', id, access: 'read' });
    return { filePath: 'not-written.csv' };
  };
  assert.deepEqual(await run('export', new AbortController().signal), { canceled: true });
  assert.equal(calls.service.canRequest(id), false);
  assert.deepEqual(calls.jobs, []);
  act({ kind: 'permission', id, access: 'ask' });
  const controller = new AbortController();
  calls.worker.reply = () => {
    controller.abort();
    return { transfer: { projects: 1 } };
  };
  assert.deepEqual(await run('import', controller.signal), { canceled: true });
  assert.deepEqual(calls.jobs, ['csv-read', 'csv-cancel']);
});

test('import failure is reported even if clearing the preview also fails', async (t) => {
  const { calls, invoke, dialog } = await desktop(t);
  const transfer = () => invoke('transfer', 'import');
  assert.deepEqual(await transfer(), { error: 'Cannot read this file.' });
  for (const error of ['Disk full', undefined]) {
    calls.worker.reply = ({ kind }) => {
      if (kind === 'csv-read') return { transfer: { projects: 1, sessions: 0, skipped: 0 } };
      if (kind === 'csv-cancel') throw Error('Disconnected');
      return { error };
    };
    assert.deepEqual(await transfer(), { error: error ?? 'Import failed.' });
    assert.deepEqual(calls.jobs.slice(-3), ['csv-read', 'csv-commit', 'csv-cancel']);
  }
  dialog.showOpenDialog = async () => {
    throw 'system detail';
  };
  assert.deepEqual(await transfer(), { error: 'Could not complete transfer.' });
});

test('an update waits for transfers, flushes backups and schedules only the installed Windows copy', async (t) => {
  const { calls, invoke, dialog, process, act } = await desktop(t);
  const install = () => invoke('updates', 'install');
  await assert.rejects(install(), /installed copy/);
  process.execPath = win32.join(
    process.env.LOCALAPPDATA,
    'Programs',
    'Clockstitch Time Tracker',
    'App',
    'Clockstitch.exe',
  );
  const hold = Promise.withResolvers();
  dialog.showSaveDialog = () => hold.promise;
  const exporting = invoke('transfer', 'export');
  await assert.rejects(install(), /pending request/);
  assert.deepEqual(calls.jobs, []);
  hold.resolve({ canceled: true });
  await exporting;
  act(connect);
  await assert.rejects(calls.updater.install('expired.exe', '2.0.0', Date.now() - 1), /expired/);
  assert.equal(calls.relaunch, undefined);
  assert.ok(calls.enabled);
  await install();
  assert.deepEqual(calls.jobs, ['close', 'close']);
  assert.deepEqual(calls.relaunch, { execPath: 'verified.exe', args: ['/S', '/CLOCKSTITCHUPDATE'] });
  assert.equal(calls.exitCode, 0);
  assert.equal(calls.storeClosed, true);
  assert.equal(calls.enabled, false);
});

test('portable installs stay open and a relaunch survives a final cleanup error', async (t) => {
  const mac = await desktop(t, { platform: 'darwin' });
  await assert.rejects(mac.invoke('updates', 'install'), /from Applications/);
  assert.equal(mac.calls.exitCode, undefined);
  const { calls, process, invoke } = await desktop(t);
  delete process.env.LOCALAPPDATA;
  await assert.rejects(invoke('updates', 'install'), /installed copy/);
  process.env.LOCALAPPDATA = 'C:\\Local';
  process.execPath = win32.join(
    process.env.LOCALAPPDATA,
    'Programs',
    'Clockstitch Time Tracker',
    'App',
    'Clockstitch.exe',
  );
  calls.tray.destroy = () => {
    throw Error('Tray disconnected');
  };
  await invoke('updates', 'install');
  assert.equal(calls.exitCode, 0);
  assert.match(calls.errors[0].message, /Tray disconnected/);
});

test('a stuck backup blocks edits during shutdown and is terminated at the deadline', async (t) => {
  const { app, calls, invoke, menu, windows, powerMonitor, time, sleep } = await desktop(t);
  menu('Mini timer');
  const mini = windows[1];
  const delayed = time.take(3000);
  const check = time.take(6 * 3600000);
  calls.worker.reply = () => new Promise(() => {});
  const event = { preventDefault: t.mock.fn() };
  app.emit('before-quit', event);
  app.emit('before-quit', event);
  assert.equal(event.preventDefault.mock.callCount(), 2);
  const close = { preventDefault: t.mock.fn() };
  windows[0].emit('close', close);
  assert.equal(close.preventDefault.mock.callCount(), 1);
  const sent = calls.messages.length;
  mini.emit('blur');
  powerMonitor.emit('shutdown');
  time.take(100)();
  delayed();
  check();
  calls.updater.change({ stage: 'current' });
  await sleep();
  assert.equal(calls.messages.length, sent);
  assert.deepEqual(calls.updates, []);
  assert.equal(calls.tray.tip, undefined);
  assert.equal(calls.quits, 0);
  assert.deepEqual(invoke('act', 0, connect), { error: 'Clockstitch is closing.' });
  assert.deepEqual(invoke('backup', { kind: 'list' }), { error: 'Clockstitch is closing.' });
  assert.deepEqual(calls.jobs, ['close']);
  time.take(8000)();
  await flush();
  assert.equal(calls.terminated, true);
  assert.equal(calls.quits, 1);
});

test('a long timer notifies once, opens the app and waits while the computer is locked', async (t) => {
  const { calls, act, main, powerMonitor, sleep, invoke, dialog } = await desktop(t);
  act({ kind: 'create', name: 'Studio', color: 0, icon: 0, start: true });
  const longer = (hours) => {
    const { id, projectId } = invoke('snapshot').entries.find((e) => e.end === null);
    act({ kind: 'save', id, projectId, start: Date.now() - hours * 3600000, end: null, note: 'Private' });
  };
  longer(3);
  assert.equal(calls.notifications, undefined, 'reminders start off');
  act({ kind: 'reminder', minutes: 120 });
  assert.equal(calls.notifications.length, 1);
  const { title, body } = calls.notifications[0].options;
  assert.equal(title, 'Still working on Studio?');
  assert.match(body, /running for 3h 00m\. It keeps running until you stop it/);
  main.hide();
  calls.notifications[0].emit('click');
  assert.equal(main.isVisible(), true);
  assert.equal(invoke('snapshot').entries[0].end, null);
  powerMonitor.emit('lock-screen');
  longer(4);
  assert.equal(calls.notifications.length, 1);
  powerMonitor.emit('unlock-screen');
  assert.equal(calls.notifications.length, 2);
  // The question about time away covers a timer that passed the limit during sleep.
  powerMonitor.emit('lock-screen');
  longer(5);
  powerMonitor.emit('unlock-screen');
  assert.equal(calls.notifications.length, 3);
  longer(1.75);
  assert.equal(calls.notifications.length, 3);
  dialog.showMessageBox = async (_, options) => {
    calls.prompt = options;
    return { response: 0 };
  };
  await sleep();
  assert.match(calls.prompt.message, /Keep the time while you were away/);
  assert.equal(calls.notifications.length, 3);
});

test('failed time review and failed shutdown flush are surfaced without blocking quit', async (t) => {
  const { act, calls, app, paths, dialog, sleep } = await desktop(t);
  act({ kind: 'create', name: 'Review', icon: 1, color: 0, pinned: false, start: true });
  dialog.showMessageBox = async () => {
    throw Error('Private failure');
  };
  await sleep();
  const diagnostic = readFileSync(join(paths.userData, 'diagnostics.log'), 'utf8');
  assert.match(diagnostic, /Unable to show the time review prompt/);
  assert.doesNotMatch(diagnostic, /Private failure/);
  calls.worker.reply = () => {
    throw Error('Cannot flush');
  };
  app.emit('before-quit', { preventDefault() {} });
  await flush();
  assert.match(calls.errors[0].message, /Cannot flush/);
  assert.equal(calls.quits, 1);
});

test('a synchronous worker failure during shutdown still completes quit', async (t) => {
  const { app, calls } = await desktop(t);
  calls.worker.run = () => {
    throw Error('Worker not available');
  };
  app.emit('before-quit', { preventDefault() {} });
  await flush();
  assert.match(calls.errors[0].message, /Worker not available/);
  assert.equal(calls.quits, 1);
});

test('profile cleanup retries on the next change if the profile was inaccessible', async (t) => {
  const { act, calls, paths } = await desktop(t);
  act(connect);
  const stale = join(paths.userData, 'helper-' + 'a'.repeat(32) + '.key');
  mkdirSync(stale);
  act({ kind: 'connect', name: 'Work' });
  assert.ok(calls.errors.includes('Could not clean up inactive helper profiles.'));
  rmdirSync(stale);
  writeFileSync(stale, 'stale');
  act({ kind: 'permission', id: 1, access: 'read' });
  assert.equal(existsSync(stale), false);
});

test('device settings load at startup and changes reach both windows', async (t) => {
  const { calls, invoke, main, menu, paths, windows } = await desktop(t);
  const file = join(paths.userData, 'device-settings.json');
  const { device } = invoke('setup');
  assert.equal(device.clock, 'system');
  assert.equal(existsSync(file), false);
  menu('Mini timer');
  calls.messages.length = 0;
  const next = { ...device, clock: '24', idleMinutes: 10 };
  assert.deepEqual(invoke('set-device', { clock: '24', idleMinutes: 10 }), next);
  assert.deepEqual(calls.messages, [
    ['device', next],
    ['device', next],
  ]);
  assert.deepEqual(invoke('setup').device, next);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), next);
  invoke('set-device', { clock: '24' });
  assert.throws(() => invoke('set-device', { clock: '25' }), /Invalid device setting/);
  main.webContents.mainFrame.url = 'https://example.com/';
  assert.throws(() => invoke('set-device', { clock: '12' }), /Invalid sender/);
  main.webContents.mainFrame.url = 'app://clockstitch/index.html#main';
  assert.equal(calls.messages.length, 2);
  windows[1].destroyed = true;
  invoke('set-device', { clock: '12' });
  assert.equal(calls.messages.length, 3);
});

test('an uncaught error is recorded without its text and closes the app once', async (t) => {
  const { calls, process, paths, act, invoke } = await desktop(t);
  act({ kind: 'create', name: 'Secret project', icon: 1, color: 0, pinned: false, start: true });
  process.emit('uncaughtException', Error('Secret project'));
  process.emit('uncaughtException', Error('Again'));
  assert.equal(calls.errors.filter((error) => error[0] === 'Clockstitch has to close').length, 1);
  assert.match(calls.errors.flat().join(), /running timers keep counting/);
  assert.equal(calls.exitCode, 1);
  assert.equal(calls.storeClosed, true);
  assert.deepEqual(invoke('act', 0, connect), { error: 'Clockstitch is closing.' });
  const log = readFileSync(join(paths.userData, 'diagnostics.log'), 'utf8');
  assert.equal(log.match(/uncaught exception \[main, 1\.0\.0, win32/g).length, 2);
  assert.doesNotMatch(log, /Secret|Again/);
});

test('a rejected task is recorded, the app keeps running, and diagnostics can be copied', async (t) => {
  const { app, calls, process, invoke, main } = await desktop(t);
  process.emit('unhandledRejection', Error('Private detail'));
  app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed' });
  calls.worker.onFailure({
    event: 'automatic damaged',
    code: 'SQLITE 11',
    error: { name: 'Error', message: 'Private detail', stack: 'Error: Private detail' },
  });
  assert.equal(calls.exitCode, undefined);
  await invoke('copy-diagnostics');
  assert.match(calls.copied, /^Clockstitch 1\.0\.0\nwin32 /);
  assert.match(calls.copied, /unhandled rejection \[main/);
  assert.match(calls.copied, /GPU crashed \[main/);
  assert.match(calls.copied, /automatic damaged \[worker.*\n {2}Error SQLITE 11/);
  assert.doesNotMatch(calls.copied, /Private/);
  main.webContents.mainFrame.url = 'https://example.com/';
  assert.throws(() => invoke('copy-diagnostics'), /Invalid sender/);
});

test('a failed copy is reported to the window', async (t) => {
  const { calls, invoke, act } = await desktop(t);
  act(connect);
  calls.clipboardFailure = 'The clipboard is locked.';
  for (const key of ['prompt', 'helper', 'mcp', 'skill'])
    await assert.rejects(async () => invoke('copy', key, 1), /clipboard is locked/, key);
  await assert.rejects(async () => invoke('copy-diagnostics'), /clipboard is locked/);
  assert.equal(calls.copied, undefined);
  assert.throws(() => invoke('copy', 'other', 1), /Unknown setup option/);
});

test('a startup failure is recorded with its code', async (t) => {
  const { paths } = await desktop(t, { failure: 'snapshot' });
  assert.match(readFileSync(join(paths.userData, 'diagnostics.log'), 'utf8'), /startup failed \[main/);
});

test('quitting ends the process only if a worker is stuck, and late copy results reach the window', async (t) => {
  const { app, calls } = await desktop(t);
  const status = { items: [], warning: '', destination: { folder: 'drive', warning: 'Not responding' } };
  calls.worker.onStatus(status);
  assert.deepEqual(calls.messages.at(-1), ['backups', status]);
  app.emit('quit');
  assert.equal(calls.killed, undefined);
  calls.worker.blocked = true;
  app.emit('quit');
  assert.equal(calls.killed[1], 'SIGKILL');
  app.emit('before-quit', { preventDefault() {} });
  const sent = calls.messages.length;
  calls.worker.onStatus(status);
  assert.equal(calls.messages.length, sent);
  await flush();
});

test('a time zone change refreshes the worker and the windows on resume and on a timer', async (t) => {
  let zone = 'Europe/Berlin';
  const { calls, powerMonitor, time } = await desktop(t, { zone: () => zone });
  calls.worker.refreshTimeZone = t.mock.fn();
  const count = () => calls.worker.refreshTimeZone.mock.callCount();
  const { revision } = calls.service.snapshot();
  const check = time.take(60_000);
  check();
  powerMonitor.emit('resume');
  assert.equal(count(), 0);
  zone = 'Asia/Tokyo';
  powerMonitor.emit('resume');
  assert.equal(count(), 1);
  assert.equal(calls.service.snapshot().revision, revision + 1);
  zone = 'America/New_York';
  check();
  assert.equal(count(), 2);
  await flush();
});

for (const platform of ['darwin', 'win32']) {
  test(platform + ' shows a waiting request without taking the focus', async (t) => {
    const { calls, main, act, app } = await desktop(t, { platform });
    act({ kind: 'create', name: 'Studio', color: 0, icon: 0, pinned: false, start: false });
    act(connect);
    const code = calls.service.connectionCode(1);
    const focus = t.mock.method(main, 'focus');
    main.hide();
    const ask = () => {
      const request = calls.service.tool(
        'Local MCP',
        { op: 'start', id: 1 },
        new AbortController().signal,
        code,
      );
      // Attach the expected failure now, because closing the test app rejects it later.
      return assert.rejects(request, /denied/);
    };
    const deny = () =>
      act({ kind: 'answer', request: calls.service.snapshot().pending.id, decision: 'deny' });
    const attention = () => (platform === 'darwin' ? calls.badge === '1' : calls.flashing);
    let denied = ask();
    await flush();
    act({ kind: 'settings', key: 'seconds', value: false });
    assert.equal(main.isVisible(), false);
    assert.equal(focus.mock.callCount(), 0);
    assert.equal(attention(), true);
    const [notice] = calls.notifications;
    assert.equal(calls.notifications.length, 1);
    assert.equal(notice.options.title, 'Desktop wants to start the timer for “Studio”');
    assert.equal(notice.options.actions, undefined);
    notice.emit('click');
    assert.equal(main.isVisible(), true);
    assert.equal(focus.mock.callCount(), 1);
    main.emit('focus');
    assert.equal(attention(), false);
    assert.equal(notice.closed, true);
    deny();
    await denied;

    main.focused = true;
    denied = ask();
    deny();
    await denied;
    assert.equal(calls.notifications.length, 1);
    main.focused = false;
    main.hide();
    denied = ask();
    calls.notifications[1].emit('failed');
    assert.equal(main.isVisible(), true);
    assert.equal(calls.revealed, 1);
    assert.equal(focus.mock.callCount(), 1);
    deny();
    await denied;
    app.emit('activate');
  });
}

test('assistant setup and older activity are only available to the main window', async (t) => {
  const { calls, invoke, act, shell, paths } = await desktop(t);
  act({ kind: 'connect', name: 'Editor', assistant: 'cursor' });
  act({ kind: 'connect', name: 'Desk', assistant: 'claudeDesktop' });
  assert.equal(await invoke('install-assistant', 1), 'opened');
  assert.match(calls.launches.at(-1), /^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/);
  assert.equal(await invoke('install-assistant', 2), 'opened');
  const profile = profileId(calls.service.connectionCode(2));
  assert.equal(calls.launches.at(-1), join(paths.userData, 'helper-' + profile + '.mcpb'));
  shell.openExternal = async () => {
    throw Error('No application');
  };
  assert.equal(await invoke('install-assistant', 1), 'failed');
  assert.throws(() => invoke('install-assistant', 9), /no longer exists/);
  assert.deepEqual(invoke('activity', 50), { rows: [], more: false });
  const { revision } = calls.service.snapshot();
  const scope = { source: 'Desk', client: 2, since: 0 };
  assert.equal(invoke('preview-undo', scope, revision).add, 0);
  assert.throws(() => invoke('preview-undo', { ...scope, extra: 1 }, revision), /unrecognized_keys/);
});

test('updates follow the device setting and start only for a known operation', async (t) => {
  const { calls, invoke } = await desktop(t);
  assert.equal(calls.updater.autoDownload(), true);
  invoke('set-device', { autoDownload: false });
  assert.equal(calls.updater.autoDownload(), false);
  await invoke('updates', 'download');
  assert.deepEqual(calls.updates, ['download']);
  await assert.rejects(invoke('updates', 'remove'), /Unknown update/);
  assert.equal(calls.updater.restored, false);
});

if (process.platform !== 'win32') {
  for (const event of [
    'window loaded',
    'early quit',
    'quit after a crash',
    'crash and recovery',
    'neither',
  ]) {
    test('a new Mac version reports its start to the update helper: ' + event, async (t) => {
      const { app, calls, process, windows, time } = await desktop(t, {
        platform: 'darwin',
        installed: true,
      });
      const home = dirname(process.execPath);
      const bin = join(home, 'Clockstitch.app', 'Contents', 'MacOS');
      const stage = join(home, '.clockstitch-update-aB3dE6');
      mkdirSync(join(stage, 'Clockstitch.app'), { recursive: true });
      chmodSync(stage, 0o700);
      process.execPath = join(bin, 'Clockstitch');
      process.argv = [process.execPath, '--updated-from=' + basename(stage)];
      if (event === 'window loaded') windows[0].webContents.emit('did-finish-load');
      // The previous version must come back if this one cannot keep a window open.
      if (event.includes('crash')) {
        windows[0].webContents.reload = t.mock.fn();
        windows[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
      }
      if (event === 'crash and recovery') windows[0].webContents.emit('did-finish-load');
      if (event.includes('quit')) app.emit('before-quit', { preventDefault() {} });
      assert.equal(existsSync(join(stage, 'started')), !['quit after a crash', 'neither'].includes(event));
      // Cleanup after launch leaves an update from the last day alone.
      time.take(3000)();
      assert.ok(existsSync(join(stage, 'Clockstitch.app')));
      assert.equal(calls.exitCode, undefined);
    });
  }
}

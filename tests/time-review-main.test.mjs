// The questions about time away and the global shortcut, through the real main
// process with the fixture's dialog, idle time and shortcut registry.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { desktop } from './main-fixture.mjs';

const minute = 60000;
const noon = new Date(2026, 11, 10, 12).getTime();
const project = (name) => ({ kind: 'create', name, icon: 1, color: 0, pinned: false, start: false });

async function open(t, options) {
  t.mock.timers.enable({ apis: ['Date'], now: noon });
  const host = await desktop(t, options);
  const { act, calls, clock, dialog, invoke } = host;
  clock.now = Date.now();
  const prompts = [];
  // Answer each question in turn. A function can change something first.
  const answers = [];
  dialog.showMessageBox = async (_, options) => {
    prompts.push(options);
    const next = answers.shift() ?? 0;
    return { response: typeof next === 'function' ? await next() : next };
  };
  for (const name of ['North', 'South', 'West']) act(project(name));
  return {
    ...host,
    prompts,
    answers,
    entries: () => calls.service.snapshot().entries.map((e) => ({ ...e })),
    snapshot: () => calls.service.snapshot(),
    advance(minutes) {
      t.mock.timers.tick(minutes * minute);
      clock.now = Date.now();
    },
    setDevice: (patch) => invoke('set-device', patch),
  };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};
const times = (entries) =>
  entries.map((e) => [e.projectId, (e.start - noon) / minute, e.end && (e.end - noon) / minute]).toSorted();

test('returning after sleep offers to keep, remove or stop at the time the user left', async (t) => {
  const h = await open(t);
  h.act({ kind: 'start', id: 1 });
  h.act({ kind: 'start', id: 2, mode: 'parallel' });
  const away = async (answer) => {
    h.advance(10);
    h.powerMonitor.emit('lock-screen');
    h.advance(40);
    h.answers.push(answer);
    h.powerMonitor.emit('unlock-screen');
    await settle();
  };
  const before = h.entries();
  await away(0);
  assert.deepEqual(h.entries(), before);
  const [prompt] = h.prompts;
  assert.deepEqual(prompt.buttons, ['Keep time', 'Remove away time', 'Stop when I left']);
  assert.equal(prompt.cancelId, 0);
  assert.match(prompt.detail, /12:10.*12:50.*\(0h 40m\)/s);
  assert.match(prompt.detail, /(North and South|South and North) kept running/);

  // Working on before answering must not lose the time since the return.
  await away(() => {
    h.advance(5);
    return 1;
  });
  assert.deepEqual(times(h.entries()), [
    [1, 0, 60],
    [1, 100, null],
    [2, 0, 60],
    [2, 100, null],
  ]);
  const { undo } = h.snapshot();
  assert.deepEqual([undo.kind, undo.count], ['removeAway', 2]);
  assert.deepEqual(h.calls.messages.filter(([channel]) => channel === 'state').at(-1)[1].undo, undo);
  assert.deepEqual(h.invoke('act', h.snapshot().revision, { kind: 'undo', id: undo.id }), {});
  assert.deepEqual(h.entries(), before);

  await away(2);
  assert.deepEqual(times(h.entries()), [
    [1, 0, 115],
    [2, 0, 115],
  ]);
  assert.equal(h.snapshot().undo.kind, 'stopAway');
  await away(1);
  assert.equal(h.prompts.length, 3, 'Nothing was running');
});

test('the question about time away skips timers started later and explains concurrent changes', async (t) => {
  const h = await open(t);
  h.act({ kind: 'start', id: 1 });
  h.advance(1);
  h.act({ kind: 'start', id: 2, mode: 'parallel' });
  h.advance(1);
  h.powerMonitor.emit('suspend');
  h.advance(30);
  h.act({ kind: 'start', id: 3, mode: 'parallel' });
  h.advance(10);
  h.answers.push(() => {
    h.act({ kind: 'stop', id: 1 });
    return 1;
  });
  h.powerMonitor.emit('resume');
  await settle();
  assert.deepEqual(times(h.entries()), [
    [1, 0, 42],
    [2, 1, 2],
    [2, 42, null],
    [3, 32, null],
  ]);
  assert.equal(h.prompts.length, 2);
  assert.equal(h.prompts[1].message, '1 timer was left as is');

  h.advance(1);
  h.powerMonitor.emit('suspend');
  h.advance(40);
  h.answers.push(() => {
    h.act({ kind: 'stopAll' });
    return 2;
  }, 1);
  const messages = h.calls.messages.length;
  h.powerMonitor.emit('resume');
  await settle();
  assert.match(h.prompts.at(-1).detail, /stopped or changed/);
  assert.deepEqual(h.calls.messages.slice(messages).at(-1), ['page', 'history']);
  assert.equal(h.entries().filter((e) => e.end === null).length, 0);
});

test('the question comes before a pending request, which survives unless it is affected', async (t) => {
  const h = await open(t);
  h.act({ kind: 'start', id: 1 });
  h.act({ kind: 'connect', name: 'Desk' });
  const code = h.calls.service.connectionCode(1);
  const ask = (input) =>
    h.calls.service.tool('Local MCP', input, new AbortController().signal, code).then(
      () => 'done',
      (error) => error.message,
    );
  // The request arrives while the user is still away.
  const away = async (input) => {
    h.advance(5);
    h.powerMonitor.emit('lock-screen');
    h.advance(40);
    const outcome = ask(input);
    h.answers.push(1);
    h.powerMonitor.emit('unlock-screen');
    await settle();
    return { outcome };
  };
  const create = await away({ op: 'create', name: 'East' });
  assert.equal(h.prompts.length, 1);
  assert.equal(h.snapshot().undo.kind, 'removeAway');
  h.act({ kind: 'answer', request: h.snapshot().pending.id, decision: 'allow' });
  assert.equal(await create.outcome, 'done');
  const stop = await away({ op: 'stop', id: 1 });
  assert.equal(h.snapshot().pending, null);
  assert.match(await stop.outcome, /Request again/);
});

test('the question waits for a restore and does nothing once the app is quitting', async (t) => {
  const h = await open(t);
  h.act({ kind: 'start', id: 1 });
  h.advance(5);
  h.powerMonitor.emit('lock-screen');
  h.advance(40);
  const hold = Promise.withResolvers();
  const restoring = h.calls.service.restoreWith(() => hold.promise);
  h.answers.push(1);
  h.powerMonitor.emit('unlock-screen');
  await settle();
  assert.equal(h.prompts.length, 0);
  hold.resolve();
  await restoring;
  h.time.take(1000)();
  await settle();
  assert.equal(h.prompts.length, 1);
  assert.deepEqual(times(h.entries()), [
    [1, 0, 5],
    [1, 45, null],
  ]);

  h.powerMonitor.emit('lock-screen');
  h.advance(40);
  const before = h.entries();
  h.answers.push(() => {
    h.app.emit('before-quit', { preventDefault() {} });
    return 1;
  });
  h.powerMonitor.emit('unlock-screen');
  await settle();
  assert.equal(h.prompts.length, 2);
  assert.deepEqual(h.entries(), before);
});

test('idle detection is off by default and polls only while a timer runs', async (t) => {
  const h = await open(t);
  h.act({ kind: 'start', id: 1 });
  assert.throws(() => h.time.take(20000), /No timer/);
  h.setDevice({ idleMinutes: 10 });
  h.act({ kind: 'stop', id: 1 });
  assert.throws(() => h.time.take(20000), /No timer/);
  h.act({ kind: 'start', id: 1 });
  const start = (Date.now() - noon) / minute;
  h.calls.idle = 0;
  const poll = (ms) => h.time.take(ms)();
  poll(20000);
  h.advance(10);
  h.calls.idle = 9 * 60;
  poll(20000);
  h.advance(2);
  h.calls.idle = 11 * 60;
  poll(20000);
  h.advance(20);
  h.calls.idle = 31 * 60;
  poll(5000);
  assert.equal(h.prompts.length, 0, 'Wait for the user to return');
  h.advance(1);
  h.calls.idle = 2;
  h.answers.push(1);
  poll(5000);
  await settle();
  assert.equal(h.prompts.length, 1);
  assert.deepEqual(times(h.entries()), [
    [1, 0, 0],
    [1, start, start + 1],
    [1, start + 32, null],
  ]);

  // The same absence never prompts twice after the screen also locks.
  h.advance(15);
  h.calls.idle = 12 * 60;
  poll(20000);
  h.powerMonitor.emit('lock-screen');
  assert.throws(() => h.time.take(5000), /No timer/);
  h.advance(3);
  h.calls.idle = 15 * 60;
  h.powerMonitor.emit('unlock-screen');
  await settle();
  assert.equal(h.prompts.length, 2);
  poll(20000);
  h.calls.idle = 0;
  h.advance(1);
  poll(5000);
  await settle();
  assert.equal(h.prompts.length, 2);
  h.setDevice({ idleMinutes: 0 });
  assert.throws(() => h.time.take(20000), /No timer/);
});

test('ten idle minutes also apply to a locked screen, counted from the last input', async (t) => {
  const h = await open(t);
  h.setDevice({ idleMinutes: 10 });
  h.act({ kind: 'start', id: 1 });
  h.advance(8);
  h.calls.idle = 5 * 60;
  h.powerMonitor.emit('lock-screen');
  h.advance(6);
  h.answers.push(2);
  h.powerMonitor.emit('unlock-screen');
  await settle();
  assert.deepEqual(times(h.entries()), [[1, 0, 3]]);
});

test('the mini timer shortcut registers, reports conflicts and is released', async (t) => {
  const h = await open(t, { taken: ['Control+Alt+J'] });
  const file = join(h.paths.userData, 'device-settings.json');
  const set = (keys) => h.invoke('mini-shortcut', keys);
  assert.deepEqual(set(undefined), { keys: null, active: false });
  assert.match(set('Control+Alt+J').error, /Ctrl \+ Alt \+ J is already in use/);
  assert.match(set('Control+Shift+T').error, /already works/);
  assert.equal(existsSync(file), false);
  assert.deepEqual(set('Control+Alt+K'), { keys: 'Control+Alt+K', active: true });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).miniShortcut, 'Control+Alt+K');
  h.hotkeys.get('Control+Alt+K')();
  const mini = h.windows[1];
  mini.emit('ready-to-show');
  assert.ok(mini.visible);
  h.hotkeys.get('Control+Alt+K')();
  assert.ok(!mini.visible);

  // A failed change keeps the shortcut that works.
  assert.ok(set('Control+Alt+J').error);
  assert.deepEqual([...h.hotkeys.keys()], ['Control+Alt+K']);
  assert.deepEqual(set('Control+Shift+K'), { keys: 'Control+Shift+K', active: true });
  assert.deepEqual([...h.hotkeys.keys()], ['Control+Shift+K']);
  assert.throws(() => h.setDevice({ miniShortcut: 'Control+Alt+K' }), /Invalid device setting/);
  assert.throws(() => set(5), /Invalid shortcut/);
  assert.deepEqual(set(null), { keys: null, active: false });
  assert.equal(h.hotkeys.size, 0);
  set('Control+Alt+K');
  h.app.emit('will-quit');
  // Already closed. The fixture must not close the database again.
  h.calls.exitCode = 0;
  assert.equal(h.hotkeys.size, 0);
});

test('a saved shortcut returns at startup, or Settings can say why it does not', async (t) => {
  for (const [taken, active] of [
    [[], true],
    [['Control+Alt+K'], false],
  ]) {
    const h = await desktop(t, {
      taken,
      profile: (dir) =>
        writeFileSync(join(dir, 'device-settings.json'), JSON.stringify({ miniShortcut: 'Control+Alt+K' })),
    });
    assert.deepEqual(h.invoke('mini-shortcut', undefined), { keys: 'Control+Alt+K', active });
    assert.equal(h.hotkeys.size, active ? 1 : 0);
  }
});

test('an open editor can read the current row by ID', async (t) => {
  const h = await open(t);
  h.act({ kind: 'start', id: 1 });
  assert.equal(h.invoke('entry', 1).projectId, 1);
  assert.equal(h.invoke('entry', 2), undefined);
  assert.throws(() => h.invoke('entry', 'x'), /Invalid time entry/);
});

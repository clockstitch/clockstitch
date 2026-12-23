// Long timer reminders through the real window, notification handler, helper, copied hook and plugin.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import axe from 'axe-core';
import {
  actionTimeout,
  captureFailure,
  clean,
  click,
  getState,
  openDesktop,
  saveWindowCoverage,
  tempHome,
} from './desktop-fixture.mjs';

const home = await tempHome();
const capture = '.cache/reminders';
const hour = 3600000;
let app;
let page;
const waiting = new Set();
async function open() {
  ({ app, main: page } = await openDesktop(home));
  page.setDefaultTimeout(actionTimeout);
  // Replace only the native delivery. The app still decides when to notify.
  await app.evaluate(({ Notification, clipboard }) => {
    globalThis.notices = [];
    Notification.isSupported = () => true;
    Notification.prototype.show = function () {
      globalThis.notices.push({ title: this.title, body: this.body });
      this.emit('show', {});
    };
    clipboard.writeText = (text) => {
      globalThis.copied = text;
    };
  });
}
const notices = () => app.evaluate(() => globalThis.notices);
const act = async (action) => {
  const result = await page.evaluate(async (action) => {
    const api = window.clockstitch;
    return api.dispatch((await api.get()).revision, action);
  }, action);
  assert.equal(result.error, undefined);
};
const runningFor = async (ms) => {
  const { id, projectId } = (await getState(page)).entries.find((e) => e.end === null);
  await act({ kind: 'save', id, projectId, start: Date.now() - ms, end: null, note: 'Private details' });
};
// The switch follows the saved setting, so click it and wait for the limit to appear.
const reminderSwitch = () => page.getByRole('switch', { name: 'Long timer reminders' });
const limit = () => page.getByLabel('Remind me after');
async function check(name) {
  await page.mouse.move(1, 1);
  // Colors fade between themes. Audit the final ones.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
  if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(axe.source);
  const violations = await page.evaluate(async () =>
    (await window.axe.run(document)).violations.map((v) => [v.id, v.nodes[0].target]),
  );
  assert.deepEqual(violations, [], name);
  const overflow = await page
    .locator('main')
    .evaluate((el) =>
      [...el.querySelectorAll('button,p,select,.setting')]
        .filter((n) => n.scrollWidth > n.clientWidth + 2)
        .map((n) => n.outerHTML.slice(0, 120)),
    );
  assert.deepEqual(overflow, [], name);
  await page.screenshot({ path: join(capture, name + '.png'), scale: 'css', animations: 'disabled' });
}
// Claude Code runs plugin hooks in sh on Mac, and in Git Bash or else PowerShell on Windows.
const gitBash = join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'bash.exe');
const shells = process.platform === 'win32' ? ['powershell', 'bash'] : [undefined];
// Start the hook the way Claude Code does: a shell command with the session details on stdin.
function startHook(hook, extra = {}) {
  const env = {
    ...process.env,
    CLOCKSTITCH_DATA_DIR: home,
    CLAUDECODE: '1',
    CLAUDE_PID: String(process.pid),
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    ...extra,
  };
  const child =
    hook.shell === 'powershell'
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hook.command], { env })
      : spawn(hook.shell === 'bash' ? gitBash : '/bin/sh', ['-c', hook.command], { env });
  const started = Date.now();
  const output = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', (data) => (output[name] += data));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ session_id: 'private-session', hook_event_name: 'Stop' }));
  waiting.add(child);
  const done = once(child, 'close').then(([code]) => {
    waiting.delete(child);
    return { code, ...output, ms: Date.now() - started };
  });
  return { child, done };
}

try {
  await mkdir(capture, { recursive: true });
  await open();
  await act({ kind: 'create', name: 'Studio', color: 2, icon: 1, start: true });
  await runningFor(3 * hour);
  await click(page, 'Settings');
  assert.equal(await reminderSwitch().isChecked(), false);
  assert.equal(await limit().count(), 0);
  assert.deepEqual(await notices(), []);
  await reminderSwitch().click();
  await limit().waitFor();
  assert.equal(await limit().inputValue(), '120');
  const [notice, ...others] = await notices();
  assert.deepEqual(others, []);
  assert.equal(notice.title, 'Still working on Studio?');
  assert.match(
    notice.body,
    /^This timer has been running for 3h 00m\. It keeps running until you stop it\.$/,
  );
  await limit().scrollIntoViewIfNeeded();
  await check('settings');
  await page.setViewportSize({ width: 404, height: 610 });
  await limit().scrollIntoViewIfNeeded();
  await check('settings-narrow');
  await page.emulateMedia({ colorScheme: 'dark' });
  await check('settings-narrow-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1056, height: 754 });
  await limit().selectOption({ label: '4 hours' });
  await page.waitForFunction(async () => (await window.clockstitch.get()).reminder === 240);
  await limit().selectOption('120');
  await page.waitForFunction(async () => (await window.clockstitch.get()).reminder === 120);
  assert.equal((await notices()).length, 1);
  await saveWindowCoverage(app);
  await app.close();
  await open();
  assert.deepEqual(await notices(), [], 'a restart must not repeat the reminder');
  let state = await getState(page);
  assert.equal(state.reminder, 120);
  assert.equal(state.entries[0].end, null);
  console.log('Reminder setting, one notification per limit and restart passed');

  await click(page, 'Settings');
  await reminderSwitch().click();
  await limit().waitFor({ state: 'detached' });
  await click(page, 'Integrations');
  await click(page, 'Connect an assistant');
  await page.getByLabel('Assistant', { exact: true }).selectOption('claude');
  await click(page, 'Connect assistant');
  await page.getByText('Wake Claude about long timers').click();
  await page.getByText('Long timer reminders are off.').waitFor();
  await click(page, 'Copy Claude Code hook');
  await page.getByRole('button', { name: 'Copied' }).waitFor();
  const { hooks } = JSON.parse(await app.evaluate(() => globalThis.copied));
  const [hook] = hooks.Stop[0].hooks;
  assert.equal(hook.asyncRewake, true);
  assert.deepEqual(hooks.SessionStart[0].hooks, [hook]);
  const off = await startHook(hook).done;
  assert.deepEqual([off.code, off.stdout, off.stderr], [0, '', '']);
  await click(page, 'Turn them on in Settings');
  await reminderSwitch().click();
  await limit().waitFor();
  await click(page, 'Set up in Integrations');
  await click(page, 'Set up Claude Code');
  await page.getByText('Wake Claude about long timers').click();
  assert.equal(await page.getByText('Long timer reminders are off.').count(), 0);
  await check('claude-code-hook');

  // The copied command holds everything the published plugin needs.
  await click(page, 'Copy plugin command');
  await page.waitForFunction(() =>
    [...document.querySelectorAll('button')].some((b) => b.textContent === 'Copied'),
  );
  const install = await app.evaluate(() => globalThis.copied);
  const [, profile, helper] = install.match(
    /^claude plugin install clockstitch --marketplace clockstitch\/clockstitch --config profile=([0-9a-f]{32}) --config 'helper=(.+)'$/,
  );
  const folder = resolve('plugins/clockstitch');
  const [published] = JSON.parse(await readFile(join(folder, 'hooks/hooks.json'), 'utf8')).hooks.Stop[0]
    .hooks;
  const plugin = (shell) => ({ ...published, shell });
  // Run the published command unchanged. Claude Code also gives hooks the plugin folder in this variable.
  const options = {
    CLAUDE_PLUGIN_ROOT: folder.replaceAll('\\', '/'),
    CLAUDE_PLUGIN_OPTION_PROFILE: profile,
    CLAUDE_PLUGIN_OPTION_HELPER: helper.replaceAll(process.platform === 'win32' ? "''" : "'\\''", "'"),
  };

  // The timer reaches the limit while the hook waits. A script never waits for it.
  await runningFor(2 * hour - 6000);
  const script = await startHook(hook, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).done;
  assert.deepEqual([script.code, script.stderr], [0, '']);
  for (const shell of shells) {
    const skipped = await startHook(plugin(shell), { ...options, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).done;
    assert.deepEqual([skipped.code, skipped.stderr], [0, ''], shell);
  }
  const woken = await startHook(hook).done;
  assert.equal(woken.code, 2, JSON.stringify(woken));
  assert.equal(woken.stdout, '');
  assert.match(woken.stderr, /^Clockstitch reminder: these timers passed the user’s limit of 2 hours\./);
  assert.match(woken.stderr, /"Studio" \(project ID 1\) has been running for 2h 00m/);
  assert.match(woken.stderr, /stop_timer/);
  assert.doesNotMatch(woken.stderr, /Private details|private-session/);
  state = await getState(page);
  assert.equal(state.clients[0].connected, false, 'a waiting hook is not an assistant request');
  assert.equal(state.entries[0].end, null);
  assert.equal((await notices()).length, 1);

  // Someone can have the copied hook and the plugin. One steps aside and the other wakes Claude once.
  for (const [i, shell] of shells.entries()) {
    const minutes = 30 * (i + 1);
    await act({ kind: 'reminder', minutes });
    await runningFor(60000);
    const both = [startHook(hook).done, startHook(plugin(shell), options).done];
    const quiet = await Promise.race(both);
    assert.deepEqual([quiet.code, quiet.stdout, quiet.stderr], [0, '', ''], 'the spare helper leaves');
    await runningFor(minutes * 60000 - 1000);
    const [spoke, ...others] = (await Promise.all(both)).filter((r) => r !== quiet);
    assert.deepEqual([spoke.code, others], [2, []], JSON.stringify(spoke));
    assert.match(spoke.stderr, /^Clockstitch reminder: these timers passed/);
    // The plugin also works by itself.
    await runningFor(minutes * 60000 - 5000);
    const alone = await startHook(plugin(shell), options).done;
    assert.equal(alone.code, 2, JSON.stringify(alone));
    assert.equal(alone.stderr, spoke.stderr);
  }

  // Each connection hears once per limit, in a reply or from its hook.
  const status = async ({ command, ...rest }) => {
    const args = command.replace(/ remind( \| Write-Output; exit \$LASTEXITCODE)?$/, ' status$1');
    const { code, stdout } = await startHook({ ...rest, command: args }).done;
    assert.equal(code, 0);
    return JSON.parse(stdout);
  };
  assert.equal((await status(hook)).reminder, undefined);
  await act({ kind: 'connect', name: 'Codex', assistant: 'codex', access: 'read' });
  await page.evaluate(() => window.clockstitch.copy('hook', 2));
  const [codex] = JSON.parse(await app.evaluate(() => globalThis.copied)).hooks.Stop[0].hooks;
  assert.notEqual(codex.command, hook.command);
  await runningFor(3 * hour);
  await act({ kind: 'reminder', minutes: 60 });
  const reply = await status(codex);
  assert.equal(reply.running.length, 1);
  assert.match(reply.reminder, /limit of 1 hour/);
  assert.equal((await status(codex)).reminder, undefined);
  const again = await startHook(hook).done;
  assert.equal(again.code, 2);
  assert.match(again.stderr, /limit of 1 hour/);
  // Disconnecting removes the profile, so an old hook says so instead of waiting.
  await act({ kind: 'disconnect', id: 1 });
  for (const [each, extra] of [[hook], ...shells.map((shell) => [plugin(shell), options])]) {
    const revoked = await startHook(each, extra).done;
    assert.equal(revoked.code, 1);
    assert.match(revoked.stderr, /revoked profile/);
  }
  await saveWindowCoverage(app);
  console.log('Copied hook, plugin, wake message, script safety, reply reminder and disconnect passed');
} catch (error) {
  await captureFailure('reminders', app, error);
  throw error;
} finally {
  for (const child of waiting) child.kill();
  await clean(home, app);
}

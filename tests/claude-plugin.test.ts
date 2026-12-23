import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assistantSetup } from '../src/assistant-setup';
import { profileId } from '../src/helper-profiles';
import { hookHours } from '../src/reminder-hook';

const root = join(import.meta.dirname, '..');
const plugin = join(root, 'plugins/clockstitch');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const json = (path: string) => JSON.parse(read(path));
const code = 'a'.repeat(64);
const marketplace = json('.claude-plugin/marketplace.json');
const manifest = json('plugins/clockstitch/.claude-plugin/plugin.json');
const { hooks } = json('plugins/clockstitch/hooks/hooks.json');
const command = (mac: boolean, base: string, exe = '/app', local?: string) =>
  assistantSetup(mac, base, exe, '/profile', code, 'claude', local).plugin;

test('the marketplace lists the plugin under the names in the copied command', () => {
  assert.equal(marketplace.name, 'clockstitch');
  assert.deepEqual(
    marketplace.plugins.map((p: { name: string; source: string }) => [p.name, p.source]),
    [[manifest.name, './plugins/clockstitch']],
  );
  const usual = '/Applications/Clockstitch.app/Contents/Resources';
  const install = `claude plugin install ${manifest.name} --marketplace clockstitch/clockstitch --config profile=${profileId(code)}`;
  assert.equal(command(true, usual), install);
  const local = String.raw`C:\Users\Test User\AppData\Local`;
  const app = local + String.raw`\Programs\Clockstitch Time Tracker\App`;
  assert.equal(command(false, app + '\\resources', app + '\\Clockstitch.exe', local), install);
  assert.equal(
    command(true, "/Users/me/O'Brien"),
    install + String.raw` --config 'helper=/Users/me/O'\''Brien'`,
  );
  assert.equal(
    command(false, String.raw`D:\O'Brien\resources`, String.raw`D:\O'Brien\Clockstitch.exe`, local),
    install + String.raw` --config 'helper=D:\O''Brien\resources'`,
  );
});

test('the plugin asks for a masked profile and never ships one', () => {
  const { profile, helper } = manifest.userConfig;
  assert.deepEqual(Object.keys(manifest.userConfig), ['profile', 'helper']);
  assert.deepEqual([profile.sensitive, profile.required, profile.default], [true, true, undefined]);
  assert.deepEqual([helper.sensitive, helper.required, helper.default], [undefined, undefined, '']);
  const files = readdirSync(plugin, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  assert.deepEqual(files.map((f) => f.name).sort(), [
    'README.md',
    'SKILL.md',
    'hooks.json',
    'plugin.json',
    'remind.sh',
  ]);
  for (const file of files) {
    const text = readFileSync(join(file.parentPath, file.name), 'utf8');
    assert.doesNotMatch(text, /[0-9a-f]{32}|\/Users\/|C:\\Users/i, file.name);
  }
  assert.doesNotMatch(read('.claude-plugin/marketplace.json'), /[0-9a-f]{32}/i);
});

test('the plugin waits like the copied hook and shares the skill', () => {
  assert.deepEqual(Object.keys(hooks), ['SessionStart', 'Stop']);
  assert.deepEqual(hooks.SessionStart, hooks.Stop);
  const [{ hooks: handlers, ...matcher }, ...others] = hooks.Stop;
  assert.deepEqual([matcher, others, handlers.length], [{}, [], 1]);
  const copied = JSON.parse(assistantSetup(true, '/app', '/exe', '/profile', code, 'claude').hook);
  // Mac has no PowerShell, so a handler that names a shell would report an error in every session.
  assert.deepEqual(handlers[0], { ...copied.hooks.Stop[0].hooks[0], command: handlers[0].command });
  assert.equal(handlers[0].timeout, hookHours * 3600);
  assert.equal(
    read('plugins/clockstitch/skills/clockstitch/SKILL.md'),
    read('skills/clockstitch/SKILL.md'),
    'copy skills/clockstitch/SKILL.md into the plugin',
  );
});

test('the hook command hands the profile to the installed helper in every sh', (t) => {
  if (process.platform === 'win32') return t.skip('The desktop reminder test covers Windows.');
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch plugin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const helper = join(dir, "O'Brien $HOME");
  for (const path of [bin, helper]) mkdirSync(path);
  const script = (path: string, text: string) => {
    writeFileSync(path, '#!/bin/sh\n' + text + '\n');
    chmodSync(path, 0o755);
  };
  script(join(helper, 'connector.cjs'), '');
  script(join(helper, 'clockstitch'), `printf '%s|' "$@" >&2; exit 2`);
  const run = (system: string, env: Record<string, string>, shell = '/bin/sh') => {
    script(join(bin, 'uname'), 'echo ' + system);
    const { status, stdout, stderr } = spawnSync(
      shell,
      ['-c', hooks.Stop[0].hooks[0].command.replaceAll('${CLAUDE_PLUGIN_ROOT}', plugin)],
      { encoding: 'utf8', env: { PATH: bin + ':/usr/bin:/bin', HOME: dir, ...env } },
    );
    return [status, stdout, stderr];
  };
  const options = { CLAUDE_PLUGIN_OPTION_PROFILE: 'p 1', CLAUDE_PLUGIN_OPTION_HELPER: helper };
  for (const shell of ['/bin/sh', '/bin/bash'])
    assert.deepEqual(run('Darwin', options, shell), [2, '', '--profile|p 1|remind|']);
  // A cloud session runs the same plugin on Linux, where there is no app to ask.
  assert.deepEqual(run('Linux', options), [0, '', '']);
  // Windows never uses the Mac launcher.
  const [status, , message] = run('MINGW64_NT-10.0', options);
  assert.equal(status, 1);
  assert.match(String(message), /Clockstitch was not found\. Copy a fresh plugin command/);
});

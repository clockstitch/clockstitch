import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileId, pruneProfiles, readProfile, saveProfile } from '../src/helper-profiles';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assistantSetup, skillRequest } from '../src/assistant-setup';

const code = 'a'.repeat(64);
const windows = String.raw`C:\Users\O'Brien\My Apps\Clockstitch`;
const base = windows + '\\resources';
const exe = windows + '\\Clockstitch.exe';
test('Windows Grok setup calls the local helper with a private, read-only check', () => {
  const { prompt, helper, mcp } = assistantSetup(false, base, exe, windows, code, 'grok');
  const expected =
    String.raw`& { $env:ELECTRON_RUN_AS_NODE='1'; & 'C:\Users\O''Brien\My Apps\Clockstitch\Clockstitch.exe' 'C:\Users\O''Brien\My Apps\Clockstitch\resources\connector.cjs' @args | Write-Output; if ($LASTEXITCODE) { throw 'Clockstitch helper failed.' } } --profile ` +
    profileId(code);
  assert.equal(prompt.split('\n')[1], expected + ' check');
  assert.equal(helper, expected + ' status');
  assert.doesNotMatch(JSON.stringify({ prompt, helper, mcp }), /clockstitch\.cmd/i);
  assert.match(prompt, /Windows PC \(PowerShell\)/);
  assert.match(prompt, /Do not use the cloud computer/);
  assert.ok(!JSON.stringify({ prompt, helper, mcp }).includes(code));
  assert.deepEqual(JSON.parse(mcp).mcpServers.clockstitch, {
    command: exe,
    args: [base + '\\connector.cjs', 'mcp'],
    env: { ELECTRON_RUN_AS_NODE: '1', CLOCKSTITCH_DATA_DIR: windows, CLOCKSTITCH_PROFILE: profileId(code) },
  });
});
test('default Windows setup uses the local app directory without disclosing the Windows user name', () => {
  const local = String.raw`C:\Users\Test User\AppData\Local`;
  const root = local + String.raw`\Programs\Clockstitch Time Tracker\App`;
  const { prompt } = assistantSetup(
    false,
    root + '\\resources',
    root + '\\Clockstitch.exe',
    local,
    code,
    'grok',
    local,
  );
  assert.doesNotMatch(prompt, /Test User/);
  assert.equal(
    prompt.split('\n')[1],
    String.raw`& { $env:ELECTRON_RUN_AS_NODE='1'; & "$env:LOCALAPPDATA\Programs\Clockstitch Time Tracker\App\Clockstitch.exe" "$env:LOCALAPPDATA\Programs\Clockstitch Time Tracker\App\resources\connector.cjs" @args | Write-Output; if ($LASTEXITCODE) { throw 'Clockstitch helper failed.' } } --profile ` +
      profileId(code) +
      ' check',
  );
});
test('macOS setup quotes paths and only uses the requested connection', () => {
  const setup = assistantSetup(true, "/Applications/O'Brien", '/binary', '/profile', code, 'grok');
  assert.equal(
    setup.prompt.split('\n')[1],
    String.raw`'/Applications/O'\''Brien/clockstitch' --profile ` + profileId(code) + ' check',
  );
  const generic = assistantSetup(true, '/Applications', '/binary', '/profile', code);
  assert.doesNotMatch(JSON.stringify(generic), /Grok|--connection|CLOCKSTITCH_CONNECTION/);
  assert.equal(
    generic.prompt.split('\n')[1],
    "'/Applications/clockstitch' --profile " + profileId(code) + ' status',
  );
});
test('Windows setup escapes every character that PowerShell treats as a single quote', () => {
  const { prompt } = assistantSetup(false, base, exe, String.raw`C:\Users\D’Arcy ‘n‚ Co‛`, code, 'codex');
  assert.ok(prompt.includes(String.raw`C:\Users\D’’Arcy ‘‘n‚‚ Co‛‛`));
  const mac = assistantSetup(true, '/Applications/D’Arcy', '/binary', '/profile', code);
  assert.ok(mac.prompt.includes("'/Applications/D’Arcy/clockstitch'"));
});
test('CLI profiles use the installed connector, personal configuration and their own environment', () => {
  for (const name of ['codex', 'gemini', 'claude'] as const) {
    const { prompt } = assistantSetup(false, base, exe, windows, code, name);
    assert.ok(prompt.startsWith(name + ' mcp add '));
    assert.equal(prompt.split(name === 'gemini' ? ' -e ' : ' --env ').length, 4);
    assert.ok(prompt.includes('CLOCKSTITCH_PROFILE=' + profileId(code)) && !prompt.includes(code));
    assert.match(prompt, /clockstitch-[0-9a-f]{8}/);
    assert.ok(prompt.includes("O''Brien"));
    assert.match(prompt, /Clockstitch\.exe' .*connector\.cjs' 'mcp'$/);
    if (name !== 'codex') assert.match(prompt, /--scope user/);
    if (name !== 'gemini') assert.match(prompt, / -- '/);
  }
  assert.doesNotMatch(assistantSetup(true, '/app', '/bin', '/dir', code, 'codex').prompt, /undefined/);
});
test('private profiles bind to one local code, fail closed on swaps and are pruned on revocation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = 'b'.repeat(64);
  saveProfile(dir, code);
  saveProfile(dir, code);
  saveProfile(dir, other);
  const first = profileId(code);
  assert.equal(readProfile(dir, first), code);
  assert.throws(() => readProfile(dir, '../local-access.json'), /revoked/);
  writeFileSync(join(dir, 'helper-' + first + '.key'), other);
  assert.throws(() => readProfile(dir, first), /revoked/);
  writeFileSync(join(dir, 'other.key'), 'unchanged');
  pruneProfiles(dir, [other]);
  assert.throws(() => readProfile(dir, first), /revoked/);
  assert.equal(readProfile(dir, profileId(other)), other);
  pruneProfiles(dir, []);
  assert.deepEqual(readdirSync(dir), ['other.key']);
});
test('the reusable private skill is independent of the machine, assistant and credentials', () => {
  const skill = readFileSync(new URL('../skills/clockstitch/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /^---\nname: clockstitch\ndescription: /);
  assert.match(skill, /add ID YYYY-MM-DD MINUTES REQUEST_ID/);
  assert.match(skill, /Reuse that ID/);
  assert.doesNotMatch(
    skillRequest(skill),
    /[0-9a-f]{64}|--connection|CLOCKSTITCH_CONNECTION|[A-Z]:\\|\/Users\/|Grok Bot|Codex|Claude/i,
  );
  assert.ok(skillRequest(skill).endsWith(skill.trim()));
});

test('a failed profile rename leaves no temporary credential behind', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-profile-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const destination = 'helper-' + profileId(code) + '.key';
  mkdirSync(join(dir, destination));
  assert.throws(() => saveProfile(dir, code));
  assert.deepEqual(readdirSync(dir), [destination]);
});

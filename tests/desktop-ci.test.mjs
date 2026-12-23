import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { requireAttestationJob } from '../scripts/release-policy.mjs';
import { scope } from '../scripts/ci-scope.mjs';

const plan = (input) =>
  spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/installer-plan.mjs', import.meta.url))], {
    input,
    encoding: 'utf8',
  });

test('only an existing or newer stable tag skips the main installer build', () => {
  for (const [tag, expected] of [
    [pkg.version, false],
    ['99999999.0.0', false],
    ['0.0.0', true],
    [pkg.version + '-rc.1', true],
  ]) {
    const result = plan(JSON.stringify([[{ name: 'v' + tag }]]));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'release=' + expected);
  }
});

test('a matching or newer stable tag on a later page prevents a duplicate build', () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ name: 'v0.0.1-rc.' + i }));
  for (const name of ['v' + pkg.version, 'v99999999.0.0']) {
    const result = plan(JSON.stringify([first, [{ name }]]));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'release=false');
  }
});

test('an empty tag list builds installers and missing or malformed pages fail the check', () => {
  assert.equal(plan('[[]]').stdout.trim(), 'release=true');
  for (const input of ['', '""', '[]', '{"message":"API error"}', '[{},[]]', '[[],[{}]]']) {
    const result = plan(input);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
});

test('a successful lightweight run cannot qualify as a release build', () => {
  const quality = { name: 'quality', conclusion: 'success' };
  const attest = { name: 'attest', conclusion: 'success' };
  requireAttestationJob([quality, attest]);
  assert.throws(() => requireAttestationJob([quality]), /attest/);
  for (const conclusion of ['skipped', 'cancelled', 'failure', null]) {
    assert.throws(() => requireAttestationJob([quality, { ...attest, conclusion }]), /attest/);
  }
});

test('pull requests run the installer tier only when labeled or when packaging changes', () => {
  const pr = (changed, extra = {}) => scope({ event: 'pull_request', changed, ...extra });
  assert.deepEqual(pr(['src/timer.ts']), { desktop: true, installers: false });
  assert.deepEqual(pr(['src/timer.ts'], { fullCi: true }), { desktop: true, installers: true });
  assert.deepEqual(pr(['src/timer.ts'], { draft: true }), { desktop: false, installers: false });
  assert.deepEqual(pr(['README.md', 'docs/a.md', 'site/index.html']), { desktop: false, installers: false });
  assert.deepEqual(pr(['skills/clockstitch/SKILL.md']), { desktop: true, installers: false });
  for (const file of [
    'package.json',
    'package-lock.json',
    'scripts/installers/mac.mjs',
    'src/install-update.ts',
    'src/updates.ts',
    'src/main/updater.ts',
    'tests/windows-lifecycle.mjs',
    '.github/workflows/desktop.yml',
  ]) {
    assert.deepEqual(pr([file], { draft: true }), { desktop: true, installers: true }, file);
  }
  assert.deepEqual(pr(null), { desktop: true, installers: true });
});

test('main pushes build installers only for a release and manual runs check everything', () => {
  assert.deepEqual(scope({ event: 'push', changed: ['src/a.ts'], release: 'false' }), {
    desktop: true,
    installers: false,
  });
  assert.deepEqual(scope({ event: 'push', changed: ['README.md'], release: 'true' }), {
    desktop: false,
    installers: true,
  });
  assert.deepEqual(scope({ event: 'push', changed: null, release: 'false' }), {
    desktop: true,
    installers: false,
  });
  for (const event of ['workflow_dispatch', 'workflow_call']) {
    assert.deepEqual(scope({ event, changed: [] }), { desktop: true, installers: true });
  }
});

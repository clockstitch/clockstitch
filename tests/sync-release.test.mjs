import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogPath, historyPath } from '../scripts/highlights.mjs';
import { syncChangelog } from '../scripts/sync-release.mjs';

const script = (name) => fileURLToPath(new URL('../scripts/' + name, import.meta.url));

test('shipped notes leave Unreleased, new notes stay and main keeps its corrections', () => {
  const shipped = '# Changelog\n\n## Unreleased\n\n### Added\n\n- One. (#1)\n\n## 0.5.0\n\nOld.\n';
  const main =
    '# Changelog\n\n## Unreleased\n\n### Added\n\n- Two. (#2)\n- One. (#1)\n\n### Fixed\n\n- Three.\n\n## 0.5.0\n\nCorrected.\n';
  const published = '# Changelog\n\n## 0.6.0\n\n### Added\n\n- One. (#1)\n\n## 0.5.0\n\nOld.\n';
  const synced =
    '# Changelog\n\n## Unreleased\n\n### Added\n\n- Two. (#2)\n\n### Fixed\n\n- Three.\n\n' +
    '## 0.6.0\n\n### Added\n\n- One. (#1)\n\n## 0.5.0\n\nCorrected.\n';
  assert.equal(syncChangelog(main, published, shipped), synced);
  assert.equal(syncChangelog(synced, published, shipped), synced);
  assert.match(syncChangelog(shipped, published, shipped), /## Unreleased\n\n## 0\.6\.0/);
});

test('syncing a published release leaves the next release unchanged and pushes only a branch', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clockstitch-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'main');
  mkdirSync(join(cwd, 'src/ui'), { recursive: true });
  const options = { cwd, encoding: 'utf8', stdio: 'pipe' };
  const git = (...args) => execFileSync('git', args, options).trim();
  const write = (name, data) => writeFileSync(join(cwd, name), data);
  const read = (name) => readFileSync(join(cwd, name), 'utf8');
  const node = (name, args, env = {}) =>
    execFileSync(process.execPath, [script(name), ...args], {
      ...options,
      env: { ...process.env, GITHUB_STEP_SUMMARY: join(root, 'summary'), ...env },
    });
  const release = (bump) => {
    node('stage-release.mjs', ['--plan'], { RELEASE_BUMP: bump, GITHUB_OUTPUT: join(root, 'plan') });
    const result = {
      tree: git('write-tree'),
      changelog: read('CHANGELOG.md'),
      history: read(historyPath),
    };
    git('restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
    return result;
  };
  const entry = (id) => ({ id, title: id + ' feature', description: 'Learn about ' + id });
  execFileSync('git', ['init', '-q', '--bare', join(root, 'origin.git')]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  for (const [key, value] of [
    ['user.email', 'test@example.com'],
    ['user.name', 'Release Test'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
  ])
    git('config', key, value);
  write('.gitattributes', '* text=auto eol=lf\n');
  write('package.json', JSON.stringify({ version: '0.5.0' }));
  write('package-lock.json', JSON.stringify({ version: '0.5.0', packages: { '': { version: '0.5.0' } } }));
  write('CHANGELOG.md', '# Changelog\n\n## 0.5.0\n\nFirst release.\n');
  write(historyPath, JSON.stringify({ '0.5.0': ['first'] }));
  write(catalogPath, JSON.stringify([entry('first')]));
  git('add', '.');
  git('commit', '-qm', 'First release');
  git('tag', 'v0.5.0');
  write(
    'CHANGELOG.md',
    '# Changelog\n\n## Unreleased\n\n### Added\n\n- Timer. (#2)\n\n## 0.5.0\n\nFirst release.\n',
  );
  write(catalogPath, JSON.stringify([entry('timer'), entry('first')]));
  git('commit', '-qam', 'Add timer (#2)');
  const source = git('rev-parse', 'HEAD');
  git('tag', 'v0.6.0', git('commit-tree', release('minor').tree, '-p', source, '-m', 'Release'));

  // Main moved on before the notes were synced.
  write('CHANGELOG.md', read('CHANGELOG.md').replace('- Timer. (#2)', '- Totals. (#3)\n- Timer. (#2)'));
  write(catalogPath, JSON.stringify([entry('totals'), entry('timer'), entry('first')]));
  git('commit', '-qam', 'Add totals (#3)');
  const before = release('patch');
  write('CHANGELOG.md', 'edited');
  assert.throws(() => node('sync-release.mjs', []), /clean checkout/);
  git('restore', '--', 'CHANGELOG.md');

  const main = git('rev-parse', 'HEAD');
  assert.match(node('sync-release.mjs', ['--push']), /compare\/main\.\.\.release-notes\/v0\.6\.0/);
  assert.match(readFileSync(join(root, 'summary'), 'utf8'), /Open the pull request/);
  assert.equal(git('rev-parse', 'origin/release-notes/v0.6.0^'), main);
  assert.equal(git('ls-remote', '--heads', 'origin').split('\n').length, 1);
  assert.equal(git('diff', '--name-only', main, 'HEAD'), 'CHANGELOG.md\n' + historyPath);
  assert.match(read('CHANGELOG.md'), /## Unreleased\n\n### Added\n\n- Totals\. \(#3\)\n\n## 0\.6\.0\n/);
  assert.deepEqual(JSON.parse(read(historyPath)), { '0.6.0': ['timer'], '0.5.0': ['first'] });

  const after = release('patch');
  assert.equal(after.history, before.history);
  const notes = (changelog) => changelog.replace(/\.\.\.[0-9a-f]{40}\)/, '...HEAD)');
  assert.equal(notes(after.changelog), notes(before.changelog));
  assert.match(node('sync-release.mjs', []), /Main already has/);
});

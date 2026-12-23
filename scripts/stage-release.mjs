import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestVersion, nextVersion } from './release-policy.mjs';
import { pendingChanges, releaseChanges, unreleased } from './release-notes.mjs';
import { catalogPath, historyPath, planHighlights, publishedHistory } from './highlights.mjs';

export const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trimEnd();
export const file = (ref, name) => git('show', ref + ':' + name);

// Published tags stay fixed when source commits are rewritten. For a release
// built as a child of main, recover its original source by exact tree identity.
export function releaseBase(tag) {
  const base = git('merge-base', tag, 'HEAD');
  const [release, parent] = git('show', '-s', '--format=%H %P', tag + '^{commit}').split(' ');
  if (!parent || base === release || base === parent) return base;

  const tree = git('rev-parse', parent + '^{tree}');
  const match = git('log', '--first-parent', '--reverse', '--format=%H %T', base + '..HEAD')
    .split('\n')
    .find((line) => line.endsWith(' ' + tree));
  return match ? match.split(' ')[0] : base;
}

export function stageRelease(bump, expectedTree) {
  const tags = git('tag', '--list', 'v*').split('\n');
  const version = nextVersion(tags, bump);
  const previous = latestVersion(tags);
  const tag = 'refs/tags/v' + previous;
  if (git('status', '--porcelain', '--untracked-files=no'))
    throw Error('Stage releases in a clean checkout.');
  const base = releaseBase(tag);
  const pkg = JSON.parse(file('HEAD', 'package.json'));
  const lock = JSON.parse(file('HEAD', 'package-lock.json'));
  if (pkg.version !== lock.version || pkg.version !== lock.packages[''].version)
    throw Error('Package and lockfile versions do not match.');

  const previousNotes = file(tag, 'CHANGELOG.md');
  releaseChanges(previousNotes, previous);
  const { history: highlightHistory, pending } = planHighlights(
    JSON.parse(file('HEAD', catalogPath)),
    publishedHistory(tag, JSON.parse(file('HEAD', historyPath))),
    version,
  );
  // Syncing the previous release's highlight history to main is not an app change.
  const app = ['src', 'assets', ':(exclude)' + historyPath];
  const subjects = git('log', '--first-parent', '--format=%s', base + '..HEAD', '--', ...app)
    .split('\n')
    .filter(Boolean);
  const changes = pendingChanges(
    unreleased(file('HEAD', 'CHANGELOG.md')),
    unreleased(file(base, 'CHANGELOG.md')),
    subjects,
    'https://github.com/clockstitch/clockstitch/compare/' + base + '...' + git('rev-parse', 'HEAD'),
  );
  const history = previousNotes
    .replace(/^# Changelog\s*/, '')
    .replace(/^## Unreleased\s*[\s\S]*?(?=^## )/m, '')
    .trim();
  const changelog = '# Changelog\n\n## ' + version + '\n\n' + changes + '\n\n' + history + '\n';
  releaseChanges(changelog, version);
  pkg.version = lock.version = lock.packages[''].version = version;
  for (const [name, data] of [
    ['package.json', pkg],
    ['package-lock.json', lock],
  ]) {
    writeFileSync(name, JSON.stringify(data, null, 2) + '\n');
  }
  writeFileSync('CHANGELOG.md', changelog);
  writeFileSync(historyPath, JSON.stringify(highlightHistory, null, 2) + '\n');
  git('add', '--', 'package.json', 'package-lock.json', 'CHANGELOG.md', historyPath);
  const tree = git('write-tree');
  if (expectedTree !== undefined && tree !== expectedTree)
    throw Error('Release inputs changed. Start a new release from main.');
  return { version, tree, changes, previous, pending };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { RELEASE_BUMP, RELEASE_TREE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const plan = process.argv[2] === '--plan';
  if (!plan && !RELEASE_TREE) throw Error('Missing planned release tree.');
  if (plan && (!GITHUB_OUTPUT || !GITHUB_STEP_SUMMARY)) throw Error('Missing workflow outputs.');
  const { version, tree, changes, pending } = stageRelease(RELEASE_BUMP, plan ? undefined : RELEASE_TREE);
  console.log('Clockstitch ' + version + ' · ' + tree);
  if (plan) {
    appendFileSync(GITHUB_OUTPUT, 'version=' + version + '\ntree=' + tree + '\n');
    appendFileSync(
      GITHUB_STEP_SUMMARY,
      '## Clockstitch ' +
        version +
        '\n\n' +
        changes +
        '\n\n### What’s new in the app\n\n' +
        (pending.length
          ? pending
              .map(
                ({ title, description, action, featured }) =>
                  '- ' +
                  (featured ? '**Featured** ' : '') +
                  title +
                  ' — ' +
                  description +
                  (action ? ' (setup: ' + action + ')' : ''),
              )
              .join('\n')
          : 'No new highlights. The unread indicator stays unchanged.') +
        '\n\nSource commit `' +
        git('rev-parse', 'HEAD') +
        '`\n',
    );
  }
}

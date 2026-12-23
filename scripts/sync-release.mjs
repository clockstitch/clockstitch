// Copies the latest release's notes and highlight history back to main. Publishing
// writes them only to the tagged tree, so main still lists shipped changes as unreleased.
//   node scripts/sync-release.mjs          updates the two files for a pull request
//   node scripts/sync-release.mjs --push   pushes them to a branch (Publish Clockstitch workflow)
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogPath, historyPath, planHighlights, publishedHistory } from './highlights.mjs';
import { releaseChanges, unpublishedNotes, unreleased } from './release-notes.mjs';
import { latestVersion } from './release-policy.mjs';
import { file, git, releaseBase } from './stage-release.mjs';

const repo = 'https://github.com/clockstitch/clockstitch';
const paths = ['CHANGELOG.md', historyPath];
const sections = (changelog) =>
  changelog
    .split(/^(?=## )/m)
    .slice(1)
    .map((text) => ({ heading: text.split('\n', 1)[0].trim(), text: text.trim() }))
    .filter(({ heading }) => heading !== '## Unreleased');

// Main keeps its own copy of older sections, which can include later corrections.
export function syncChangelog(main, published, shipped) {
  const own = new Map(sections(main).map(({ heading, text }) => [heading, text]));
  const pending = unpublishedNotes(unreleased(main), unreleased(shipped));
  const releases = sections(published).map(({ heading, text }) => own.get(heading) ?? text);
  return ['# Changelog', '## Unreleased', ...pending, ...releases].join('\n\n') + '\n';
}

export function syncRelease() {
  if (git('status', '--porcelain', '--untracked-files=no'))
    throw Error('Sync release notes in a clean checkout of main.');
  const version = latestVersion(git('tag', '--list', 'v*').split('\n'));
  if (!version) throw Error('No stable release tag found. Fetch all tags.');
  const tag = 'refs/tags/v' + version;
  const published = file(tag, 'CHANGELOG.md');
  releaseChanges(published, version);
  const changelog = syncChangelog(
    file('HEAD', 'CHANGELOG.md'),
    published,
    file(releaseBase(tag), 'CHANGELOG.md'),
  );
  const history = publishedHistory(tag, JSON.parse(file('HEAD', historyPath)));
  planHighlights(JSON.parse(file('HEAD', catalogPath)), history);
  writeFileSync('CHANGELOG.md', changelog);
  writeFileSync(historyPath, JSON.stringify(history, null, 2) + '\n');
  return { version, changed: git('status', '--porcelain', '--', ...paths) !== '' };
}

// Actions cannot open pull requests in this repository, and checks would not run on
// one it opened. Leave a reviewable branch and a link for the maintainer instead.
function pushBranch(version) {
  const branch = 'release-notes/v' + version;
  const title = 'Sync Clockstitch ' + version + ' release notes';
  git('add', '--', ...paths);
  git(
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit',
    '-m',
    title,
  );
  // A plain push refuses to replace an existing branch with different work.
  git(
    '-c',
    'credential.helper=',
    '-c',
    'credential.helper=!gh auth git-credential',
    'push',
    'origin',
    'HEAD:refs/heads/' + branch,
  );
  return repo + '/compare/main...' + branch + '?quick_pull=1&title=' + encodeURIComponent(title);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [flag, ...other] = process.argv.slice(2);
  if (other.length || (flag !== undefined && flag !== '--push'))
    throw Error('Usage: node scripts/sync-release.mjs [--push]');
  const { version, changed } = syncRelease();
  let message = 'Main already has the Clockstitch ' + version + ' release notes.';
  if (changed && flag === '--push')
    message =
      '[Open the pull request](' +
      pushBranch(version) +
      ') to add the ' +
      version +
      ' release notes to main.';
  else if (changed)
    message = 'Updated ' + paths.join(' and ') + ' for ' + version + '. Commit them and open a pull request.';
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n');
}

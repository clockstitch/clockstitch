// Chooses which tiers of the desktop workflow run, printed as GitHub step outputs.
//   desktop:    Mac and Windows visual and desktop checks
//   installers: installer build and the four native install runners
// Manual runs and the publisher always run everything. A main push builds installers
// only for a new release version. A pull request builds them when it is labeled
// full-ci or changes packaging, updater or install code.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Files that cannot change the desktop app or its tests.
const DOCS_ONLY =
  /^(?:docs\/|site\/|screenshots\/|[^/]+\.md$|\.github\/(?:ISSUE_TEMPLATE\/|pull_request_template\.md$|CODEOWNERS$|dependabot\.yml$|workflows\/(?:pages|osv|public-downloads)\.yml$)|tests\/site(?:-accessibility)?\.mjs$)/;

// Files that affect packaging, updating or installing.
const PACKAGING =
  /^(?:package(?:-lock)?\.json$|scripts\/(?:installers\/|plist\/|package\.mjs$|runtime\.mjs$|build\.mjs$|bundle\.mjs$|stage-release\.mjs$|release-policy\.mjs$|publish-update\.mjs$|verify-release\.mjs$)|src\/(?:install-update|updates|update-key|main\/updater)\.|tests\/(?:windows-|mac-|mount-dmg\.sh$|performance\.mjs$)|\.github\/workflows\/(?:desktop|publish)\.yml$)/;

export function scope({ event, changed, draft = false, fullCi = false, release = '' }) {
  if (event !== 'pull_request' && event !== 'push') return { desktop: true, installers: true };
  // An unknown diff runs every check.
  const files = changed ?? null;
  const desktop = files === null || files.some((file) => !DOCS_ONLY.test(file));
  if (event === 'push') return { desktop, installers: release !== 'false' };
  const installers = fullCi || files === null || files.some((file) => PACKAGING.test(file));
  return { desktop: installers || (desktop && !draft), installers };
}

function changedFiles(base) {
  if (!/^[0-9a-f]{40}$/.test(base ?? '') || /^0+$/.test(base)) return null;
  const result = spawnSync('git', ['diff', '--name-only', base, 'HEAD', '--'], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  return result.stdout.split('\n').filter(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const event = env.EVENT ?? '';
  const changed = event === 'pull_request' || event === 'push' ? changedFiles(env.BASE) : null;
  const result = scope({
    event,
    changed,
    draft: env.DRAFT === 'true',
    fullCi: env.FULL_CI === 'true',
    release: env.RELEASE ?? '',
  });
  console.error(
    changed === null
      ? 'Running every desktop check.'
      : `${changed.length} changed file(s): desktop=${result.desktop} installers=${result.installers}.`,
  );
  console.log('desktop=' + result.desktop);
  console.log('installers=' + result.installers);
}

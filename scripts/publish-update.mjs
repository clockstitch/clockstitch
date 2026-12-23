// The hosted release workflow builds its own candidate. Local publishing uses a tested push.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey } from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkBuild,
  checkReleaseRun,
  isNewVersion,
  latestStableTag,
  releaseTagRefs,
  requireAttestationJob,
  requireSecurityChecks,
} from './release-policy.mjs';
import { requireUpgradeTests, sharedUpdateKeys, signedManifest } from './upgrade-policy.mjs';
import { stageRelease } from './stage-release.mjs';
import { releaseChanges } from './release-notes.mjs';

// Never pass signing material to git or gh, or write the environment key to disk.
const signingKey = process.env.CLOCKSTITCH_UPDATE_PRIVATE_KEY;
delete process.env.CLOCKSTITCH_UPDATE_PRIVATE_KEY;
const passphrase = process.env.CLOCKSTITCH_PUBLISH_PASSPHRASE;
delete process.env.CLOCKSTITCH_PUBLISH_PASSPHRASE;
const repo = 'clockstitch/clockstitch';
const [id, flag, ...other] = process.argv.slice(2);
if (!/^\d+$/.test(id) || other.length || !['--verify', '--prepare', '--publish'].includes(flag)) {
  throw Error('Usage: npm run release:publish -- RUN_ID --verify | --prepare | --publish');
}
const run = (tool, ...args) =>
  execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const gh = (...args) => run('gh', ...args);
const api = (path) => JSON.parse(gh('api', 'repos/' + repo + '/' + path));
const head = run('git', 'rev-parse', 'HEAD');
const fromCommit = (file) => JSON.parse(run('git', 'show', 'HEAD:' + file));

const { publicKeys } = fromCommit('src/update-key.json');
const { minimumVersion } = fromCommit('scripts/update-policy.json');
const summary = (text) => {
  console.error(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
};
const hosted = process.env.GITHUB_ACTIONS === 'true';
if (hosted && (!process.env.RELEASE_TREE || id !== process.env.GITHUB_RUN_ID))
  throw Error('Expected this run and its tested release tree.');
const build = api('actions/runs/' + id);
let candidate;
if (hosted) {
  checkReleaseRun(build, head, process.env.GITHUB_RUN_ID);
  candidate = stageRelease(process.env.RELEASE_BUMP, process.env.RELEASE_TREE);
} else {
  checkBuild(build, head);
}
const version = candidate?.version ?? fromCommit('package.json').version;
const changes = candidate?.changes ?? releaseChanges(run('git', 'show', head + ':CHANGELOG.md'), version);
summary('Checking Clockstitch ' + version + ' against [desktop CI](' + build.html_url + ').');
function checkTarget() {
  if (api('commits/main').sha !== head) {
    if (hosted && flag === '--verify' && process.env.RELEASE_OPERATION === 'Verify only') {
      summary('Main has advanced. This preview covers the selected commit only. Start a new run to publish.');
    } else throw Error('Main has changed. Start a new release from main.');
  }
  const pages = JSON.parse(gh('api', '--paginate', '--slurp', 'repos/' + repo + '/tags?per_page=100'));
  const refs = releaseTagRefs(pages);
  if (candidate && candidate.previous !== latestStableTag(refs))
    throw Error('The latest release changed. Start a new release from main.');
  if ((candidate || flag !== '--verify') && !isNewVersion(version, refs))
    throw Error('Version already tagged or superseded. Start a new release from main.');
  // The privileged publisher only reads public key data, never historical code.
  const commits = new Map(pages.flat().map((tag) => [tag.name, tag.commit?.sha]));
  const readKeys = (tag) => {
    const commit = run('git', 'rev-parse', 'refs/tags/' + tag + '^{commit}');
    if (commits.get(tag) !== commit) throw Error('Release tag changed. Fetch tags and start a new run.');
    return JSON.parse(run('git', 'show', commit + ':src/update-key.json')).publicKeys;
  };
  return sharedUpdateKeys(publicKeys, [...commits.keys()], readKeys, minimumVersion);
}
checkTarget();
const { jobs } = api('actions/runs/' + id + '/jobs?per_page=100');
requireUpgradeTests(jobs, hosted);
requireSecurityChecks(jobs, hosted);
requireAttestationJob(jobs, hosted);
mkdirSync('release', { recursive: true });
const dir = mkdtempSync(join('release', 'CI-' + head.slice(0, 7) + '-'));
console.log('Saving verified release files under', dir);
const files = [];
async function artifact(name, file) {
  const path = join(dir, file);
  gh('run', 'download', id, '--repo', repo, '--name', name, '--dir', dir);
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  const digest = hash.digest('hex');
  if (readFileSync(path + '.sha256', 'utf8').trim() !== digest + '  ' + file)
    throw Error('Checksum mismatch for ' + file);
  gh(
    'attestation',
    'verify',
    path,
    '--repo',
    repo,
    '--signer-workflow',
    repo + '/.github/workflows/desktop.yml',
    '--source-digest',
    head,
    '--source-ref',
    'refs/heads/main',
    '--deny-self-hosted-runners',
  );
  files.push(path, path + '.sha256');
  return digest;
}
const windows = await artifact('setup', 'Clockstitch-Setup.exe');
const mac = await artifact('disk-image', 'Clockstitch.dmg');
const docs = 'https://github.com/' + repo + '/blob/' + head + '/';
const notes = [
  changes,
  '### Installation',
  'Download **Clockstitch-Setup.exe** for Windows x64 or ARM64. On Intel and Apple silicon Macs, open **Clockstitch.dmg** and drag Clockstitch into Applications.',
  'SQLite, local backups and the connector are included. Quit the app before upgrading.',
  '**Test build.** Windows uses a self-signed certificate. The Mac build is ad hoc signed without Apple notarization. Your operating system may warn or block installation.',
  '[Instructions](' +
    docs +
    'README.md) · [Screenshots](' +
    docs +
    'screenshots/README.md) · [Installer and performance tests](' +
    build.html_url +
    ')',
].join('\n\n');
if (flag === '--verify') {
  summary('## Release preview · Clockstitch ' + version + '\n\n' + notes);
  const eligible = checkTarget();
  summary(
    'Update signing: ' +
      eligible.length +
      ' of ' +
      publicKeys.length +
      ' public keys can sign for every release from ' +
      minimumVersion +
      '. Older releases are not guaranteed automatic updates.',
  );
  summary(
    'Verified direct upgrade tests, compatible public keys, installer checksums, release notes and GitHub build provenance. No signing key was used or release published.',
  );
  if (process.env.RELEASE_OPERATION === 'Publish')
    summary('Choose **Review deployments** and approve **release** to publish Clockstitch ' + version + '.');
  process.exit(0);
}
const signers = checkTarget();
if (hosted && (process.env.RELEASE_OPERATION !== 'Publish' || !signingKey))
  throw Error('Missing approval or release environment signing key.');
const key = createPrivateKey({
  key: signingKey ?? readFileSync(resolve('.publisher', 'updates-private.pem')),
  passphrase,
});
const update = signedManifest({ version, windows, mac }, key, signers);
const manifest = join(dir, 'clockstitch-update.json');
writeFileSync(manifest, JSON.stringify(update) + '\n', { flag: 'wx' });
console.log(update.payload);
writeFileSync(join(dir, 'release-notes.md'), notes + '\n', { flag: 'wx' });
if (flag === '--publish') {
  checkTarget();
  if (candidate) {
    // Only the approved job can publish the exact tree tested on every OS.
    // A normal tag push refuses an existing tag, including a racing release.
    const commit = run(
      'git',
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit-tree',
      candidate.tree,
      '-p',
      head,
      '-m',
      'Release Clockstitch ' + version,
    );
    run(
      'git',
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=!gh auth git-credential',
      'push',
      'origin',
      commit + ':refs/tags/v' + version,
    );
  }
  console.log(
    gh(
      'release',
      'create',
      'v' + version,
      ...files,
      manifest,
      '--repo',
      repo,
      ...(candidate ? ['--verify-tag'] : ['--target', head]),
      '--title',
      'Clockstitch ' + version,
      '--notes',
      notes,
    ),
  );
} else console.log('Prepared only. No release created.');

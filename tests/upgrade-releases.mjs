// Run once in the unprivileged quality job. Never run historical code in the publisher.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Tracker } from '../src/store.ts';
import { Backups, readBackup } from '../src/backups.ts';
import { schemaVersion } from '../src/migrations.ts';
import { databasePath, profileDir } from '../src/profile.ts';
import pkg from '../package.json' with { type: 'json' };
import { isNewVersion, latestVersion, nextVersion } from '../scripts/release-policy.mjs';
import { planHighlights, publishedHistory } from '../scripts/highlights.mjs';
import catalog from '../src/ui/highlights.json' with { type: 'json' };
import history from '../src/ui/highlight-history.json' with { type: 'json' };
import { sharedUpdateKeys, supportedTags, signedManifest } from '../scripts/upgrade-policy.mjs';
import keys from '../src/update-key.json' with { type: 'json' };
import policy from '../scripts/update-policy.json' with { type: 'json' };

if (process.env.CLOCKSTITCH_UPDATE_PRIVATE_KEY || process.env.CLOCKSTITCH_PUBLISH_PASSPHRASE)
  throw Error('Remove release credentials before testing historical builds.');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const tags = supportedTags(git('tag', '--list', 'v*').split('\n'));
sharedUpdateKeys(
  keys.publicKeys,
  tags,
  (tag) => JSON.parse(git('show', 'refs/tags/' + tag + ':src/update-key.json')).publicKeys,
  policy.minimumVersion,
);
const root = resolve('.cache');
mkdirSync(root, { recursive: true });
const now = () => Date.parse('2026-12-13T12:00:00Z');

const version = isNewVersion(
  pkg.version,
  tags.map((tag) => ({ ref: 'refs/tags/' + tag })),
)
  ? pkg.version
  : nextVersion(tags, 'minor');

// The quality job fetches all tags. Validate PRs against published IDs here
// and check a staged candidate against the same plan before it ships.
const seed = Object.fromEntries(Object.entries(history).filter(([v]) => tags.includes('v' + v)));
const previous = publishedHistory('refs/tags/v' + latestVersion(tags), seed);
const planned = planHighlights(catalog, previous, version);
if (pkg.version === version) assert.deepEqual(history, planned.history, 'Staged highlight assignments');
else assert.deepEqual(history, seed, 'Only the release planner can assign a future version');

// Exercise the publisher's actual manifest format with an ephemeral signer.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeys = [publicKey.export({ type: 'spki', format: 'pem' })];
const hash = (name) => createHash('sha256').update(name).digest('hex');
const release = signedManifest(
  { version, windows: hash('Clockstitch-Setup.exe'), mac: hash('Clockstitch.dmg') },
  privateKey,
  publicKeys,
  now(),
);

async function checkUpdater(Updates, tag, dir, windows) {
  const file = windows ? 'Clockstitch-Setup.exe' : 'Clockstitch.dmg';
  const url = 'https://github.com/clockstitch/clockstitch/releases';
  let installs = 0;
  const updates = new Updates({
    current: tag.slice(1),
    windows,
    publicKeys,
    temp: dir,
    cache: join(dir, 'cache'),
    clock: now,
    change: () => {},
    install: async () => {
      installs++;
    },
    download: async (path, limit, consume) => {
      if (path === url + '/latest/download/clockstitch-update.json')
        return consume(Buffer.from(JSON.stringify(release)));
      assert.equal(path, url + '/download/v' + version + '/' + file);
      await consume(Buffer.from(file));
    },
  });
  assert.equal((await updates.run('check')).latest, version, tag + ' update manifest');
  await updates.run('install');
  assert.equal(installs, 1, tag + ' verified ' + file);
}

for (const tag of tags) {
  const dir = mkdtempSync(join(root, 'upgrade-'));
  try {
    // Use the actual tagged database and backup writers with synthetic data.
    // No dependency installs, real profiles, or network access are needed.
    const source = execFileSync('git', ['archive', 'refs/tags/' + tag, 'src'], {
      maxBuffer: 16 * 1024 * 1024,
    });
    execFileSync('tar', ['-xf', '-', '-C', dir], { input: source });
    const load = (name) => import(pathToFileURL(join(dir, 'src', name + '.ts')).href);
    const { Tracker: Previous } = await load('store');
    const { Backups: PreviousBackups } = await load('backups');
    const { Updates } = await load('updates');
    for (const windows of [true, false]) await checkUpdater(Updates, tag, dir, windows);
    const previous = await load('profile');
    assert.equal(previous.profileDir(dir), profileDir(dir));
    const path = databasePath(dir);
    assert.equal(previous.databasePath(dir), path);
    const old = new Previous(path, now);
    let before, original, connection;
    try {
      old.apply({ kind: 'create', name: 'Client work', icon: 1, color: 2, pinned: true, start: false });
      old.apply({
        kind: 'save',
        projectId: 1,
        start: now() - 5000,
        end: now() - 3000,
        note: 'Notes · 日本語',
      });
      old.apply({ kind: 'create', name: 'Running', icon: 2, color: 4, pinned: false, start: true });
      old.apply({ kind: 'settings', key: 'seconds', value: false });
      if (Object.hasOwn(old.snapshot().settings, 'connector'))
        old.apply({ kind: 'settings', key: 'connector', value: true });
      if (old.connections) {
        old.apply({ kind: 'connect', name: 'Sample assistant', assistant: 'grok' });
        connection = old.connections.code(1);
      }
      before = old.snapshot();
      original = new PreviousBackups(dir, old, now).create('manual').file;
    } finally {
      old.close();
    }
    // Named grants stay local. Retired global settings never enable an assistant.
    const portable = { ...before, settings: { ...before.settings } };
    delete portable.settings.connector;
    delete portable.settings.control;
    const header = new DatabaseSync(path, { readOnly: true });
    const from = header.prepare('PRAGMA user_version').get().user_version;
    header.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      const upgraded = new Tracker(path, now);
      try {
        assert.deepEqual(upgraded.snapshot(), portable);
        if (connection) {
          assert.equal(upgraded.connections.identify(connection).assistant, 'grok');
        } else if (!attempt) {
          assert.deepEqual(upgraded.connections.list(), []);
          // Earlier builds have no client tables. A newly connected client must persist too.
          upgraded.apply({ kind: 'connect', name: 'Sample assistant', assistant: 'grok' });
          connection = upgraded.connections.code(1);
        }
        const backups = new Backups(dir, upgraded);
        const copies = backups.status().items.filter((item) => item.kind === 'upgrade');
        assert.equal(copies.length, from < schemaVersion ? 1 : 0);
        for (const file of [original, ...copies.map((item) => item.file)])
          assert.deepEqual(readBackup(join(backups.folder, file)).data, portable);
        if (attempt === 1) {
          const state = { revision: 1, pending: null };
          const preview = backups.select(original, state);
          backups.restore(preview.token, true, state);
          assert.deepEqual(upgraded.snapshot(), portable);
          assert.deepEqual(upgraded.connections.list(), []);
          upgraded.apply({ kind: 'stop', id: 2 });
          assert.equal(upgraded.snapshot().entries[0].end, now());
        }
      } finally {
        upgraded.close();
      }
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
      assert.equal(
        db.prepare("SELECT 1 FROM preferences WHERE key IN ('connector','control')").get(),
        undefined,
      );
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      db.close();
    }
    console.log(tag, 'Windows and Mac manifests and direct upgrade OK, schema', from, 'to', schemaVersion);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

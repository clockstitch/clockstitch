import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Keep the native helper's real bundle exchange, health check and rollback. Substitute
// only Launch Services, the notice and the time limit in a temporary build, so each
// start is deterministic and no application or dialog can open on the developer's desktop.
function fixture(t, limit = 20) {
  const root = mkdtempSync(join(tmpdir(), 'clockstitch-swap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'Clockstitch.app');
  const target = join(app, 'Contents', 'Helpers', 'ClockstitchUpdate');
  const open = join(root, 'launch');
  const attempts = join(root, 'attempts');
  const notices = join(root, 'notices');
  const database = join(root, 'profile.sqlite');
  mkdirSync(join(app, 'Contents', 'Helpers'), { recursive: true });
  writeFileSync(join(app, 'version'), 'old');
  // Like open, wait for the new version with -W and return at once without it.
  writeFileSync(
    open,
    `#!/bin/sh
set -eu
test "$1" = -n
shift
if [ "$1" = -W ]; then
  test "$#" -eq 4 && test "$3" = --args
  stage="$(dirname "$2")/\${4#--updated-from=}"
  test "$(cat "$stage/Clockstitch.app/version")" = old
  printf '%s started\\n' "$(cat "$2/version")" >> "$ATTEMPTS"
  case "$START" in
    refused) exit 1 ;;
    healthy) : > "$stage/started"; exec sleep 30 ;;
    quits) : > "$stage/started" ;;
    crashes) ;;
    hangs) exec sleep 30 ;;
  esac
else
  test "$2" = --args
  app="$1"
  shift 2
  printf '%s %s\\n' "$(cat "$app/version")" "$*" >> "$ATTEMPTS"
fi
`,
    { mode: 0o700 },
  );
  let source = readFileSync('scripts/installers/mac-update.m', 'utf8');
  const notice = `static void testNotice(double wait, int level, void *a, void *b, void *c, CFStringRef title, CFStringRef text, CFStringRef button) {
  [(__bridge NSString *)text writeToFile:@${JSON.stringify(notices)} atomically:YES encoding:NSUTF8StringEncoding error:NULL];
}
`;
  for (const [real, substitute] of [
    ['@"/usr/bin/open"', '@' + JSON.stringify(open)],
    ['startLimit = 600;', 'startLimit = ' + limit + ';'],
    ['CFUserNotificationDisplayNotice(', 'testNotice('],
    ['static NSTask *launch(', notice + 'static NSTask *launch('],
  ]) {
    assert.equal(source.split(real).length, 2, real);
    source = source.replace(real, () => substitute);
  }
  execFileSync(
    '/usr/bin/clang',
    ['-fobjc-arc', '-framework', 'Foundation', '-lsqlite3', '-x', 'objective-c', '-', '-o', target],
    { input: source },
  );
  function update(start, args = [database, '6'], prepare = () => {}) {
    for (const file of [attempts, notices]) rmSync(file, { force: true });
    writeFileSync(join(app, 'version'), 'old');
    const stage = mkdtempSync(join(root, '.clockstitch-update-'));
    const next = join(stage, 'Clockstitch.app');
    mkdirSync(join(next, 'Contents', 'Helpers'), { recursive: true });
    copyFileSync(target, join(next, 'Contents', 'Helpers', 'ClockstitchUpdate'));
    writeFileSync(join(next, 'version'), 'new');
    prepare(stage);
    const result = spawnSync(target, [basename(stage), ...args], {
      env: { ...process.env, ATTEMPTS: attempts, START: start },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.ifError(result.error);
    return {
      status: result.status,
      installed: readFileSync(join(app, 'version'), 'utf8'),
      attempts: readFileSync(attempts, 'utf8'),
      notice: existsSync(notices) ? readFileSync(notices, 'utf8') : undefined,
      stage: existsSync(stage) ? readdirSync(stage).sort() : undefined,
    };
  }
  // Leave the version in the write-ahead log, as a crash straight after an upgrade would.
  function schema(version) {
    const db = new DatabaseSync(database);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=1; PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA user_version=' + version);
    return db;
  }
  return { database, schema, update };
}

const restored = {
  status: 1,
  installed: 'old',
  attempts: 'new started\nold --update-failed --update-restored\n',
  notice: undefined,
  stage: undefined,
};
const kept = { status: 0, installed: 'new', attempts: 'new started\n', notice: undefined, stage: undefined };

if (process.platform === 'darwin') {
  test('native update helper exchanges bundles, rolls back a refused launch and accepts a later retry', (t) => {
    const { update } = fixture(t);
    for (const args of [undefined, []]) {
      assert.deepEqual(update('refused', args), restored);
      assert.deepEqual(update('healthy', args), kept);
    }
  });

  test('the previous Mac version returns when the new one exits before reporting a start', (t) => {
    const { update, schema, database } = fixture(t);
    // Before a first launch has created a database, and with one this version can open.
    assert.deepEqual(update('crashes'), restored);
    const db = schema(6);
    try {
      assert.deepEqual(update('crashes'), restored);
      // Quitting straight after a healthy start is not a crash.
      assert.deepEqual(update('quits'), kept);
    } finally {
      db.close();
    }
    // A clean exit leaves no write-ahead log beside the database.
    assert.ok(!existsSync(database + '-wal'));
    assert.deepEqual(update('crashes'), restored);
  });

  test('a database the previous version cannot open keeps the new Mac version in place', (t) => {
    const { update, schema, database } = fixture(t);
    const db = schema(7);
    try {
      const main = readFileSync(database);
      assert.equal(main.readUInt32BE(60), 1, 'The upgraded version must only be in the write-ahead log');
      for (const start of ['crashes', 'refused']) {
        const result = update(start);
        assert.match(result.notice, /time entries and backups are still on this Mac/);
        assert.deepEqual(result, { ...kept, status: 1, notice: result.notice, stage: ['Clockstitch.app'] });
      }
      assert.deepEqual(readFileSync(database), main);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
    } finally {
      db.close();
    }
    assert.ok(!existsSync(database + '-wal'));
    assert.equal(update('crashes').installed, 'new');
    // Without a readable database there is no proof that restoring is safe.
    writeFileSync(database, 'not a database'.repeat(100));
    assert.equal(update('crashes').installed, 'new');
    assert.equal(update('crashes', []).installed, 'new');
    assert.deepEqual(update('refused'), restored);
  });

  test('a new Mac version still running at the limit is never stopped or replaced', (t) => {
    const { update } = fixture(t, 1);
    assert.deepEqual(update('hangs'), { ...kept, status: 1, stage: ['Clockstitch.app'] });
  });

  test('a staged folder open to other users is not installed', (t) => {
    const { update } = fixture(t);
    const result = update('healthy', undefined, (stage) => chmodSync(stage, 0o755));
    assert.equal(result.installed, 'old');
    assert.equal(result.attempts, 'old --update-failed\n');
  });
}

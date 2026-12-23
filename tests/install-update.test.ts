import test from 'node:test';
import fs from 'node:fs/promises';
import childProcess, { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { windowsUpdate, macUpdate, reportMacStart, pruneMacUpdates } from '../src/install-update';
import { schemaVersion } from '../src/migrations';
import { ManualInstallError, Updates } from '../src/updates';

test('only the installed Windows executable schedules silent Setup and restart', () => {
  const local = 'C:\\Users\\Test User\\AppData\\Local';
  const exe = win32.join(local, 'Programs', 'Clockstitch Time Tracker', 'App', 'Clockstitch.exe');
  const file = win32.join(local, 'Temp', 'Clockstitch-Setup.exe');
  assert.deepEqual(windowsUpdate(file, exe.toLowerCase(), local), {
    execPath: file,
    args: ['/S', '/CLOCKSTITCHUPDATE'],
  });
  assert.throws(() => windowsUpdate(file, 'D:\\Portable\\Clockstitch.exe', local), /installed copy/);
  assert.throws(() => windowsUpdate(file, exe, ''), ManualInstallError);
});

test('a failed replacement is visible on restart with access to manual recovery', () => {
  const updates = new Updates({
    current: '0.5.0',
    publicKeys: [],
    cache: join(tmpdir(), 'unused'),
    windows: true,
    restartFailed: true,
    change: () => {},
    install: async () => assert.fail(),
  });
  assert.equal(updates.status().stage, 'error');
  assert.ok(updates.status().restartFailed && updates.status().manualDownload);
});

test('Mac stages a verified bundle beside the app and detaches on copy failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'clockstitch update test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contents = join(root, 'Clockstitch.app', 'Contents');
  const exe = join(contents, 'MacOS', 'Clockstitch');
  const helper = join(contents, 'Helpers', 'ClockstitchUpdate');
  await mkdir(join(contents, 'Helpers'), { recursive: true });
  await writeFile(helper, 'fixture', { mode: 0o700 });
  const image = join(root, 'Clockstitch.dmg');
  const tools: string[] = [];
  let fault = '';
  const run = async (tool: string, args: string[]) => {
    tools.push(tool + ' ' + args[0]);
    if (tool === '/usr/bin/hdiutil' && args[0] === 'attach') {
      assert.deepEqual(args.slice(0, 4), ['attach', '-readonly', '-nobrowse', '-mountpoint']);
      assert.equal(args.at(-1), image);
    }
    if (tool === '/usr/bin/ditto') {
      if (fault === 'copy') throw Error('copy failed');
      await mkdir(join(args[1], 'Contents', 'MacOS'), { recursive: true });
      await writeFile(join(args[1], 'Contents', 'MacOS', 'Clockstitch'), 'fixture', { mode: 0o700 });
    }
    if (tool === '/usr/bin/codesign') {
      assert.deepEqual(args.slice(0, 3), ['--verify', '--strict', '--deep']);
      if (fault === 'signature') throw Error('signature failed');
    }
    if (tool === '/usr/bin/plutil')
      return args[1] === 'CFBundleIdentifier'
        ? fault === 'id'
          ? 'other.app'
          : 'app.clockstitch.timetracker'
        : fault === 'version'
          ? '0.4.9'
          : '0.5.1';
    return '';
  };
  for (fault of ['copy', 'signature', 'id', 'version', 'shutdown']) {
    tools.length = 0;
    await assert.rejects(
      macUpdate(
        image,
        exe,
        '0.5.1',
        async () => {
          assert.equal(fault, 'shutdown');
          throw Error('shutdown canceled');
        },
        { run },
      ),
      /copy failed|signature failed|does not match|shutdown canceled/,
    );
    assert.ok(tools.includes('/usr/bin/hdiutil detach'));
    assert.deepEqual(await readdir(root), ['Clockstitch.app']);
  }
  fault = '';
  let staged = '';
  await macUpdate(
    image,
    exe,
    '0.5.1',
    async ({ execPath, args }) => {
      assert.equal(execPath, helper);
      assert.equal(args.length, 1);
      staged = args[0];
    },
    { run },
  );
  assert.match(staged, /^\.clockstitch-update-[a-zA-Z0-9]{6}$/);
  assert.deepEqual(await readdir(join(root, staged)), ['Clockstitch.app']);
  // The helper needs the profile and this version's schema to decide on a restore.
  const database = join(root, 'clockstitch.sqlite');
  await macUpdate(
    image,
    exe,
    '0.5.1',
    async ({ args }) => {
      assert.deepEqual(args.slice(1), [database, String(schemaVersion)]);
    },
    { run, database },
  );
  await assert.rejects(
    macUpdate(
      image,
      join(root, 'another.app', 'Contents', 'MacOS', 'Clockstitch'),
      '0.5.1',
      () => assert.fail(),
      { run },
    ),
    /from Applications/,
  );
});

test('Mac update reports missing helper, staging errors and failed disk image attachment', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'clockstitch-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contents = join(root, 'Clockstitch.app', 'Contents');
  const helper = join(contents, 'Helpers', 'ClockstitchUpdate');
  const update = () =>
    macUpdate(join(root, 'sample.dmg'), join(contents, 'MacOS', 'Clockstitch'), '0.5.1', async () =>
      assert.fail('Unexpected relaunch'),
    );
  await mkdir(join(contents, 'Helpers'), { recursive: true });
  await assert.rejects(update(), /helper is unavailable/);
  await writeFile(helper, 'fixture', { mode: 0o700 });
  let code: string | undefined = 'EROFS';
  const stage = t.mock.method(fs, 'mkdtemp', async () => {
    throw Object.assign(Error('staging failed'), { code });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(update(), /writable Applications folder/);
    code = 'ENOSPC';
    await assert.rejects(update(), { code });
    code = undefined;
    await assert.rejects(update(), /staging failed/);
  } finally {
    stage.mock.restore();
    syncBuiltinESMExports();
  }
  // Don't mount anything. Preserve a nonempty mount point on attachment failure.
  let volume = '';
  // Replace the function itself, since a method proxy preserves Node's
  // custom promisify implementation and would still launch a subprocess.
  const original = childProcess.execFile;
  const commands: string[] = [];
  let failAttach = true;
  const tool = t.mock.fn(
    (
      path: string,
      args: string[],
      options: { timeout: number },
      done: (err: Error | null, result?: { stdout: string }) => void,
    ) => {
      assert.equal(options.timeout, 120000);
      if (path === '/usr/bin/ditto') {
        commands.push('copy');
        return done(Error('copy failed'));
      }
      assert.equal(path, '/usr/bin/hdiutil');
      commands.push(args[0]);
      if (!failAttach) return done(null, { stdout: 'ok\n' });
      assert.equal(args[0], 'attach');
      volume = args[4];
      void writeFile(join(volume, 'unrelated'), 'keep').then(() => done(Error('attachment failed')), done);
    },
  );
  Object.assign(childProcess, { execFile: tool });
  syncBuiltinESMExports();
  try {
    assert.equal(execFile, tool);
    assert.equal(Reflect.has(execFile, promisify.custom), false);
    await assert.rejects(update(), /attachment failed/);
    assert.equal(tool.mock.callCount(), 1);
    assert.deepEqual(await readdir(root), ['Clockstitch.app']);
    assert.deepEqual(await readdir(volume), ['unrelated']);
    failAttach = false;
    await assert.rejects(update(), /copy failed/);
    assert.deepEqual(commands, ['attach', 'attach', 'copy', 'detach']);
    assert.deepEqual(await readdir(root), ['Clockstitch.app']);
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    if (volume) {
      await rm(join(volume, 'unrelated'), { force: true });
      await fs.rmdir(volume);
    }
  }
});

if (process.platform !== 'win32') {
  test('a new Mac version reports its start only in the folder its helper named', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'clockstitch-started-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const exe = join(root, 'Clockstitch.app', 'Contents', 'MacOS', 'Clockstitch');
    const stage = '.clockstitch-update-aB3dE6';
    await mkdir(join(root, stage), { mode: 0o700 });
    const report = (...args: string[]) => reportMacStart(exe, [exe, ...args]);
    for (const args of [
      [],
      ['--updated-from='],
      ['--updated-from=../elsewhere'],
      ['--updated-from=' + stage + '/..'],
      ['--updated-from=.clockstitch-update-zzzzzz'],
    ])
      assert.equal(report(...args), false);
    assert.deepEqual(await readdir(join(root, stage)), []);
    assert.equal(report('--updated-from=' + stage), true);
    assert.deepEqual(await readdir(join(root, stage)), ['started']);
    // Quitting later reports again without an error.
    assert.equal(report('--updated-from=' + stage), false);
    const linked = '.clockstitch-update-link00';
    await mkdir(join(root, 'other'));
    await symlink(join(root, 'other'), join(root, linked));
    assert.equal(report('--updated-from=' + linked), false);
    assert.deepEqual(await readdir(join(root, 'other')), []);
  });

  test('interrupted Mac updates are removed after a day without touching anything else', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'clockstitch-leftover-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const exe = join(root, 'Clockstitch.app', 'Contents', 'MacOS', 'Clockstitch');
    const folder = async (name: string, ...files: string[]) => {
      await mkdir(join(root, name, 'Clockstitch.app', 'Contents'), { recursive: true });
      for (const file of files) await writeFile(join(root, name, file), 'fixture');
      await chmod(join(root, name), 0o700);
    };
    await folder('.clockstitch-update-old111', 'started');
    await folder('.clockstitch-update-notes1', 'notes');
    await folder('.clockstitch-update-shared');
    await chmod(join(root, '.clockstitch-update-shared'), 0o755);
    await folder('.clockstitch-update-toolong');
    await folder('Clockstitch.app');
    await symlink(join(root, 'Clockstitch.app'), join(root, '.clockstitch-update-link11'));
    const before = (await readdir(root)).sort();
    await pruneMacUpdates(exe);
    assert.deepEqual((await readdir(root)).sort(), before);
    const now = Date.now() + 2 * 86400000;
    await pruneMacUpdates(join(root, 'Other.app', 'Contents', 'MacOS', 'Clockstitch'), { now });
    await pruneMacUpdates(exe, {
      now,
      remove: async () => {
        throw Error('In use');
      },
    });
    assert.deepEqual((await readdir(root)).sort(), before);
    await pruneMacUpdates(exe, { now });
    assert.deepEqual(
      (await readdir(root)).sort(),
      before.filter((name) => name !== '.clockstitch-update-old111'),
    );
  });
}

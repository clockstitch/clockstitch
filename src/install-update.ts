import { execFile } from 'node:child_process';
import { constants, lstatSync, writeFileSync } from 'node:fs';
import { access, lstat, mkdtemp, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { schemaVersion } from './migrations';
import { InstallError, ManualInstallError } from './updates';

const runTool = async (tool: string, args: string[]) =>
  (await promisify(execFile)(tool, args, { timeout: 120000 })).stdout.trim();

type Relaunch = (options: { execPath: string; args: string[] }) => Promise<void>;

export function windowsUpdate(file: string, executable: string, localAppData: string) {
  const installed = win32.join(
    localAppData,
    'Programs',
    'Clockstitch Time Tracker',
    'App',
    'Clockstitch.exe',
  );
  if (!localAppData || installed.toLowerCase() !== executable.toLowerCase())
    throw new ManualInstallError(
      'Run the installed copy of Clockstitch to update. For a portable copy, open releases in Settings.',
    );
  return { execPath: file, args: ['/S', '/CLOCKSTITCHUPDATE'] };
}

const stagePrefix = '.clockstitch-update-';
const stageName = /^\.clockstitch-update-[a-zA-Z0-9]{6}$/;
const bundleOf = (executable: string) => resolve(executable, '../../..');

// The replacement helper starts the new version with the name of the folder that
// holds the previous one. It restores that copy if this file never appears. Call
// this once the database is open and the first window has loaded, and again when
// the user quits, since they may be quicker than the window.
export function reportMacStart(executable: string, argv: string[]) {
  const flag = '--updated-from=';
  const stage = argv.find((arg) => arg.startsWith(flag))?.slice(flag.length);
  if (!stage || !stageName.test(stage)) return false;
  const folder = join(dirname(bundleOf(executable)), stage);
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return false;
    writeFileSync(join(folder, 'started'), '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    // Already reported, or the helper has finished and removed the folder.
    return false;
  }
}

// An interrupted update leaves the previous or the staged bundle in a hidden folder
// beside the app. Only call this after a healthy start. A day covers any live update.
export async function pruneMacUpdates(
  executable: string,
  { now = Date.now(), remove = rm }: { now?: number; remove?: typeof rm } = {},
) {
  const app = bundleOf(executable);
  if (basename(app) !== 'Clockstitch.app') return;
  for (const name of await readdir(dirname(app)).catch(() => [])) {
    if (!stageName.test(name)) continue;
    const stage = join(dirname(app), name);
    try {
      const stat = await lstat(stage);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o77) !== 0) continue;
      if (now - stat.mtimeMs < 86400000) continue;
      if ((await readdir(stage)).some((file) => !['Clockstitch.app', 'started'].includes(file))) continue;
      await remove(join(stage, 'Clockstitch.app'), { recursive: true, force: true });
      await unlink(join(stage, 'started')).catch(() => {});
      await rmdir(stage);
    } catch {
      /* Try again after the next start. */
    }
  }
}

// The manifest has already authenticated the entire disk image. Copy to the
// install volume so the helper can exchange both complete bundles atomically.
export async function macUpdate(
  file: string,
  executable: string,
  version: string,
  relaunch: Relaunch,
  // Without the database path the helper cannot tell whether this version could
  // still open the profile, so it never restores a new version that has started.
  {
    run = runTool,
    remove = rm,
    database,
  }: { run?: typeof runTool; remove?: typeof rm; database?: string } = {},
) {
  const app = bundleOf(executable);
  const helper = join(app, 'Contents/Helpers/ClockstitchUpdate');
  if (basename(app) !== 'Clockstitch.app' || !(await lstat(app)).isDirectory())
    throw new ManualInstallError('Open Clockstitch from Applications to install updates.');
  await access(helper, constants.X_OK).catch(() => {
    throw new ManualInstallError(
      'The update helper is unavailable. Open releases in Settings to reinstall Clockstitch.',
    );
  });
  const staging = await mkdtemp(join(dirname(app), stagePrefix)).catch((error: NodeJS.ErrnoException) => {
    if (!['EROFS', 'EACCES', 'EPERM'].includes(error.code ?? '')) throw error;
    throw new ManualInstallError(
      'Clockstitch cannot write to its installation folder. Move it to a writable Applications folder or open releases in Settings.',
    );
  });
  try {
    const next = join(staging, 'Clockstitch.app');
    const volume = await mkdtemp(join(tmpdir(), 'clockstitch-volume-'));
    try {
      await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', volume, file]);
      try {
        await run('/usr/bin/ditto', [join(volume, 'Clockstitch.app'), next]);
      } finally {
        await run('/usr/bin/hdiutil', ['detach', volume]);
      }
    } finally {
      // Never recursively remove a mount point, even on an attach or detach error.
      await rmdir(volume).catch(() => {});
    }
    await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', next]);
    const info = join(next, 'Contents/Info.plist');
    const field = (key: string) => run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', info]);
    if (
      (await field('CFBundleIdentifier')) !== 'app.clockstitch.timetracker' ||
      (await field('CFBundleShortVersionString')) !== version
    )
      throw new InstallError('The Mac app does not match this update. Your installed version is unchanged.');
    await access(join(next, 'Contents/MacOS/Clockstitch'), constants.X_OK);
    await relaunch({
      execPath: helper,
      args: [basename(staging), ...(database ? [database, String(schemaVersion)] : [])],
    });
  } catch (error) {
    await remove(staging, { recursive: true, force: true });
    throw error;
  }
}

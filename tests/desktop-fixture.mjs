import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { requireTestHome, requireInstalledProfile } from './test-profile.mjs';
export { tempHome } from './test-profile.mjs';

export function backgroundTests({ executablePath, env = process.env, platform = process.platform } = {}) {
  return platform === 'darwin' && !executablePath && !env.CI && env.CLOCKSTITCH_TEST_HEADED !== '1';
}

export function desktopArgs(args, options) {
  return backgroundTests(options) ? ['-r', resolve('tests/background.cjs'), ...args] : args;
}

function start(options) {
  return electron.launch({ ...options, args: desktopArgs(options.args, options) });
}

export function launchElectron(options) {
  requireTestHome(options.env?.CLOCKSTITCH_DATA_DIR);
  return start(options);
}

// Some recovery fixtures exit before Playwright can attach to a window.
export async function runElectron(args, env) {
  requireTestHome(env?.CLOCKSTITCH_DATA_DIR);
  const { default: electronPath } = await import('electron');
  return promisify(execFile)(electronPath, desktopArgs(args, { env }), { env, timeout: 15000 });
}

// Hosted Intel Mac and Windows ARM runners regularly stall for several seconds.
// Wait long enough to ride that out. A real hang still fails well inside the step limit.
export const actionTimeout = 15000;
export async function captureFailure(name, app, error) {
  return captureFailureIn(resolve('.cache/test-failures'), name, app, error);
}
export async function captureFailureIn(dir, name, app, error) {
  try {
    await mkdir(dir, { recursive: true });
    const stamp = `${name}-${process.platform}-${process.arch}`;
    const details = error instanceof Error ? error.stack || error.message : String(error);
    await writeFile(join(dir, stamp + '.log'), details + '\n');
    if (app) {
      const windows = app.windows();
      for (let i = 0; i < windows.length; i++) {
        await windows[i]
          .screenshot({ path: join(dir, `${stamp}-win${i}.png`), timeout: 3000 })
          .catch(() => {});
      }
    }
  } catch {
    // Never mask the original test failure.
  }
}
export async function desktopWindows(app) {
  const first = await app.firstWindow({ timeout: 18000 });
  await first.waitForURL(/#main$/);
  const lazy = app.windows().length === 1;
  if (lazy) await first.evaluate(() => window.clockstitch.show('tray'));
  // Electron's load event and Playwright's document state can arrive in
  // different orders. Wait for both actual navigations in Playwright.
  if (app.windows().length < 2) await app.waitForEvent('window', { timeout: 12000 });
  const pages = app.windows();
  await Promise.all(pages.map((page) => page.waitForURL(/#(main|tray)$/, { timeout: 12000 })));
  const get = (hash) => pages.find((w) => w.url().endsWith('#' + hash));
  const main = get('main'),
    tray = get('tray');
  assert.ok(main && tray, pages.map((p) => p.url()).join(','));
  if (lazy) await tray.evaluate(() => window.clockstitch.hide());
  return { main, tray };
}
export async function openDesktop(home, exe = process.argv[2], { useProfile = false } = {}) {
  const env = { ...process.env, CLOCKSTITCH_DATA_DIR: home, CLOCKSTITCH_NO_UPDATE_CHECK: '1' };
  if (useProfile) {
    requireInstalledProfile(home, exe);
    delete env.CLOCKSTITCH_DATA_DIR;
  }
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await (useProfile ? start : launchElectron)({
    env,
    executablePath: exe ? resolve(exe) : undefined,
    args: exe ? [] : ['.'],
    timeout: 20000,
  });
  try {
    const main = await app.firstWindow({ timeout: 18000 });
    await main.waitForURL(/#main$/);
    const tray = app.windows().find((p) => p.url().endsWith('#tray'));
    await main.locator('.td').waitFor({ state: 'attached', timeout: 12000 });
    const profile = await main.evaluate(async () => (await window.clockstitch.setup()).path);
    assert.equal(profile, resolve(home));
    return { app, main, tray };
  } catch (e) {
    await captureFailure('desktop-start', app, e);
    await app.close();
    throw e;
  }
}
export async function clean(home, app) {
  try {
    await app?.close();
  } finally {
    requireTestHome(home);
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
}
export const getState = (page) => page.evaluate(() => window.clockstitch.get());
export const click = (page, name) =>
  page.getByRole('button', { name, exact: true }).click({ timeout: actionTimeout });
// One dialog can still be open above another while both close. Waiting for a
// single locator fails then.
export const dialogsClosed = (page) =>
  page.waitForFunction(() => !document.querySelector('dialog[open]'), undefined, { timeout: actionTimeout });
// Changed forms ask before they close.
export async function discardChanges(page, close = () => click(page, 'Cancel')) {
  await close();
  await click(page.getByRole('dialog', { name: 'Discard your changes?' }), 'Discard changes');
}

// Read both worlds before navigation or shutdown. The production preload never
// exposes a coverage bridge to the renderer.
export async function saveWindowCoverage(app, view) {
  const dir = process.env.CLOCKSTITCH_COVERAGE_DIR;
  if (!dir) return;
  const windows = await app.evaluate(
    async ({ BrowserWindow }, view) =>
      Promise.all(
        BrowserWindow.getAllWindows()
          .filter((w) => !view || w.webContents.getURL().endsWith('#' + view))
          .map(async ({ webContents }) => {
            const expression = 'globalThis.__coverage__';
            return [
              await webContents.executeJavaScript(expression),
              await webContents.executeJavaScriptInIsolatedWorld(999, [{ code: expression }]),
            ];
          }),
      ),
    view,
  );
  assert.ok(windows.length);
  for (const counters of windows.flat()) {
    assert.ok(counters && Object.keys(counters).length, 'Missing renderer or preload coverage');
    await writeFile(join(dir, randomUUID() + '.json'), JSON.stringify(counters));
  }
}

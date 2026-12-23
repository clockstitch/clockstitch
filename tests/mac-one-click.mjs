// End-to-end update between two private test bundles. All changes to the key,
// profile and relaunch observer live in a disposable copy of the build.
import { mkdir, mkdtemp, readFile, readdir, writeFile, cp, symlink, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { bundleApp } from '../scripts/bundle.mjs';

// Launch normally without attaching a debugger to a process we expect to exit.
// These two functions are serialized into the temporary builds only.
async function activate() {
  const api = window.clockstitch;
  const initial = await api.get();
  if (!initial.projects.length) {
    const result = await api.dispatch(initial.revision, {
      kind: 'create',
      name: 'Upgrade fixture',
      color: 1,
      icon: 1,
      pinned: false,
      start: true,
    });
    if (result.error) throw Error(result.error);
  }
  const before = await api.get();
  const status = await api.updates('check');
  if (status.stage !== 'ready') throw Error('No verified offer');
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const button = document.querySelector('.update-banner button');
  if (button?.textContent !== 'Restart to update') throw Error('No restart button');
  button.click();
  return before;
}

function observe(app, fs, root, next, activateScript) {
  // Fail before the tracker opens, as a build with a startup error would.
  if (next && fs.existsSync(root + '/fail-start')) process.exit(1);
  const restored = !next && process.argv.includes('--update-restored');
  const reject = !next && process.argv.includes('--reject-relaunch');
  let attempted = false;
  if (reject)
    app.relaunch = () => {
      attempted = true;
      throw Error('Simulated relaunch failure');
    };
  app.setPath('temp', root);
  process.env.CLOCKSTITCH_DATA_DIR = root + '/profile';
  process.env.CLOCKSTITCH_NO_UPDATE_CHECK = '1';
  if (!next) {
    globalThis.fetch = async (url) => {
      if (globalThis.downloaded) throw Error('Restart must work offline');
      const file = url.endsWith('.json') ? 'manifest.json' : 'Clockstitch.dmg';
      if (file === 'Clockstitch.dmg') globalThis.downloaded = true;
      const bytes = fs.readFileSync(root + '/' + file);
      return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
    };
  }
  app.once('browser-window-created', (_, win) => {
    // A normal window close can be vetoed. The update must still complete
    // without leaving a relaunch registered for a later quit.
    if (!next) win.on('close', (event) => event.preventDefault());
    win.webContents.once('did-finish-load', async () => {
      try {
        if (reject) {
          const [status, backup] = await win.webContents.executeJavaScript(`(async () => {
            await window.clockstitch.updates('check');
            const status = await window.clockstitch.updates('install');
            return [status, await window.clockstitch.backup({kind:'list'})];
          })()`);
          if (!attempted || status.stage !== 'error' || !backup.status || backup.error)
            throw Error('Clockstitch did not recover after relaunch failed');
          app.exit(0);
          return;
        }
        if (restored) {
          const reply = await win.webContents.executeJavaScript(
            'Promise.all([window.clockstitch.get(), window.clockstitch.updates("status")])',
          );
          fs.writeFileSync(root + '/restored.json', JSON.stringify(reply));
          app.exit(0);
          return;
        }
        const state = await win.webContents.executeJavaScript(
          next ? 'window.clockstitch.get()' : activateScript,
        );
        const file = root + (next ? '/reopened.json' : '/before.json');
        fs.writeFileSync(file, JSON.stringify({ version: app.getVersion(), state }));
        if (next) app.quit();
      } catch (e) {
        console.error(e);
        app.exit(1);
      }
    });
  });
}
if (process.platform !== 'darwin') throw Error('Build and run this test on macOS.');
await mkdir('.cache', { recursive: true });
const repo = process.cwd(),
  root = await mkdtemp(resolve('.cache/upgrade-check-'));
try {
  const result = join(root, 'reopened.json');
  const run = (name, ...args) => execFileSync(name, args, { stdio: 'inherit' });
  const keyFile = JSON.parse(await readFile('src/update-key.json', 'utf8'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const main = await readFile('build/main.cjs', 'utf8');
  const meta = JSON.parse(await readFile('build/package.json', 'utf8'));
  assert.ok(main.includes(keyFile.publicKeys[0]));
  await cp('build', join(root, 'build'), { recursive: true });
  await symlink(resolve('scripts'), join(root, 'scripts'), 'dir');
  process.chdir(root);
  const version = '99.0.1';
  async function build(next) {
    const target = next ? version : meta.version;
    await writeFile('build/package.json', JSON.stringify({ ...meta, version: target }));
    const observer =
      '(' +
      observe.toString() +
      ')(require("electron").app, require("node:fs"),' +
      [root, next, '(' + activate.toString() + ')()'].map((arg) => JSON.stringify(arg)).join(',') +
      ');';
    await writeFile('build/main.cjs', observer + main.replace(keyFile.publicKeys[0], pem));
    const path = await bundleApp('darwin', process.arch, resolve(next ? 'candidate' : 'installed'));
    const app = join(path, 'Clockstitch.app');
    run('codesign', '--force', '--deep', '--sign', '-', app);
    run('codesign', '--verify', '--strict', '--deep', app);
    return app;
  }
  const installed = await build(false),
    candidate = await build(true);
  await mkdir('volume');
  await rename(candidate, resolve('volume/Clockstitch.app'));
  // Keep the native tool's diagnosis in the job log if image creation fails.
  run('hdiutil', 'create', '-format', 'UDZO', '-srcfolder', resolve('volume'), resolve('Clockstitch.dmg'));
  const image = resolve('Clockstitch.dmg');
  const hash = createHash('sha256')
    .update(await readFile(image))
    .digest('hex');
  const payload = JSON.stringify({ version, mac: hash, windows: '0'.repeat(64) });
  const signed = (data) => sign(null, Buffer.from(data), privateKey).toString('base64');
  const issued = Date.now(),
    expires = issued + 86400000;
  const manifest = JSON.stringify({
    payload,
    signature: signed(payload),
    issued,
    expires,
    proof: signed(JSON.stringify([payload, issued, expires])),
  });
  await writeFile('manifest.json', manifest);
  const launch = (args) =>
    execFileSync(join(installed, 'Contents/MacOS/Clockstitch'), args, {
      stdio: 'inherit',
      timeout: 60000,
      killSignal: 'SIGKILL',
    });
  const staged = async () =>
    (await readdir(dirname(installed))).some((name) => name.startsWith('.clockstitch-update-'));
  const finished = async (file) => {
    for (let i = 0; i < 300 && (!existsSync(file) || (await staged())); i++) await wait(100);
    assert.ok(!(await staged()), 'The update helper left its staged app');
    run('codesign', '--verify', '--strict', '--deep', installed);
  };
  launch(['--reject-relaunch']);
  assert.ok(!(await staged()), 'Abandoned staged app');
  assert.deepEqual(await readdir(join(root, 'profile', 'Updates')), [], 'Abandoned download');
  // The first attempt installs a version that exits at startup. The helper must bring back
  // the previous app with the same timer, ready to accept a later update.
  await writeFile('fail-start', '');
  launch([]);
  await finished('restored.json');
  const [saved, status] = JSON.parse(await readFile('restored.json', 'utf8'));
  assert.equal(status.current, meta.version);
  assert.match(status.error, /did not start, so Clockstitch went back/);
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].end, null);
  console.log('Restored the previous version after a failed start');
  await rm('fail-start');
  launch([]);
  const before = JSON.parse(await readFile('before.json', 'utf8'));
  assert.equal(before.version, meta.version);
  assert.deepEqual(before.state.entries, saved.entries);
  assert.equal(before.state.entries[0].end, null);
  console.log('Clockstitch exited after one click');
  await finished(result);
  const reopened = JSON.parse(await readFile(result, 'utf8'));
  assert.equal(reopened.version, version);
  assert.deepEqual(reopened.state.entries, before.state.entries);
  assert.deepEqual(reopened.state.projects, before.state.projects);
  assert.equal(reopened.state.entries[0].end, null);
  console.log('Confirmed replacement, automatic relaunch, and same running timer on', reopened.version);
} finally {
  process.chdir(repo);
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}

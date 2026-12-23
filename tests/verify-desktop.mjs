import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  actionTimeout,
  captureFailureIn,
  clean,
  click,
  getState,
  launchElectron,
  tempHome,
} from './desktop-fixture.mjs';
import { signedOffers } from './update-fixture.mjs';

async function project(page, name, start = true) {
  await click(page, (await getState(page)).projects.length ? 'New project' : 'Create your first project');
  await page.getByLabel('Project name').fill(name);
  await page.getByLabel('Start timer now').setChecked(start);
  await click(page, 'Create project');
}

async function timers(page, snap) {
  await project(page, 'Studio');
  await page.getByRole('button', { name: 'Stop Studio' }).waitFor();
  await project(page, 'Research');
  await page.getByRole('dialog', { name: 'Time is still running' }).waitFor();
  assert.equal((await getState(page)).entries.length, 1);
  await snap('overlap-choice');
  await click(page, 'Run both');
  await page.getByRole('button', { name: 'Stop Research' }).waitFor();
  assert.equal((await getState(page)).entries.filter((e) => e.end === null).length, 2);
  await snap('parallel-timers');
  await click(page, 'Stop all');
  await click(page.getByRole('dialog'), 'Stop all');
  await page.getByRole('button', { name: 'Start Research' }).waitFor();
  const { entries } = await getState(page);
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.end !== null));
}

async function backups(page, snap) {
  await project(page, 'Studio');
  await page.getByRole('button', { name: 'Stop Studio' }).waitFor();
  const manage = async () => {
    await click(page, 'Settings');
    await click(page, 'Manage backups');
  };
  await manage();
  await click(page, 'Back up now');
  const restore = page.getByRole('button', { name: /^Restore Manual / });
  await restore.waitFor();
  await click(page, 'Timers');
  await project(page, 'New work', false);
  await page.getByRole('button', { name: 'Start New work' }).waitFor();
  await manage();
  await restore.click();
  await page.getByRole('dialog', { name: 'Restore this backup?' }).waitFor();
  await snap('restore-preview');
  await click(page, 'Restore backup');
  const success = page.getByText(/Backup restored\. Choose/);
  await success.waitFor();
  const restored = await getState(page);
  assert.deepEqual(
    restored.projects.map((p) => p.name),
    ['Studio'],
  );
  assert.ok(restored.entries[0].end !== null);
  await snap('safety-copy');
  await page.getByRole('button', { name: /^Restore Before restore / }).click();
  await click(page, 'Restore backup');
  await success.waitFor();
  assert.deepEqual(
    (await getState(page)).projects.map((p) => p.name),
    ['Studio', 'New work'],
  );
}

async function assistants(page, snap) {
  await click(page, 'Settings');
  await click(page, 'Integrations');
  await click(page, 'Connect an assistant');
  await page.getByLabel('Assistant', { exact: true }).selectOption('other');
  await page.getByLabel('Assistant name').fill('Studio helper');
  await click(page, 'Connect assistant');
  const permission = page.getByLabel('Permissions for Studio helper');
  assert.equal(await permission.inputValue(), 'ask');
  await permission.selectOption('routine');
  await page.getByRole('dialog', { name: 'Allow routine changes?' }).waitFor();
  assert.equal((await getState(page)).clients[0].access, 'ask');
  await snap('permission-confirmation');
  await click(page, 'Allow routine changes');
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.equal((await getState(page)).clients[0].access, 'routine');
  await page.getByTitle('Disconnect Studio helper').click();
  await click(page, 'Disconnect');
  await page.getByRole('button', { name: 'Connect an assistant' }).waitFor();
  assert.equal((await getState(page)).clients, undefined);
  await snap('disconnected');
}

async function updates(page, snap, app, { manifest, pastManifest, bytes }) {
  const respond = (offer) =>
    app.evaluate(
      (_, { offer, bytes }) => {
        globalThis.fetch = async (url) => new Response(url.endsWith('.json') ? offer : bytes);
      },
      { offer, bytes },
    );
  await respond(pastManifest);
  await click(page, 'Settings');
  await click(page, 'Check for updates');
  await page.getByText(/expired.*GitHub Releases/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Restart to update' }).count(), 0);
  await snap('expired-offer');
  await respond(manifest);
  // With automatic downloads off, a check only offers the new version.
  await page.getByRole('switch', { name: 'Download updates automatically' }).uncheck();
  await page.waitForFunction(async () => !(await window.clockstitch.setup()).device.autoDownload);
  await click(page, 'Check for updates');
  await page.getByText('Clockstitch 99.9.9 is available.').waitFor();
  await snap('available-offer');
  await click(page, 'Download update');
  await page
    .getByRole('region', { name: 'Clockstitch update' })
    .getByText('Clockstitch 99.9.9 is ready.')
    .waitFor();
  assert.equal(await page.evaluate(async () => (await window.clockstitch.updates('status')).stage), 'ready');
  await snap('verified-offer');
}

export async function verifyDesktop(feature, dir) {
  const home = await tempHome();
  let app;
  try {
    const offer = feature === 'updates' ? await signedOffers(home) : undefined;
    const profile = join(home, 'profile');
    const env = { ...process.env, CLOCKSTITCH_DATA_DIR: profile, CLOCKSTITCH_NO_UPDATE_CHECK: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await launchElectron({ args: [offer?.dir ?? '.'], env });
    const page = await app.firstWindow();
    page.setDefaultTimeout(actionTimeout);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('.td').waitFor();
    assert.equal(await page.evaluate(async () => (await window.clockstitch.setup()).path), profile);
    const snap = async (name) => {
      await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
    };
    await { timers, backups, assistants, updates }[feature](page, snap, app, offer);
    assert.deepEqual(errors, []);
  } catch (error) {
    await captureFailureIn(dir, 'verify-' + feature, app, error);
    throw error;
  } finally {
    await clean(home, app);
  }
}

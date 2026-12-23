import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deviceDefaults, loadDeviceSettings, saveDeviceSettings } from '../src/device-settings';

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-device-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'device-settings.json') };
}

test('a missing or corrupt preference file falls back to every default', (t) => {
  const { file } = folder(t);
  assert.deepEqual(loadDeviceSettings(file), {
    clock: 'system',
    onStart: 'ask',
    idleMinutes: 0,
    miniShortcut: null,
    autoDownload: true,
    currency: null,
  });
  for (const text of ['', '{"clock":"24"', 'null', '7', '"24"', '["24"]']) {
    writeFileSync(file, text);
    assert.deepEqual(loadDeviceSettings(file), deviceDefaults, text);
  }
});

test('unknown and invalid fields fall back individually', (t) => {
  const { file } = folder(t);
  writeFileSync(
    file,
    JSON.stringify({
      clock: '24',
      onStart: 'sometimes',
      idleMinutes: 7,
      miniShortcut: 'Alt+Space',
      autoDownload: 'yes',
      currency: 'EUR',
      later: true,
    }),
  );
  assert.deepEqual(loadDeviceSettings(file), {
    ...deviceDefaults,
    clock: '24',
    miniShortcut: 'Alt+Space',
    currency: 'EUR',
  });
});

test('a partial change is saved privately and keeps the other preferences', (t) => {
  const { dir, file } = folder(t);
  const first = saveDeviceSettings(file, deviceDefaults, { clock: '12', idleMinutes: 15 });
  const next = saveDeviceSettings(file, first, { clock: undefined, autoDownload: false });
  assert.deepEqual(next, { ...deviceDefaults, clock: '12', idleMinutes: 15, autoDownload: false });
  assert.deepEqual(loadDeviceSettings(file), next);
  assert.deepEqual(readdirSync(dir), ['device-settings.json']);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  rmSync(file);
  assert.equal(saveDeviceSettings(file, next, { clock: '12' }), next);
  assert.deepEqual(readdirSync(dir), []);
});

test('invalid changes are refused before anything is written', (t) => {
  const { dir, file } = folder(t);
  for (const patch of [
    null,
    'clock',
    [],
    { clock: 24 },
    { onStart: 'never' },
    { idleMinutes: 1 },
    { idleMinutes: '5' },
    { autoDownload: null },
    { currency: 'eur' },
    { currency: 'EURO' },
    { miniShortcut: '' },
    { miniShortcut: 'Alt+' },
    { miniShortcut: 'Alt + Space' },
    { miniShortcut: 'Alt+Space\n' },
    { miniShortcut: 'Alt+é' },
    { miniShortcut: 'A'.repeat(65) },
    { clock: '24', unknown: true },
  ])
    assert.throws(() => saveDeviceSettings(file, deviceDefaults, patch), /Invalid device setting/);
  assert.deepEqual(readdirSync(dir), []);
  for (const miniShortcut of ['F13', 'CommandOrControl+Shift+Space', 'Ctrl+Alt+.', 'Ctrl+Plus', null])
    assert.equal(
      saveDeviceSettings(file, { ...deviceDefaults, miniShortcut: 'F1' }, { miniShortcut }).miniShortcut,
      miniShortcut,
    );
});

test('a failed write keeps the previous file and leaves no temporary file', (t) => {
  const { dir, file } = folder(t);
  mkdirSync(file);
  writeFileSync(join(file, 'keep'), 'previous');
  assert.throws(() => saveDeviceSettings(file, deviceDefaults, { clock: '24' }));
  assert.deepEqual(readdirSync(dir), ['device-settings.json']);
  assert.equal(readFileSync(join(file, 'keep'), 'utf8'), 'previous');
});

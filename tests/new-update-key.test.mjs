import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkKeyPath, createUpdateKey, networkVolumes } from '../scripts/new-update-key.mjs';

const passphrase = 'only for this throwaway test key';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'clockstitch-new-key-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'source');
  const home = join(root, 'home');
  const safe = join(root, 'Keys');
  for (const dir of [join(repository, 'src'), home, safe]) mkdirSync(dir, { recursive: true });
  const keyFile = join(repository, 'src', 'update-key.json');
  const current = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  writeFileSync(keyFile, JSON.stringify({ publicKeys: [current] }, null, 2) + '\n');
  return { root, repository, home, safe, keyFile, current };
}

test('a new key is encrypted, private to its owner and trusted beside the current one', (t) => {
  const { safe, current, keyFile, ...location } = fixture(t);
  const target = join(safe, 'backup.pem');
  const { path, publicKey } = createUpdateKey(target, passphrase, { keyFile, ...location });
  const pem = readFileSync(path, 'utf8');
  assert.match(pem, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => createPrivateKey(pem));
  const saved = createPublicKey(createPrivateKey({ key: pem, passphrase }));
  assert.equal(saved.export({ type: 'spki', format: 'pem' }), publicKey);
  assert.deepEqual(JSON.parse(readFileSync(keyFile, 'utf8')), { publicKeys: [current, publicKey] });
  // An existing file is never replaced, and a refusal adds no second key.
  assert.throws(() => createUpdateKey(target, passphrase, { keyFile, ...location }), /already exists/);
  assert.equal(readFileSync(target, 'utf8'), pem);
  assert.equal(JSON.parse(readFileSync(keyFile, 'utf8')).publicKeys.length, 2);
});

test('a short passphrase or an unusable public key file leaves no private key', (t) => {
  const { safe, keyFile, ...location } = fixture(t);
  const target = join(safe, 'backup.pem');
  for (const weak of [undefined, '', 'x'.repeat(19)])
    assert.throws(() => createUpdateKey(target, weak, { keyFile, ...location }), /20 characters/);
  // A stale temporary file blocks the public key from being saved.
  writeFileSync(keyFile + '.partial', '');
  assert.throws(() => createUpdateKey(target, passphrase, { keyFile, ...location }), /EEXIST/);
  assert.deepEqual(readdirSync(safe), []);
});

test('keys stay out of repositories and synced, shared or network folders', (t) => {
  const { root, safe, repository, home } = fixture(t);
  const check = (path, options) => checkKeyPath(path, { repository, home, ...options });
  const folder = (...parts) => {
    const path = join(root, ...parts);
    mkdirSync(path, { recursive: true });
    return join(path, 'key.pem');
  };
  assert.ok(check(join(safe, 'key.pem')).endsWith(join('Keys', 'key.pem')));
  assert.throws(() => check(undefined), /Usage/);
  assert.throws(() => check(join(root, 'missing', 'key.pem')), /Create the folder/);
  assert.throws(() => check(folder('source', '.publisher')), /outside every Git repository/);
  mkdirSync(join(root, 'dotfiles', '.git'), { recursive: true });
  assert.throws(() => check(folder('dotfiles', 'nested')), /outside every Git repository/);
  symlinkSync(join(repository, 'src'), join(root, 'shortcut'), 'junction');
  assert.throws(() => check(join(root, 'shortcut', 'key.pem')), /outside every Git repository/);
  for (const name of [
    'Dropbox',
    'Dropbox (Personal)',
    'OneDrive - Example',
    'GoogleDrive-me',
    'Google Drive',
    'CloudStorage',
    'Mobile Documents',
  ])
    assert.throws(() => check(folder(name, 'Private')), /syncs/, name);
  assert.throws(() => check(folder('home', 'Public')), /shared or synced/);
  for (const name of ['Documents', 'Desktop']) {
    const path = folder('home', name, 'Keys');
    assert.throws(() => check(path, { platform: 'darwin' }), /shared or synced/);
    assert.ok(check(path, { platform: 'linux' }));
  }
  const mounts = networkVolumes(
    '/dev/disk3s1 on / (apfs, local)\n//me@server/share on /Volumes/My share (smbfs, nodev)\nmap on /home (autofs)',
  );
  assert.deepEqual(mounts, ['/Volumes/My share']);
  assert.ok(!existsSync(join(safe, 'key.pem')));
});

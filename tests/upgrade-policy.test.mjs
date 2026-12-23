import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import policy from '../scripts/update-policy.json' with { type: 'json' };
import { readManifest } from '../src/updates.ts';
import {
  supportedTags,
  updatableTags,
  sharedUpdateKeys,
  requireUpgradeTests,
  signedManifest,
} from '../scripts/upgrade-policy.mjs';

const tags = ['v0.5.0', 'v0.6.0', 'v0.6.1', 'v0.7.0', 'v0.10.0', 'v1.0.0'];
test('every stable Clockstitch tag must be tested, including future versions', () => {
  assert.deepEqual(supportedTags(['v0.4.0', 'v0.5.0-beta', 'notes', ...tags, 'v1.0.1-rc.1']), tags);
  assert.throws(() => supportedTags([]), /Missing release history/);
  assert.throws(() => supportedTags(['v0.5.0']), /v0.6.0/);
});

test('a user who skipped a key transition must be able to verify the release', () => {
  const key = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }) };
  };
  const old = key(),
    next = key();
  const seen = [];
  const common = sharedUpdateKeys([old.pem, next.pem], tags, (tag) => {
    seen.push(tag);
    return tag === 'v0.5.0' ? [old.pem] : [old.pem, next.pem];
  });
  assert.deepEqual(seen, tags);
  const release = { version: '1.1.0', windows: 'a'.repeat(64), mac: 'b'.repeat(64) };
  signedManifest(release, old.privateKey, common);
  assert.throws(() => signedManifest(release, next.privateKey, common), /not trusted/);
  assert.throws(() => sharedUpdateKeys([next.pem], tags, () => [old.pem]), /common update signer/);
  assert.throws(
    () => sharedUpdateKeys([old.pem, next.pem], tags, (tag) => (tag === 'v0.6.1' ? [next.pem] : [old.pem])),
    /v0.6.1/,
  );
});

test('a backup key can sign once every release from the reviewed minimum trusts it', () => {
  const key = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }) };
  };
  const old = key(),
    backup = key();
  const release = { version: '1.1.0', windows: 'a'.repeat(64), mac: 'b'.repeat(64) };
  const shipped = (tag) => (['v0.10.0', 'v1.0.0'].includes(tag) ? [old.pem, backup.pem] : [old.pem]);
  const signers = (keys, minimum) => sharedUpdateKeys(keys, tags, shipped, minimum);
  // Shipping the backup changes nothing while an older release is still supported.
  assert.deepEqual(signers([old.pem, backup.pem], '0.7.0'), [old.pem]);
  assert.throws(() => signers([backup.pem], '0.7.0'), /common update signer.*v0\.7\.0/);
  assert.deepEqual(signers([old.pem, backup.pem], '0.10.0'), [old.pem, backup.pem]);
  // Dropping a lost or stolen key leaves only the backup able to sign.
  const rotated = signers([backup.pem], '0.10.0');
  assert.throws(() => signedManifest(release, old.privateKey, rotated), /not trusted/);
  const offer = Buffer.from(JSON.stringify(signedManifest(release, backup.privateKey, rotated, 1000)));
  assert.equal(readManifest(offer, shipped('v0.10.0'), 1000).version, '1.1.0');
  assert.throws(() => readManifest(offer, shipped('v0.7.0'), 1000), /signature/);
  const stolen = Buffer.from(JSON.stringify(signedManifest(release, old.privateKey, [old.pem], 1000)));
  assert.throws(() => readManifest(stolen, [backup.pem], 1000), /signature/);
});

test('the minimum updatable version is a published release and never hides missing history', () => {
  assert.deepEqual(updatableTags(tags, '0.5.0'), tags);
  assert.deepEqual(updatableTags(tags, '0.7.0'), ['v0.7.0', 'v0.10.0', 'v1.0.0']);
  assert.deepEqual(updatableTags(tags, '1.0.0'), ['v1.0.0']);
  for (const minimum of ['0.4.0', '0.8.0', '2.0.0', 'v1.0.0', '', undefined])
    assert.throws(() => updatableTags(tags, minimum), /must be a published release/);
  assert.throws(() => updatableTags(['v1.0.0'], '1.0.0'), /Missing release history/);
  assert.deepEqual(Object.keys(policy), ['minimumVersion']);
  assert.match(policy.minimumVersion, /^\d+\.\d+\.\d+$/);
});

test('only tested upgrade paths qualify a push or a reusable release build', () => {
  for (const hosted of [true, false]) {
    const step = { name: 'Test direct upgrades', conclusion: 'success' };
    const job = { name: hosted ? 'desktop / quality' : 'quality', conclusion: 'success', steps: [step] };
    requireUpgradeTests([job], hosted);
    assert.throws(() => requireUpgradeTests([job], !hosted), /upgrade tests/);
    assert.throws(() => requireUpgradeTests([{ ...job, steps: [] }], hosted), /upgrade tests/);
    for (const conclusion of ['skipped', 'cancelled', 'failure', null]) {
      assert.throws(() => requireUpgradeTests([{ ...job, conclusion }], hosted), /upgrade tests/);
      assert.throws(
        () => requireUpgradeTests([{ ...job, steps: [{ ...step, conclusion }] }], hosted),
        /upgrade tests/,
      );
    }
  }
});

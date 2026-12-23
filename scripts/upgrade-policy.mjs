import { createPublicKey, sign, verify } from 'node:crypto';
import { latestVersion } from './release-policy.mjs';

// Clockstitch started at 0.5.0. Earlier Tandem tags use a separate profile.
export function supportedTags(tags) {
  const supported = tags.filter((tag) => {
    const version = latestVersion([tag]);
    return version && latestVersion([tag, 'v0.5.0']) === version;
  });
  for (const tag of ['v0.5.0', 'v0.6.0', 'v0.7.0']) {
    if (!supported.includes(tag)) throw Error('Missing release history for ' + tag + '. Fetch all tags.');
  }
  return supported;
}

function keyId(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 update key.');
  return key.export({ format: 'der', type: 'spki' }).toString('base64');
}

// Releases below the reviewed minimum in update-policy.json may lose automatic
// updates. Their databases must still upgrade directly, so supportedTags keeps them.
export function updatableTags(tags, minimum) {
  const supported = supportedTags(tags);
  const oldest = 'v' + minimum;
  if (!supported.includes(oldest))
    throw Error('The minimum updatable version must be a published release: ' + minimum);
  return supported.filter((tag) => latestVersion([tag, oldest]) === tag.slice(1));
}

// Shipped updaters accept one signature. Every client from the minimum version on
// must already trust the same signer, even if it missed the release that introduced a new key.
export function sharedUpdateKeys(current, tags, readKeys, minimum = '0.5.0') {
  let keys = current.map(keyId);
  for (const tag of updatableTags(tags, minimum)) {
    const trusted = readKeys(tag).map(keyId);
    keys = keys.filter((key) => trusted.includes(key));
    if (!keys.length) throw Error('No common update signer for all supported releases including ' + tag);
  }
  return current.filter((key) => keys.includes(keyId(key)));
}

export function signedManifest({ version, windows, mac }, key, signers, issued = Date.now()) {
  const payload = JSON.stringify({ version, windows, mac });
  const signature = sign(null, Buffer.from(payload), key).toString('base64');
  if (!signers.some((pub) => verify(null, Buffer.from(payload), pub, Buffer.from(signature, 'base64'))))
    throw Error('The signing key is not trusted by every supported Clockstitch version.');
  // Bind the verified installer hashes to a signed validity window.
  const expires = issued + 90 * 86400000;
  const proof = sign(null, Buffer.from(JSON.stringify([payload, issued, expires])), key).toString('base64');
  return { payload, signature, issued, expires, proof };
}

export function requireUpgradeTests(jobs, hosted) {
  const name = hosted ? 'desktop / quality' : 'quality';
  const quality = jobs.find((job) => job.name === name && job.conclusion === 'success');
  if (!quality?.steps?.some((step) => step.name === 'Test direct upgrades' && step.conclusion === 'success'))
    throw Error('Missing successful direct upgrade tests for this release.');
}

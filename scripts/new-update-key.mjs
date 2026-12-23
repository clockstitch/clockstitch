// The release owner runs this on their own computer to create an update signing key.
// It never prints the private key or accepts a passphrase from arguments or the environment.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const synced =
  /^(Mobile Documents|CloudStorage|iCloud ?Drive|Dropbox|OneDrive|Google ?Drive|My Drive|Box( Sync)?|pCloud ?Drive|MEGA|Nextcloud|ownCloud|Proton ?Drive|Sync(thing)?|Creative Cloud Files)( .*|[-(].*)?$/i;

// Only network volumes from the system's own mount table, in the form "source on /path (type, options)".
export function networkVolumes(table) {
  return table
    .split('\n')
    .map((line) => /^.* on (\/.*) \((?:smbfs|nfs|afpfs|webdav|ftp|macfuse|osxfuse)\b/.exec(line)?.[1])
    .filter(Boolean);
}

const within = (path, folder) => (path + sep).toLowerCase().startsWith(folder.toLowerCase() + sep);

export function checkKeyPath(
  target,
  { repository = root, home = homedir(), platform = process.platform, mounts = [] } = {},
) {
  if (!target) throw Error('Usage: npm run release:new-key -- <new file outside the repository>');
  const wanted = resolve(target);
  let folder;
  try {
    // Follow links, so a shortcut into the repository or a synced folder is still refused.
    folder = realpathSync(dirname(wanted));
  } catch {
    throw Error('Create the folder for the key first: ' + dirname(wanted));
  }
  for (let path = folder; ; path = dirname(path)) {
    if (path === realpathSync(repository) || existsSync(join(path, '.git')))
      throw Error('Keep the private key outside every Git repository. This is inside ' + path);
    if (path === dirname(path)) break;
  }
  if (folder.split(/[\\/]/).some((part) => synced.test(part)))
    throw Error(
      'This folder looks like it syncs to a cloud service. Choose a private local folder or drive.',
    );
  const base = existsSync(home) ? realpathSync(home) : home;
  const shared = [
    join(base, 'Public'),
    ...(platform === 'darwin'
      ? // iCloud can sync Desktop and Documents without changing their paths.
        ['/Users/Shared', join(base, 'Desktop'), join(base, 'Documents'), ...mounts]
      : []),
  ];
  if (/^[\\/]{2}/.test(folder) || shared.some((path) => within(folder, path)))
    throw Error('This folder may be shared or synced. Choose a private local folder or drive.');
  return join(folder, basename(wanted));
}

function saveNew(path, text) {
  const file = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export function createUpdateKey(
  target,
  passphrase,
  { keyFile = join(root, 'src', 'update-key.json'), ...location } = {},
) {
  const path = checkKeyPath(target, location);
  // PKCS#8 encryption uses few key derivation rounds, so the passphrase has to be long.
  if (typeof passphrase !== 'string' || passphrase.length < 20)
    throw Error('Use a passphrase of at least 20 characters.');
  const trusted = JSON.parse(readFileSync(keyFile, 'utf8'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  try {
    saveNew(path, privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }));
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error('That file already exists. Choose a new name. Never overwrite a signing key.', {
        cause: error,
      });
    throw error;
  }
  const temporary = keyFile + '.partial';
  try {
    // Read the saved file back before any release can depend on this key.
    const saved = createPrivateKey({ key: readFileSync(path), passphrase });
    const sample = Buffer.from('Clockstitch update key');
    if (!verify(null, sample, createPublicKey(pem), sign(null, sample, saved)))
      throw Error('The saved key does not match its public key.');
    saveNew(
      temporary,
      JSON.stringify({ ...trusted, publicKeys: [...trusted.publicKeys, pem] }, null, 2) + '\n',
    );
    renameSync(temporary, keyFile);
  } catch (error) {
    // Nothing trusts this new key yet, so leave no unexplained private key behind.
    unlinkSync(path);
    throw error;
  }
  return { path, publicKey: pem };
}

async function ask(question) {
  const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
  const prompt = createInterface({ input: process.stdin, output: hidden, terminal: true });
  prompt.on('SIGINT', () => process.exit(130));
  process.stdout.write(question);
  try {
    return await prompt.question('');
  } finally {
    prompt.close();
    process.stdout.write('\n');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const mounts =
    process.platform === 'darwin' ? networkVolumes(execFileSync('/sbin/mount', { encoding: 'utf8' })) : [];
  try {
    if (process.argv.length > 3) throw Error('Pass only the path for the new private key.');
    checkKeyPath(process.argv[2], { mounts });
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw Error('Run this in a terminal so you can type the passphrase privately.');
    const passphrase = await ask('New passphrase (at least 20 characters, not shown): ');
    if ((await ask('Repeat the passphrase: ')) !== passphrase) throw Error('The passphrases do not match.');
    const { path, publicKey } = createUpdateKey(process.argv[2], passphrase, { mounts });
    console.log(
      [
        'Saved the encrypted private key to ' + path,
        'Added its public key to src/update-key.json:',
        publicKey,
        'Keep the file offline, with a second copy on another device, and store the passphrase separately.',
        'Commit src/update-key.json. Keep signing with the current key until every release from the minimum',
        'in scripts/update-policy.json trusts the new one. See "Signing and key rotation" in RELEASING.md.',
      ].join('\n'),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A copied chat message selects a profile on this computer. Never include the
// underlying connection credential in that message, the skill or shell arguments.
export function profileId(code: string) {
  return createHash('sha256')
    .update('clockstitch-helper-v1:' + code)
    .digest('hex')
    .slice(0, 32);
}
function file(id: string) {
  return 'helper-' + id + '.key';
}

// A Claude Desktop extension that refers to the profile, never the credential.
export const bundleFile = (id: string) => 'helper-' + id + '.mcpb';

export function saveProfile(dir: string, code: string) {
  const temp = join(dir, 'helper-' + randomUUID() + '.tmp');
  writeFileSync(temp, code, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(temp, join(dir, file(profileId(code))));
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
export function readProfile(dir: string, id: string) {
  if (/^[a-f0-9]{32}$/.test(id)) {
    try {
      const code = readFileSync(join(dir, file(id)), 'utf8');
      if (/^[a-f0-9]{64}$/.test(code) && profileId(code) === id) return code;
    } catch {
      // A missing profile must never fall back to unnamed access.
    }
  }
  throw Error('Missing or revoked profile. Copy fresh instructions in Clockstitch.');
}
export function pruneProfiles(dir: string, active: string[]) {
  const keep = new Set(active.flatMap((code) => [file(profileId(code)), bundleFile(profileId(code))]));
  for (const name of readdirSync(dir)) {
    if (/^helper-(?:[0-9a-f]{32}\.(?:key|mcpb|tmp)|[0-9a-f-]{36}\.tmp)$/.test(name) && !keep.has(name))
      unlinkSync(join(dir, name));
  }
}

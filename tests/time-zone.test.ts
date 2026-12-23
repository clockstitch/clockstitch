import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a time zone change reaches the main thread and the backup worker while both run', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-zone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'tests/time-zone-child.mjs', dir], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'America/Los_Angeles' },
    timeout: 20000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

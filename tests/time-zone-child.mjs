// Runs in its own process, because the time zone belongs to a whole process.
// Setting TZ stands in for changing the zone in the system settings.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import { BackupClient } from '../src/backup-client.ts';
import { dayStart } from '../src/model.ts';
import { databasePath } from '../src/profile.ts';
import { Tracker } from '../src/store.ts';
import { timeZoneWatcher } from '../src/time-zone.ts';

const [dir] = process.argv.slice(2);
const store = new Tracker(databasePath(dir));
const client = new BackupClient(dir, join(import.meta.dirname, 'backup-worker.mjs'));
store.commit({ kind: 'create', name: 'A', color: 0, icon: 0, start: false });
// 20:00 to 21:00 on June 9 in Los Angeles, already June 10 in Tokyo.
const start = Date.UTC(2026, 5, 10, 3);
store.commit({ kind: 'save', projectId: 1, start, end: start + 3600000, note: '' });
const from = async () =>
  (await client.run({ kind: 'billing-report', query: { day: start, period: 'day' } })).report.from;

const california = Date.UTC(2026, 5, 9, 7);
const tokyo = Date.UTC(2026, 5, 9, 15);
assert.equal(dayStart(start), california);
assert.equal(await from(), california);

let changes = 0;
const check = timeZoneWatcher(() => {
  changes++;
  client.refreshTimeZone();
});
check();
assert.equal(changes, 0);
// A check clears the cached zone. The next use of Date reads it again.
assert.equal(dayStart(start), california);

// Another thread changes the zone, so nothing tells this thread or the
// backup worker. Chromium does the same to the main process of the app.
const other = new Worker("process.env.TZ = 'Asia/Tokyo'", { eval: true, env: SHARE_ENV });
await once(other, 'exit');
assert.equal(dayStart(start), california, 'Date keeps the first zone on its own');
assert.equal(await from(), california, 'So does the worker');
check();
assert.equal(changes, 1);
assert.equal(dayStart(start), tokyo);
assert.equal(await from(), tokyo);
check();
assert.equal(changes, 1);

// A chosen zone survives the check, and an unset one stays unset.
assert.equal(process.env.TZ, 'Asia/Tokyo');
delete process.env.TZ;
check();
assert.equal('TZ' in process.env, false);
await client.run({ kind: 'close' });
store.close();

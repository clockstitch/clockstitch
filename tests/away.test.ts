import test from 'node:test';
import assert from 'node:assert/strict';
import { awayHandler } from '../src/away';

test('background wakes preserve the whole locked interval until both states clear', async () => {
  let now = 0;
  const prompts: number[] = [];
  const event = awayHandler(
    async (since) => {
      prompts.push(since);
    },
    () => now,
  );
  await event('resume');
  await event('lock-screen');
  now += 10 * 60000;
  await event('suspend');
  now += 20 * 60000;
  await event('resume');
  await event('resume');
  assert.deepEqual(prompts, []);
  await event('unlock-screen');
  await event('unlock-screen');
  assert.deepEqual(prompts, [0]);
  await event('suspend');
  await event('lock-screen');
  now += 31 * 60000;
  await event('unlock-screen');
  assert.deepEqual(prompts, [0]);
  await event('resume');
  assert.deepEqual(prompts, [0, 30 * 60000]);
});

test('short sleeps and reentrant prompts are suppressed, including after dialog failure', async () => {
  let now = 0,
    count = 0;
  let release!: () => void;
  const event = awayHandler(
    async () => {
      count++;
      if (count === 1)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      else if (count === 2) throw Error('dialog closed');
    },
    () => now,
  );
  await event('suspend');
  now += 100;
  await event('resume');
  assert.equal(count, 0);
  const cycle = async () => {
    await event('lock-screen');
    now += 31 * 60000;
    await event('unlock-screen');
  };
  const first = cycle();
  await Promise.resolve();
  await cycle();
  assert.equal(count, 1);
  release();
  await first;
  await assert.rejects(cycle(), /dialog closed/);
  await cycle();
  assert.equal(count, 3);
});

test('the system clock triggers review at exactly thirty minutes away', async (t) => {
  const threshold = 30 * 60000;
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const prompts: number[] = [];
  const event = awayHandler(async (since) => {
    prompts.push(since);
  });
  await event('suspend');
  t.mock.timers.tick(threshold - 1);
  await event('resume');
  assert.deepEqual(prompts, []);
  const lockedAt = Date.now();
  await event('lock-screen');
  t.mock.timers.tick(threshold);
  await event('unlock-screen');
  assert.deepEqual(prompts, [lockedAt]);
});

test('idle time shares one start and one prompt with sleep and a locked screen', async () => {
  let now = 0;
  const minute = 60000;
  const prompts: [number, number][] = [];
  const event = awayHandler(
    async (since, until) => {
      prompts.push([since, until]);
    },
    () => now,
    () => 10 * minute,
  );
  // Polling reports the last input, then the check just before the return.
  now = 11 * minute;
  await event('idle', minute);
  now = 14 * minute;
  await event('active', 13 * minute);
  assert.deepEqual(prompts, [[minute, 13 * minute]]);

  // The screen locks and the computer sleeps while the user is already idle.
  now = 40 * minute;
  await event('idle', 30 * minute);
  await event('lock-screen');
  await event('suspend');
  now = 60 * minute;
  await event('resume');
  await event('active');
  assert.equal(prompts.length, 1, 'Still locked');
  await event('unlock-screen');
  assert.deepEqual(prompts[1], [30 * minute, 60 * minute]);

  // Waking does not always reset the idle time. Never ask about that part again.
  now = 61 * minute;
  await event('idle', 30 * minute);
  now = 65 * minute;
  await event('active');
  assert.equal(prompts.length, 2);
  await event('idle', 62 * minute);
  now = 80 * minute;
  await event('unlock-screen');
  await event('active');
  assert.deepEqual(prompts[2], [65 * minute, 80 * minute]);
  assert.equal(prompts.length, 3);

  now = 10 * minute;
  await event('lock-screen');
  now = 30 * minute;
  await event('unlock-screen');
  assert.deepEqual(prompts[3], [10 * minute, 30 * minute], 'The clock was set back');
});

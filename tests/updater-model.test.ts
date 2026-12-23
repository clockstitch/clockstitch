import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Updates } from '../src/updates';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const files = { mac: 'Clockstitch.dmg', windows: 'Clockstitch-Setup.exe' };
const payload = JSON.stringify({ version: '2.0.0', mac: hash(files.mac), windows: hash(files.windows) });
const signed = (value: string) => sign(null, Buffer.from(value), privateKey).toString('base64');
function manifest(expires: number) {
  return Buffer.from(
    JSON.stringify({
      payload,
      signature: signed(payload),
      issued: 0,
      expires,
      proof: signed(JSON.stringify([payload, 0, expires])),
    }),
  );
}

// A partial file never authorizes installation. A completed download remains
// eligible only until its signed expiry, and only while its bytes still match.
// The final fresh offer must recover from every failure without a second launch.
for (const platform of ['mac', 'windows'] as const) {
  for (const reopen of [false, true]) {
    for (const fault of [
      'expired offer',
      'expired in transit',
      'expired at restart',
      'altered cache',
      'relaunch refused',
    ] as const) {
      test(`${platform} interrupted download, ${fault}, recovery (reopen ${reopen})`, async (t) => {
        const cache = mkdtempSync(join(tmpdir(), 'clockstitch-update-model-'));
        t.after(() => rmSync(cache, { recursive: true, force: true }));
        const file = files[platform];
        const path = join(cache, file);
        let now = 1;
        let expires = 1000;
        let transfers = 0;
        const attempts: { file: string; version: string; expires: number; bytes: string }[] = [];
        const phases: string[] = [];
        const open = () =>
          new Updates({
            windows: platform === 'windows',
            current: '1.0.0',
            publicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
            clock: () => now,
            cache,
            change: (state) => phases.push(state.stage),
            download: async (url, _limit, consume) => {
              if (url.endsWith('.json')) return consume(manifest(expires));
              transfers++;
              assert.ok(url.endsWith('/v2.0.0/' + file));
              await consume(Buffer.from(file.slice(0, 4)), file.length);
              if (transfers === 1) throw Error('Download timed out');
              if (transfers === 2 && fault === 'expired in transit') now = expires;
              await consume(Buffer.from(file.slice(4)), file.length);
            },
            install: async (file, version, expires) => {
              attempts.push({ file, version, expires, bytes: readFileSync(file, 'utf8') });
              if (fault === 'relaunch refused' && attempts.length === 1) throw Error('Unable to relaunch');
            },
          });
        let client = open();
        const check = () => client.run('check');
        const install = () => client.run('install');
        assert.match((await check()).error!, /timed out/);
        assert.deepEqual(readdirSync(cache), []);
        assert.equal((await install()).stage, 'error');
        assert.deepEqual(attempts, []);
        if (reopen) {
          // Also exercise a crash that left bytes behind before cleanup.
          writeFileSync(path + '.partial', 'orphan');
          client = open();
          assert.equal((await install()).stage, 'idle');
        }
        if (fault === 'expired offer') now = expires;
        const early = fault === 'expired offer' || fault === 'expired in transit';
        const decision = await check();
        assert.equal(decision.stage, early ? 'error' : 'ready');
        assert.equal(transfers, fault === 'expired offer' ? 1 : 2);
        if (!early) {
          assert.deepEqual(readdirSync(cache), [file]);
          assert.equal(readFileSync(path, 'utf8'), file);
          if (fault === 'altered cache') writeFileSync(path, 'X' + file.slice(1));
          if (fault === 'expired at restart') now = expires;
        }
        const failed = await install();
        assert.equal(failed.stage, 'error');
        assert.match(
          failed.error!,
          fault.startsWith('expired')
            ? /expired/
            : fault === 'altered cache'
              ? /Checksum mismatch/
              : /unchanged/,
        );
        assert.deepEqual(readdirSync(cache), []);
        assert.deepEqual(await install(), failed);
        const attempt = { file: path, version: '2.0.0', expires, bytes: file };
        const expected = fault === 'relaunch refused' ? [attempt] : [];
        assert.deepEqual(attempts, expected);
        assert.ok(!phases.includes('restarting'));

        expires += 1000;
        if (reopen) client = open();
        assert.equal((await check()).stage, 'ready');
        const launch = install();
        assert.equal((await install()).stage, 'installing');
        assert.equal((await launch).stage, 'restarting');
        assert.equal((await check()).stage, 'restarting');
        assert.deepEqual(attempts, [...expected, { ...attempt, expires }]);
        assert.equal(phases.filter((stage) => stage === 'restarting').length, 1);
      });
    }
  }
}

// One client, with releases that can be published, pulled or replayed at will.
function channel(t: test.TestContext, current: string) {
  const root = mkdtempSync(join(tmpdir(), 'clockstitch-update-channel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = { latest: '', online: true, auto: true, transfers: [] as string[], stages: [] as string[] };
  const open = (version = current) =>
    new Updates({
      windows: false,
      current: version,
      publicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
      clock: () => 1,
      cache: join(root, 'Updates'),
      floorFile: join(root, 'update-floor.json'),
      autoDownload: () => state.auto,
      change: ({ stage }) => state.stages.push(stage),
      install: async () => {},
      download: async (url, _limit, consume) => {
        if (!state.online) throw Error('Download unavailable.');
        if (!url.endsWith('.json')) {
          const tag = url.split('/').at(-2)!;
          state.transfers.push(tag);
          return consume(Buffer.from('installer ' + tag));
        }
        const payload = JSON.stringify({
          version: state.latest,
          mac: hash('installer v' + state.latest),
          windows: hash(''),
        });
        const proof = signed(JSON.stringify([payload, 0, 1000]));
        const offer = { payload, signature: signed(payload), issued: 0, expires: 1000, proof };
        await consume(Buffer.from(JSON.stringify(offer)));
      },
    });
  return { state, open };
}

test('a withdrawn release is explained, never rolled back and replaced by the next version', async (t) => {
  const { state, open } = channel(t, '0.10.0');
  state.auto = false;
  let client = open();
  state.latest = '0.12.0';
  assert.equal((await client.run('check')).stage, 'available');
  state.auto = true;
  // Seeing 0.12.0 is enough to refuse 0.11.0, before and after reopening the app.
  state.latest = '0.11.0';
  for (const action of ['check', 'download'] as const) {
    const status = await client.run(action);
    assert.deepEqual(status, {
      current: '0.10.0',
      latest: undefined,
      stage: 'withdrawn',
      notice:
        'Clockstitch 0.12.0 is no longer the latest release. Your version stays in place until a newer one is published. To use 0.11.0 now, open GitHub Releases.',
      manualDownload: true,
    });
    assert.equal((await client.run('install')).stage, 'withdrawn');
    client = open();
  }
  assert.deepEqual(state.transfers, []);
  // "Latest" can also return to the installed version or below it.
  for (const installed of ['0.11.0', '0.11.1']) {
    const status = await open(installed).run('check');
    assert.equal(status.stage, 'withdrawn');
    assert.match(status.notice!, /0\.12\.0 is no longer the latest release\. Keep using your version/);
    assert.equal(status.manualDownload, undefined);
  }
  state.latest = '0.12.1';
  assert.equal((await client.run('check')).stage, 'ready');
  assert.deepEqual(state.transfers, ['v0.12.1']);
  // Someone who already installed the withdrawn version sees nothing unusual.
  state.latest = '0.11.0';
  assert.equal((await open('0.12.1').run('check')).stage, 'current');
});

test('an older offer keeps a finished newer download but does not repeat a failed one', async (t) => {
  const { state, open } = channel(t, '0.10.0');
  const client = open();
  state.latest = '0.12.0';
  assert.equal((await client.run('check')).stage, 'ready');
  state.latest = '0.11.0';
  const kept = await client.run('check');
  assert.deepEqual([kept.stage, kept.latest], ['ready', '0.12.0']);
  assert.equal((await open().run('check')).stage, 'withdrawn');
  // The other client removed the shared cache, so the retained offer has no file.
  assert.equal((await client.run('check')).stage, 'withdrawn');
  assert.deepEqual(state.transfers, ['v0.12.0']);
});

test('with automatic downloads off, only an explicit download transfers an installer', async (t) => {
  const { state, open } = channel(t, '1.0.0');
  state.auto = false;
  state.latest = '1.1.0';
  let client = open();
  for (let i = 0; i < 2; i++) {
    const offer = await client.run('check');
    assert.deepEqual([offer.stage, offer.latest], ['available', '1.1.0']);
  }
  assert.ok(!state.stages.includes('downloading'));
  assert.equal((await client.run('install')).stage, 'available');
  // A routine offline check keeps the offer. A failed download says so.
  state.online = false;
  assert.equal((await client.run('check')).stage, 'available');
  assert.equal((await client.run('download')).stage, 'error');
  state.online = true;
  assert.deepEqual(state.transfers, []);
  // The download starts from the newest offer, not the one on screen.
  state.latest = '1.2.0';
  const ready = await client.run('download');
  assert.deepEqual([ready.stage, ready.latest], ['ready', '1.2.0']);
  assert.deepEqual(state.transfers, ['v1.2.0']);
  // A finished download stays ready, including after reopening.
  assert.equal((await client.run('check')).stage, 'ready');
  client = open();
  assert.equal((await client.run('check')).stage, 'ready');
  assert.equal(state.transfers.length, 1);
  // Changing the setting applies to the next check.
  state.latest = '1.3.0';
  assert.equal((await client.run('check')).stage, 'available');
  state.auto = true;
  assert.equal((await client.run('check')).stage, 'ready');
  assert.deepEqual(state.transfers, ['v1.2.0', 'v1.3.0']);
});

test('a restored version explains why the update did not stay', () => {
  const options = {
    current: '1.0.0',
    restartFailed: true,
    publicKeys: [],
    cache: '',
    windows: false,
    change: () => {},
    install: async () => assert.fail(),
  };
  assert.match(new Updates(options).status().error!, /connector sessions/);
  const { stage, error, manualDownload } = new Updates({ ...options, restored: true }).status();
  assert.deepEqual([stage, manualDownload], ['error', true]);
  assert.match(error!, /did not start, so Clockstitch went back/);
});

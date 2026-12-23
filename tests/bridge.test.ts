import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, Server, Socket } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { LocalBridge } from '../src/bridge';
import { Tracker } from '../src/store';
import { Service } from '../src/service';
import { parseCommand, validAddress } from '../src/commands';
import { sanitizeLabel } from '../src/model';

test('CLI validates addresses and exact arguments before connecting', async () => {
  const suffix = 'a'.repeat(36);
  assert.ok(validAddress('/tmp/clockstitch-' + suffix + '.sock'));
  assert.ok(validAddress('\\\\.\\pipe\\Clockstitch-' + suffix));
  for (const addr of [
    true,
    'a.sock',
    '/tmp/foo',
    '/tmp/clockstitch-' + suffix + '.sock.extra',
    '/tmp/clockstitch-' + suffix.slice(2) + '.sock',
  ])
    assert.equal(validAddress(addr), false);
  assert.deepEqual(await parseCommand(['create', 'Project A']), { op: 'create', name: 'Project A' });
  assert.deepEqual(await parseCommand(['start', '42']), { op: 'start', id: 42 });
  assert.deepEqual(await parseCommand(['report', 'week']), { op: 'report', period: 'week' });
  assert.deepEqual(await parseCommand(['report', 'month']), { op: 'report', period: 'month' });
  assert.deepEqual(await parseCommand(['report', '2026-03-01', '2026-03-31']), {
    op: 'report',
    from: '2026-03-01',
    to: '2026-03-31',
  });
  assert.deepEqual(await parseCommand(['budgets']), { op: 'budgets' });
  assert.deepEqual(await parseCommand(['stop', '2', '--note', ' Fixed login ']), {
    op: 'stop',
    id: 2,
    note: 'Fixed login',
  });
  assert.deepEqual(
    await parseCommand(['add', '1', '2026-03-02', '30', 'request-1', '--note', 'Fixed login']),
    { op: 'add', id: 1, date: '2026-03-02', minutes: 30, requestId: 'request-1', note: 'Fixed login' },
  );
  assert.deepEqual(await parseCommand(['export']), { op: 'export' });
  assert.equal(await parseCommand(['mcp']), 'mcp');
  for (const args of [
    ['start', '01'],
    ['start', '1e3'],
    ['stop', '0'],
    ['import', 'file'],
    ['mcp', 'extra'],
    ['report', 'year'],
    ['report', '2026-03-01'],
    ['budgets', 'week'],
  ])
    await assert.rejects(parseCommand(args), /Usage/);
  await assert.rejects(parseCommand(['start', '1', 'extra']), /Unexpected arguments/);
  // A second value is never mistaken for a note.
  await assert.rejects(parseCommand(['stop', '1', '2']), /Unexpected arguments/);
  for (const args of [
    ['stop', '1', '--note'],
    ['stop', '1', '--note', 'Fixed', 'login'],
    ['start', '1', '--note', 'Fixed login', 'extra'],
    ['delete', '1', '--note', 'Fixed login'],
  ])
    await assert.rejects(parseCommand(args), /Put --note/);
  await assert.rejects(parseCommand(['stop', '1', '--note', 'a'.repeat(501)]), /Too big/);
  await assert.rejects(parseCommand(['report', '2026-03-01', '2026-02-30']), /Invalid/);
  await assert.rejects(parseCommand(['create', 'hello\nworld']), /Invalid input/);
  for (const badName of ['\u200B', 'Billing\u200B', 'Demo\u202E', 'Line1\u2028Line2', 'Line1\u2029Line2'])
    await assert.rejects(parseCommand(['create', badName]), /Invalid input/);
  assert.equal(sanitizeLabel('Billing\u202E\u200B\u2028Demo'), 'Billing Demo');
  await assert.rejects(parseCommand(['create', 'Project A', 'extra']), /Unexpected arguments/);
});

test(
  'Local bridge rejects unauthorized, malformed, oversized and idle messages and aborts disconnected approval',
  { timeout: 16000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-socket-'));
    const db = new Tracker(':memory:');
    db.apply({ kind: 'connect', name: 'Test' });
    const svc = new Service(db, () => {});
    const errors: Error[] = [];
    const bridge = new LocalBridge(dir, svc, (e) => errors.push(e));
    t.after(() => {
      bridge.stop();
      svc.close();
      rmSync(dir, { recursive: true, force: true });
    });
    bridge.sync(true);
    bridge.sync(true);
    const path = join(dir, 'local-access.json');
    for (let i = 0; i < 200 && !existsSync(path); i++) await wait(10);
    const { address, token } = JSON.parse(readFileSync(path, 'utf8'));
    const message = {
      token,
      source: 'Local MCP',
      input: { op: 'status' },
      connection: svc.connectionCode(1),
    };
    async function send(text: string) {
      const socket = createConnection(address);
      const done = once(socket, 'close');
      let data = '';
      socket.on('data', (b) => (data += b));
      if (text) socket.write(text);
      await done;
      return data ? JSON.parse(data) : null;
    }
    const idle = send('');
    t.mock.method(svc, 'tool', async () => Promise.reject('internal detail'), { times: 1 });
    assert.deepEqual(await send(JSON.stringify(message) + '\n'), { error: 'Invalid request' });
    for (const bad of [
      { token: undefined },
      { token: '0'.repeat(64) },
      { token: 'ø'.repeat(64) },
      { source: 'other' },
    ])
      assert.match((await send(JSON.stringify({ ...message, ...bad }) + '\n')).error, /Unauthorized/);
    assert.match((await send(JSON.stringify(message) + '\n{}\n')).error, /trailing/);
    assert.ok((await send('{bad\n')).error);
    for (const source of ['Local MCP', 'Desktop helper']) {
      const unpaired = await send(JSON.stringify({ ...message, connection: undefined, source }) + '\n');
      assert.match(unpaired.error, /Connect an assistant/);
      assert.equal(unpaired.result, undefined);
    }
    assert.deepEqual((await send(JSON.stringify(message) + '\n')).result, { running: [] });
    for (const op of ['import', 'export'])
      assert.match((await send(JSON.stringify({ ...message, input: { op } }) + '\n')).error, /unavailable/);
    for (const payload of ['x'.repeat(4097), 'ø'.repeat(2100)]) {
      const start = performance.now();
      assert.equal(await send(payload), null);
      assert.ok(performance.now() - start < 1000, 'Oversized input must close before the idle timeout');
    }
    const socket = createConnection(address);
    socket.write(JSON.stringify({ ...message, input: { op: 'create', name: 'Discard' } }) + '\n');
    for (let i = 0; i < 200 && !svc.snapshot().pending; i++) await wait(10);
    assert.equal(svc.snapshot().pending?.op, 'create');
    socket.destroy();
    for (let i = 0; i < 200 && svc.snapshot().pending; i++) await wait(10);
    assert.equal(svc.snapshot().pending, null);
    assert.equal(svc.snapshot().projects.length, 0);
    assert.equal(await idle, null);
    bridge.sync(false);
    assert.equal(existsSync(path), false);
    assert.deepEqual(errors, []);
  },
);
test('an interrupted message and a late listen callback cannot revive a disabled bridge', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-listen-'));
  const service = new Service(new Tracker(':memory:'), () => {});
  const errors: Error[] = [];
  const bridge = new LocalBridge(dir, service, (error) => errors.push(error));
  const socket = new Socket();
  t.after(() => {
    socket.destroy();
    bridge.stop();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Control the order of listen, disconnect and shutdown without a timing race.
  const listen = t.mock.method(
    Server.prototype,
    'listen',
    function (this: Server, _path: string, ready: () => void) {
      return this.once('listening', ready);
    },
  );
  const tool = t.mock.method(service, 'tool');
  bridge.sync(true);
  const server = listen.mock.calls[0].result!;
  assert.equal(server.maxConnections, 32);
  server.emit('connection', socket);
  socket.emit('data', '{"token":');
  assert.equal(socket.destroyed, false);
  socket.emit('error', Error('connection reset'));
  assert.equal(socket.destroyed, true);
  assert.equal(tool.mock.callCount(), 0);
  bridge.sync(false);
  server.emit('listening');
  server.emit('error', Error('late failure'));
  const descriptor = join(dir, 'local-access.json');
  assert.equal(existsSync(descriptor), false);

  // A Windows pipe has no filesystem permissions to change.
  const pipe = new LocalBridge(dir, service, (error) => errors.push(error), 'win32');
  t.after(() => pipe.stop());
  pipe.sync(true);
  listen.mock.calls[1].result!.emit('listening');
  const { address } = JSON.parse(readFileSync(descriptor, 'utf8'));
  assert.ok(validAddress(address) && address.includes('pipe'));
  pipe.stop();
  assert.equal(existsSync(descriptor), false);
  assert.deepEqual(errors, []);
});

test('Bridge reports an unavailable descriptor directory and cleans up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-descriptor-'));
  const service = new Service(new Tracker(':memory:'), () => {});
  let report!: (e: Error) => void;
  const result = {
    promise: new Promise<Error>((resolve) => {
      report = resolve;
    }),
  };
  const bridge = new LocalBridge(dir, service, report);
  rmSync(dir, { recursive: true });
  bridge.sync(true);
  assert.match((await result.promise).message, /ENOENT/);
  bridge.stop();
  service.close();
});

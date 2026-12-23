import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { profileId, saveProfile } from '../src/helper-profiles';
import { request } from '../src/connector-client';
import { connectorRoot } from '../src/profile';
import { bridgeAddress, validAddress } from '../src/commands';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('connector profile roots and session addresses match each supported desktop', () => {
  const home = 'C:\\Users\\Example';
  const local = home + '\\AppData\\Local';
  const roaming = home + '\\AppData\\Roaming';
  assert.equal(connectorRoot('win32', { LOCALAPPDATA: local, APPDATA: roaming }, home), local);
  assert.equal(connectorRoot('win32', { APPDATA: 'D:\\Roaming' }, home), 'D:\\Roaming');
  assert.equal(connectorRoot('win32', {}, home), roaming);
  assert.equal(
    connectorRoot('darwin', { LOCALAPPDATA: local }, '/home'),
    '/home/Library/Application Support',
  );
  const suffix = 'a'.repeat(36);
  const pipe = bridgeAddress('win32', suffix);
  const socket = bridgeAddress('darwin', suffix);
  assert.equal(pipe, '\\\\.\\pipe\\Clockstitch-' + suffix);
  assert.equal(socket, '/tmp/clockstitch-' + suffix + '.sock');
  assert.ok(validAddress(pipe));
  assert.ok(validAddress(socket));
});

test(
  'the desktop helper and MCP connector forward exact requests and reject invalid replies',
  { timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-connector-'));
    const descriptor = join(dir, 'local-access.json');
    const suffix = randomBytes(18).toString('hex');
    const address =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\Clockstitch-' + suffix
        : '/tmp/clockstitch-' + suffix + '.sock';
    const token = randomBytes(32).toString('hex');
    const args = ['--enable-source-maps', '--import', 'tsx', 'src/connector.ts'];
    const env = { CLOCKSTITCH_DATA_DIR: dir };
    const cli = (...commands: string[]) =>
      promisify(execFile)(process.execPath, [...args, ...(commands.length ? commands : ['status'])], {
        env: { ...process.env, ...env },
        timeout: 8000,
        signal: t.signal,
      });
    const requests: unknown[] = [];
    let reply = '{"result":{"running":[]}}\n';
    const server = createServer((socket) => {
      let message = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        message += chunk;
        if (!message.includes('\n')) return;
        requests.push(JSON.parse(message));
        socket.end(reply);
      });
    });
    const client = new Client({ name: 'connector-test', version: '1.0.0' });
    let phase = 'profile and descriptor checks';
    t.after(async () => {
      if (phase) t.diagnostic('Connector stopped during ' + phase);
      await client.close();
      if (server.listening) server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const connection = randomBytes(32).toString('hex');
    saveProfile(dir, connection);
    const profile = profileId(connection);
    // Check missing and malformed descriptors without relaunching Node.
    const status = () => request(dir, { op: 'status' }, undefined, connection);
    await assert.rejects(status(), /Open Clockstitch/);
    writeFileSync(descriptor, JSON.stringify({ address: 'invalid', token }));
    await assert.rejects(status(), /Open Clockstitch/);
    writeFileSync(descriptor, JSON.stringify({ address, token }));
    const cliStatus = () => cli('--profile', profile, 'status');
    await assert.rejects(cliStatus(), /Open Clockstitch/);
    server.listen(address);
    await once(server, 'listening');
    const connections = t.mock.fn();
    server.on('connection', connections);
    await assert.rejects(
      request(dir, { op: 'projects' }, AbortSignal.abort(), connection),
      /closed the connection/,
    );
    // Each pair starts at most two processes. Only the authenticated CLI can
    // reach the socket, and MCP sends no requests until we call a tool.
    phase = 'helper status and missing credentials';
    const [response] = await Promise.all([cliStatus(), assert.rejects(cli(), /Connect an assistant/)]);
    assert.deepEqual(JSON.parse(response.stdout), { running: [] });
    assert.equal(connections.mock.callCount(), 1);
    assert.deepEqual(requests.pop(), {
      token,
      connection,
      source: 'Desktop helper',
      input: { op: 'status' },
    });

    phase = 'rejection of obsolete or incomplete arguments';
    await Promise.all([
      assert.rejects(cli('--connection=old', 'status'), /Remove the old connection/),
      assert.rejects(cli('--profile'), /Missing or revoked profile/),
    ]);
    assert.equal(connections.mock.callCount(), 1);
    phase = 'helper check and MCP startup';
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...args, 'mcp'],
      env: {
        ...env,
        CLOCKSTITCH_PROFILE: profile,
        ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
      },
    });
    await Promise.all([cli('--profile', profile, 'check'), client.connect(transport)]);
    assert.equal(connections.mock.callCount(), 2);
    assert.deepEqual(requests.pop(), { token, connection, source: 'Desktop helper', input: { op: 'check' } });
    const start = '2026-10-14T09:00:00.000Z';
    const end = '2026-10-14T09:20:00.000Z';
    const times = { start, end, durationMs: 1200000 };
    const context = {
      connected: true,
      access: 'ask',
      today: '2026-10-14',
      yesterday: '2026-10-13',
      timeZone: 'UTC',
      weekStart: 'monday',
    };
    const week = { period: 'week', from: start, to: end, elapsedMs: 5, projectMs: 5, projects: [] };
    const budgets = {
      budgets: [
        {
          projectId: 1,
          name: 'Studio',
          period: 'lifetime',
          from: null,
          until: null,
          basis: 'tracked',
          limitMs: 10,
          usedMs: 5,
          remainingMs: 5,
          percent: 50,
        },
      ],
    };
    const entry = { entryId: 4, projectId: 1, project: 'Studio', archived: false, date: '2026-10-14' };
    const entries = {
      from: '2026-10-01',
      to: '2026-10-14',
      entries: [{ ...entry, ...times, running: false, hasNote: true }],
      truncated: false,
      omitted: 0,
    };
    // Each reply has the shape the app returns, because results are validated.
    const tools = [
      ['get_context', {}, { op: 'check' }, context],
      ['list_projects', {}, { op: 'projects' }, { projects: [{ id: 1, name: 'Studio', running: true }] }],
      ['running_timers', {}, { op: 'status' }, { running: [{ id: 1, name: 'Studio', since: start }] }],
      ['time_report', { period: 'week' }, { op: 'report', period: 'week' }, week],
      [
        'time_report',
        { from: '2026-10-01', to: '2026-10-14' },
        { op: 'report', from: '2026-10-01', to: '2026-10-14' },
        { ...week, period: 'custom' },
      ],
      ['project_budgets', {}, { op: 'budgets' }, budgets],
      [
        'list_entries',
        { from: '2026-10-01', to: '2026-10-14', projectId: 1, limit: 5 },
        { op: 'entries', from: '2026-10-01', to: '2026-10-14', id: 1, limit: 5 },
        entries,
      ],
      [
        'create_project',
        { name: 'Test' },
        { op: 'create', name: 'Test' },
        { projectId: 3, created: true, running: false },
      ],
      [
        'start_timer',
        { projectId: 2, note: 'Plan' },
        { op: 'start', id: 2, note: 'Plan' },
        {
          projectId: 2,
          running: true,
          switched: true,
          entryId: 5,
          start: end,
          stopped: [{ entryId: 4, projectId: 1, project: 'Studio', ...times }],
        },
      ],
      [
        'stop_timer',
        { projectId: 2, note: 'Fixed login' },
        { op: 'stop', id: 2, note: 'Fixed login' },
        { projectId: 2, running: false, switched: false, entryId: 5, ...times },
      ],
      [
        'add_time',
        { projectId: 1, date: '2026-10-14', minutes: 20, requestId: 'example' },
        { op: 'add', id: 1, date: '2026-10-14', minutes: 20, requestId: 'example' },
        { projectId: 1, entryId: 4, ...times, alreadyRecorded: true },
      ],
      [
        'edit_time',
        { entryId: 2, minutes: 15 },
        { op: 'edit', entryId: 2, minutes: 15 },
        { entryId: 2, projectId: 1, changed: true, ...times },
      ],
      [
        'delete_time',
        { entryId: 2 },
        { op: 'delete', entryId: 2 },
        { entryId: 2, projectId: 1, changed: true, deleted: true },
      ],
      ['import_csv', {}, { op: 'import' }, { projects: 1, sessions: 2, skipped: 0 }],
      ['export_csv', {}, { op: 'export' }, { canceled: true }],
    ] as const;
    for (const [name, params, input, value] of tools) {
      phase = 'MCP ' + name;
      reply = JSON.stringify({ result: value }) + '\n';
      const result = await client.callTool({ name, arguments: params });
      assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(value) }]);
      assert.deepEqual(result.structuredContent, value);
      assert.deepEqual(requests.pop(), { token, connection, source: 'Local MCP', input });
    }
    // Exercise a real multi-read JSON value, including escaped newlines and
    // UTF-8 characters that can straddle the socket's decoding boundaries.
    phase = 'a fragmented Unicode reply';
    const long = 'Studio 🧵\n研究'.repeat(9000);
    reply = JSON.stringify({ result: long }) + '\n';
    assert.equal(await status(), long);
    assert.deepEqual(requests.pop(), {
      token,
      connection,
      source: 'Desktop helper',
      input: { op: 'status' },
    });

    // The delimiter counts towards the response size limit, even across socket reads.
    phase = 'the maximum response size';
    const limit = 4 * 1024 * 1024;
    const frame = '{"result":{"running":[]}}\n';
    reply = frame.padStart(limit);
    const boundary = await client.callTool({ name: 'running_timers', arguments: {} });
    assert.deepEqual(boundary.content, [{ type: 'text', text: '{"running":[]}' }]);
    for (const [body, error] of [
      ['{"error":"Request denied"}\n', 'Request denied'],
      ['{invalid\n', 'Invalid response from Clockstitch.'],
      ['{"result":{"running":"yes"}}\n', 'Invalid response from Clockstitch.'],
      ['unfinished', 'Clockstitch closed the connection.'],
      [frame.padStart(limit + 1), 'Clockstitch closed the connection.'],
    ]) {
      phase = 'invalid MCP reply (' + body.length + ' characters)';
      reply = body;
      const result = await client.callTool({ name: 'running_timers', arguments: {} });
      assert.equal(result.isError, true);
      assert.deepEqual(result.content, [{ type: 'text', text: error }]);
    }
    phase = '';
  },
);

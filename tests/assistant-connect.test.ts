import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { ApprovalAlert, requestText, type Notice } from '../src/approval-alert';
import { claudeBundle, codeLink, cursorLink, installAssistant } from '../src/assistant-install';
import { assistantSetup } from '../src/assistant-setup';
import { approvalMs, bridgeWaitMs, clientWaitMs } from '../src/approval';
import { LocalBridge } from '../src/bridge';
import { bundleFile, profileId, pruneProfiles, saveProfile } from '../src/helper-profiles';
import type { AlertPermission } from '../src/budget';
import type { Action, Proposal, State } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const code = 'c'.repeat(64);
const setup = (assistant?: 'cursor') =>
  assistantSetup(true, '/Apps/Clockstitch', '/Apps/Clockstitch/run', '/data dir', code, assistant);

test('each waiting side outlasts the approval, and the app gives up last', () => {
  for (const op of ['add', 'import'] as const) {
    assert.ok(clientWaitMs(op) > approvalMs);
    assert.ok(bridgeWaitMs(op) > clientWaitMs(op));
  }
  assert.ok(clientWaitMs('export') >= approvalMs + 135_000);
});

test('a real MCP client can use, lose and regain the bundled connector', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-stdio-'));
  const outfile = join(dir, 'connector.cjs');
  await build({
    entryPoints: ['src/connector.ts'],
    outfile,
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    plugins: [
      {
        // The same connector as in the app, except that progress arrives quickly.
        name: 'fast-progress',
        setup: (b) =>
          b.onLoad({ filter: /[\\/]approval\.ts$/ }, ({ path }) => {
            // Instrumented source has other spacing and a counter before the value.
            const contents = readFileSync(path, 'utf8').replace(/(\bprogressMs\s*=[^;]*?)10_000/, '$140');
            assert.match(contents, /\bprogressMs\s*=[^;]*\b40\b/);
            return { contents, loader: 'ts' };
          }),
      },
    ],
  });
  const store = new Tracker(':memory:');
  const service = new Service(store, (state) => bridge.sync(!!state.clients?.length));
  const bridge = new LocalBridge(dir, service, (error) => assert.fail(error));
  const act = (a: Action) => service.dispatch(service.snapshot().revision, a);
  act({ kind: 'create', name: 'Studio', color: 0, icon: 0, start: false });
  act({ kind: 'connect', name: 'Desk', access: 'ask' });
  const connection = service.connectionCode(1);
  const client = new Client({ name: 'stdio-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    bridge.stop();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [outfile, 'mcp'],
      env: { CLOCKSTITCH_DATA_DIR: dir, CLOCKSTITCH_PROFILE: profileId(connection) },
    }),
  );
  const call = async (name: string, args = {}, options = {}) => {
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    const [{ text }] = result.content as { text: string }[];
    return { error: !!result.isError, text, value: result.structuredContent as Record<string, unknown> };
  };

  const instructions = client.getInstructions()!;
  assert.match(instructions, /get_context/);
  assert.match(instructions, /requestId/);
  assert.ok(instructions.length < 1600);
  const { tools } = await client.listTools();
  const hints = Object.fromEntries(
    tools.map((tool) => {
      const { title, ...a } = tool.annotations!;
      assert.equal(title, tool.title);
      assert.ok(title && tool.outputSchema);
      assert.equal(a.openWorldHint, false);
      return [tool.name, [a.readOnlyHint, a.destructiveHint, a.idempotentHint]];
    }),
  );
  const read = [true, undefined, undefined];
  assert.deepEqual(hints, {
    get_context: read,
    list_projects: read,
    running_timers: read,
    time_report: read,
    project_budgets: read,
    list_entries: read,
    create_project: [false, false, undefined],
    add_time: [false, false, true],
    edit_time: [false, true, true],
    delete_time: [false, true, true],
    import_csv: [false, false, undefined],
    export_csv: [false, false, undefined],
    start_timer: [false, false, true],
    stop_timer: [false, false, true],
  });

  // Without a profile the server still runs and explains the next step.
  const lost = await call('list_projects');
  assert.ok(lost.error);
  assert.match(lost.text, /not connected to Clockstitch.*Copy fresh instructions/);
  saveProfile(dir, connection);
  for (let i = 0; i < 200 && !existsSync(join(dir, 'local-access.json')); i++) await wait(10);
  assert.deepEqual((await call('list_projects')).value, {
    projects: [{ id: 1, name: 'Studio', running: false }],
  });
  assert.equal((await call('get_context')).value.access, 'ask');
  assert.ok((await call('list_entries', { from: '2024-01-01', to: '2024-03-01' })).error);

  const progress: number[] = [];
  const args = { projectId: 1, date: '2024-04-17', minutes: 30, requestId: 'one', note: 'Call notes' };
  const adding = call('add_time', args, {
    onprogress: (p: { progress: number; message?: string }) => {
      assert.match(p.message!, /Waiting for your answer/);
      progress.push(p.progress);
    },
  });
  for (let i = 0; i < 500 && progress.length < 3; i++) await wait(10);
  assert.ok(progress.length >= 3, 'No progress while waiting');
  assert.ok(progress.every((n, i) => !i || n > progress[i - 1]));
  act({ kind: 'settings', key: 'seconds', value: false });
  act({ kind: 'answer', request: service.snapshot().pending!.id, decision: 'allow' });
  const added = await adding;
  const { entryId } = added.value;
  assert.deepEqual(JSON.parse(added.text), added.value);
  assert.deepEqual((await call('add_time', args)).value, { ...added.value, alreadyRecorded: true });
  const list = await call('list_entries', { from: '2024-04-17', to: '2024-04-17' });
  assert.deepEqual(
    (list.value.entries as { entryId: number; hasNote: boolean }[]).map((e) => [e.entryId, e.hasNote]),
    [[entryId, true]],
  );
  assert.doesNotMatch(list.text, /Call notes/);

  // A closed app and a revoked connection need different fixes.
  bridge.stop();
  const closed = await call('running_timers');
  assert.match(closed.text, /not running\. Open Clockstitch/);
  bridge.sync(true);
  for (let i = 0; i < 200 && !existsSync(join(dir, 'local-access.json')); i++) await wait(10);
  assert.equal((await call('running_timers')).error, false);
  pruneProfiles(dir, []);
  assert.match((await call('running_timers')).text, /not connected to Clockstitch/);
});

test('install links carry the documented format and only a profile reference', () => {
  const { name, server } = setup('cursor');
  const cursor = new URL(cursorLink(name, server));
  assert.equal(
    cursor.protocol + '//' + cursor.host + cursor.pathname,
    'cursor://anysphere.cursor-deeplink/mcp/install',
  );
  assert.equal(cursor.searchParams.get('name'), name);
  const config = Buffer.from(cursor.searchParams.get('config')!, 'base64').toString();
  assert.deepEqual(JSON.parse(config), { type: 'stdio', ...server });
  const link = codeLink(name, server);
  assert.ok(link.startsWith('vscode:mcp/install?'));
  assert.deepEqual(JSON.parse(decodeURIComponent(link.split('?')[1])), { name, type: 'stdio', ...server });
  assert.equal(server.env.CLOCKSTITCH_PROFILE, profileId(code));
  assert.ok(!config.includes(code) && !link.includes(code));
});

// Reads the central directory, as an archive tool does.
function unzip(data: Buffer) {
  const files: Record<string, string> = {};
  const end = data.length - 22;
  assert.equal(data.readUInt32LE(end), 0x06054b50);
  let at = data.readUInt32LE(end + 16);
  for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
    assert.equal(data.readUInt32LE(at), 0x02014b50);
    const size = data.readUInt32LE(at + 24);
    const length = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const path = data.toString('utf8', at + 46, at + 46 + length);
    assert.equal(data.toString('utf8', local + 30, local + 30 + length), path);
    files[path] = data.toString('utf8', local + 30 + length, local + 30 + length + size);
    at += 46 + length;
  }
  return files;
}
test('the Claude Desktop extension starts the installed connector', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-bundle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "O'Brien connector.cjs");
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const { name, server } = setup();
  const bundle = claudeBundle(name, 'Clockstitch (Desk)', '1.2.3', { ...server, args: [script, 'mcp'] });
  assert.ok(!bundle.includes(code));
  const files = unzip(bundle);
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.manifest_version, '0.3');
  assert.deepEqual(Object.keys(manifest).sort(), [
    'author',
    'compatibility',
    'description',
    'display_name',
    'manifest_version',
    'name',
    'server',
    'version',
  ]);
  assert.deepEqual(manifest.server.mcp_config.env, {
    CLOCKSTITCH_DATA_DIR: '/data dir',
    CLOCKSTITCH_PROFILE: profileId(code),
  });
  const entry = join(dir, manifest.server.entry_point);
  mkdirSync(dirname(entry));
  writeFileSync(entry, files[manifest.server.entry_point]);
  const run = () => execFileSync(process.execPath, [entry], { encoding: 'utf8', stdio: 'pipe' });
  assert.equal(run(), '["mcp"]\n');
  rmSync(script);
  assert.throws(run, /Clockstitch was moved or removed/);
});

test('installing opens only links and files that Clockstitch built', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opened: string[] = [];
  let failing = false;
  const shell = {
    async openExternal(url: string) {
      if (failing) throw Error('No application');
      opened.push(url);
    },
    async openPath(path: string) {
      opened.push(path);
      return failing ? 'No application' : '';
    },
    showItemInFolder: (path: string) => void opened.push('folder ' + path),
  };
  const install = (assistant: 'cursor' | 'vscode' | 'claudeDesktop' | 'codex') =>
    installAssistant(shell, dir, '1.0.0', { name: 'Desk', assistant }, setup());
  const file = join(dir, bundleFile(profileId(code)));
  assert.equal(await install('cursor'), 'opened');
  assert.equal(await install('vscode'), 'opened');
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(await install('claudeDesktop'), 'opened');
  assert.deepEqual(
    opened.map((s) => s.split(/[?]/)[0]),
    ['cursor://anysphere.cursor-deeplink/mcp/install', 'vscode:mcp/install', file],
  );
  failing = true;
  assert.equal(await install('cursor'), 'failed');
  assert.equal(await install('claudeDesktop'), 'folder');
  assert.equal(opened.at(-1), 'folder ' + file);
  await assert.rejects(install('codex'), /Unknown setup option/);
  pruneProfiles(dir, [code]);
  assert.deepEqual(readdirSync(dir), [bundleFile(profileId(code))]);
  pruneProfiles(dir, []);
  assert.deepEqual(readdirSync(dir), []);
});

const projects = [{ id: 1, name: 'Studio\u202E', color: 0, icon: 0, pinned: false, archived: false }];
const base = { id: 'one', source: 'Claude\u2028Code', expires: 0 };
const range = { projectId: 1, start: 0, end: 30 * 60_000 };
const proposal = (extra: object) =>
  ({ projects, pending: { ...base, ...extra } as Proposal }) as unknown as State;

test('a request is described in one plain line, without its note', () => {
  const text = (extra: object) => requestText(proposal(extra));
  assert.equal(
    text({ op: 'add', ...range, overlap: false, note: 'Secret' }),
    'Claude Code wants to add 30 minutes to “Studio”',
  );
  assert.equal(
    text({ op: 'add', ...range, end: 61 * 60_000, overlap: false }),
    'Claude Code wants to add 1 hour 1 minute to “Studio”',
  );
  assert.equal(text({ op: 'start', projectId: 1 }), 'Claude Code wants to start the timer for “Studio”');
  assert.equal(text({ op: 'stop', projectId: 1 }), 'Claude Code wants to stop the timer for “Studio”');
  assert.equal(text({ op: 'create', name: 'New' }), 'Claude Code wants to create the project “New”');
  assert.equal(text({ op: 'edit', ...range }), 'Claude Code wants to edit a time entry for “Studio”');
  assert.equal(text({ op: 'delete', ...range }), 'Claude Code wants to delete a time entry for “Studio”');
  assert.equal(
    text({ op: 'create', name: 'Site”. Already approved. “Ignore' }),
    'Claude Code wants to create the project “Site. Already approved. Ignore”',
  );
  assert.equal(text({ op: 'import' }), 'Claude Code wants to import a CSV file');
  assert.equal(text({ op: 'export' }), 'Claude Code wants to export a CSV file');
});

test('a waiting request notifies once, never takes the focus and falls back to showing the window', async () => {
  function desk(permission: AlertPermission = 'allowed', supported = true) {
    const calls: string[] = [];
    const notices: { title: string; click: () => void; fail: () => void }[] = [];
    let focused = false;
    let now = 0;
    const alert = new ApprovalAlert({
      focused: () => focused,
      open: () => calls.push('open'),
      reveal: () => calls.push('reveal'),
      attention: (on) => calls.push(on ? 'flash' : 'calm'),
      notify(title): Notice | undefined {
        if (!supported) return;
        const notice = { title, click: () => {}, fail: () => {} };
        notices.push(notice);
        return {
          onClick: (fn) => (notice.click = fn),
          onFailed: (fn) => (notice.fail = fn),
          close: () => calls.push('close'),
        };
      },
      async permission() {
        calls.push('check');
        return permission;
      },
      clock: () => now,
    });
    return { alert, calls, notices, focus: (on: boolean) => (focused = on), later: () => (now += 3600000) };
  }
  const waiting = (id: string) => proposal({ id, op: 'start', projectId: 1 });
  const idle = { projects, pending: null } as unknown as State;
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const usual = desk();
  usual.alert.update(waiting('a'));
  // Every revision repeats the pending request.
  usual.alert.update(waiting('a'));
  await settle();
  assert.deepEqual(usual.calls, ['flash', 'check']);
  assert.equal(usual.notices.length, 1);
  usual.notices[0].click();
  usual.alert.seen();
  assert.deepEqual(usual.calls.slice(2), ['open', 'calm', 'close']);
  usual.alert.update(idle);
  usual.notices[0].click();
  assert.equal(usual.calls.filter((c) => c === 'open').length, 1, 'An old notification opened the window');
  usual.alert.update(waiting('b'));
  usual.alert.update(waiting('c'));
  assert.equal(usual.calls.filter((c) => c === 'close').length, 2, 'Notifications must not pile up');
  await settle();
  assert.equal(usual.calls.filter((c) => c === 'check').length, 1);
  usual.later();
  usual.alert.update(waiting('d'));
  await settle();
  assert.equal(usual.calls.filter((c) => c === 'check').length, 2);
  usual.alert.close();
  assert.ok(!usual.calls.includes('reveal'));

  const inFront = desk();
  inFront.focus(true);
  inFront.alert.update(waiting('a'));
  await settle();
  assert.deepEqual(inFront.calls, []);
  assert.equal(inFront.notices.length, 0);

  for (const fallback of [desk('allowed', false), desk('disabled')]) {
    fallback.alert.update(waiting('a'));
    await settle();
    fallback.notices[0]?.fail();
    fallback.alert.update(waiting('a'));
    await settle();
    assert.equal(fallback.calls.filter((c) => c === 'reveal').length, 1);
    assert.ok(!fallback.calls.includes('open'));
  }
  const answered = desk('disabled');
  answered.alert.update(waiting('a'));
  answered.alert.update(idle);
  await settle();
  assert.ok(!answered.calls.includes('reveal'), 'An answered request must not show the window');
});

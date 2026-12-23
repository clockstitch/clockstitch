import test from 'node:test';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { truncateSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { Tracker } from '../src/store';
import { Service } from '../src/service';
import { Backups, readBackup } from '../src/backups';
import { TransferFiles } from '../src/transfer-files';
import { exportCSV, planImport } from '../src/transfers';
import { InstallError, ManualInstallError, Updates } from '../src/updates';
import type { Action, UpdateStatus } from '../src/model';

const create = { kind: 'create', color: 2, icon: 3, pinned: true, start: false, name: 'Alpha' } as const;
test('Paired helper and MCP need one approval for each project or transfer and cannot select file paths', async (t) => {
  const db = new Tracker(':memory:');
  const operations: string[] = [];
  const svc = new Service(
    db,
    () => {},
    1500,
    async (op) => {
      operations.push(op);
      return { sessions: 2 };
    },
  );
  t.after(() => svc.close());
  const action = (a: Action) => svc.dispatch(svc.snapshot().revision, a);
  const request = () => svc.snapshot().pending!.id;
  const signal = new AbortController().signal;
  action({ kind: 'connect', name: 'Assistant', access: 'read' });
  const code = svc.connectionCode(1);
  await assert.rejects(svc.tool('Local MCP', { op: 'create', name: 'First' }, signal, code), /disabled/);
  action({ kind: 'permission', id: 1, access: 'ask' });
  for (const name of ['   ', 'x'.repeat(65), 'bad\nname'])
    await assert.rejects(
      svc.tool('Desktop helper', { op: 'create', name }, signal, code),
      /too_small|too_big|Invalid input/,
    );
  const denied = svc.tool('Desktop helper', { op: 'create', name: 'No' }, signal, code);
  action({ kind: 'answer', request: request(), decision: 'deny' });
  await assert.rejects(denied, /denied/);
  assert.equal(svc.snapshot().projects.length, 0);
  const pending = svc.tool('Local MCP', { op: 'create', name: ' Project X ' }, signal, code);
  const id = request();
  assert.throws(() => action({ kind: 'answer', request: id, decision: 'switch' }), /Choose/);
  action({ kind: 'answer', request: id, decision: 'allow' });
  assert.deepEqual(await pending, { projectId: 1, created: true, running: false });
  assert.equal(svc.snapshot().projects[0].name, 'Project X');
  assert.equal(svc.snapshot().entries.length, 0);
  assert.throws(() => action({ kind: 'answer', request: id, decision: 'allow' }), /no longer/);
  await assert.rejects(svc.tool('Local MCP', { op: 'create', name: 'project x' }, signal, code), /already/);
  await assert.rejects(
    // @ts-expect-error A remote client cannot choose the local file.
    svc.tool('Local MCP', { op: 'export', file: 'private.csv' }, signal, code),
    /unrecognized_keys/,
  );
  for (const op of ['import', 'export'] as const) {
    const transfer = svc.tool('Desktop helper', { op }, signal, code);
    assert.equal(operations.includes(op), false);
    action({ kind: 'answer', request: request(), decision: 'allow' });
    assert.deepEqual(await transfer, { sessions: 2 });
  }
  assert.deepEqual(operations, ['import', 'export']);
});

test('CSV round trips projects, Unicode, multiline notes, quoting and active snapshots safely', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-csv-'));
  const src = new Tracker(':memory:', () => 5000),
    db = new Tracker(join(dir, 'data.sqlite'));
  t.after(() => {
    src.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const copies = new Backups(dir, db);
  const input = new TransferFiles(db, copies);
  const output = new TransferFiles(src, new Backups(dir, src));
  const file = join(dir, 'export.csv');
  src.apply({ ...create, name: '=Test, "À"' });
  src.apply({ kind: 'save', projectId: 1, start: 1000, end: 1500, note: '=A1\n"Résumé", test' });
  src.apply({ ...create, name: "'Other", start: true });
  src.apply({ ...create, name: 'Empty' });
  src.apply({ kind: 'archive', id: 3, archived: true });
  assert.throws(() => output.write(join(dir, 'clockstitch.sqlite')), /csv file/);
  assert.deepEqual(output.write(file), { projects: 3, sessions: 2, skipped: 0 });
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes("'=A1"));
  assert.equal(planImport(text, src.snapshot(), Date.now()).skipped, 2);
  assert.deepEqual(input.prepare(file), { projects: 3, sessions: 2, skipped: 0 });
  assert.equal(db.snapshot().projects.length, 0);
  input.cancel();
  assert.throws(() => input.commit(), /again/);
  input.prepare(file);
  writeFileSync(file, 'changed after preview');
  input.commit();
  const data = db.snapshot();
  assert.equal(data.projects.find((p) => p.name === 'Empty')?.archived, true);
  assert.equal(data.projects.find((p) => p.name === "'Other")?.pinned, true);
  assert.equal(data.entries[1].note, '=A1\n"Résumé", test');
  assert.equal(data.entries[0].start, 5000);
  assert.ok(data.entries[0].end);
  assert.equal(planImport(text, data, Date.now()).skipped, 2);
  const safety = copies.status().items[0];
  assert.equal(safety.kind, 'import');
  assert.equal(readBackup(join(copies.folder, safety.file)).data.projects.length, 0);
  writeFileSync(file, text);
  input.prepare(file);
  input.commit();
  assert.equal(copies.status().items.length, 1);
  assert.throws(() => input.prepare(dir), /64 MB/);
  assert.ok(exportCSV(data, Date.now()).includes('Résumé'));
});
test('batched CSV output matches the original writer byte for byte across batch boundaries', (t) => {
  const db = new Tracker(':memory:', () => 5000);
  t.after(() => db.close());
  db.commit({ ...create, name: '=X, "É"' });
  db.commit({ ...create, name: 'Empty' });
  db.commit({ kind: 'archive', id: 2, archived: true });
  const entries = Array.from({ length: 1025 }, (_, i) => ({
    projectId: 1,
    id: i + 1,
    start: 2 * i,
    end: i === 1024 ? null : 2 * i + 1,
    note: i % 2 ? ' +1\r\n"🕒",' : '',
  })).reverse();
  const expected = stringify(
    [
      ['Project', 'Start', 'End', 'Note', 'Color', 'Icon', 'Pinned', 'Archived', 'Running'],
      ...entries.map((e) => [
        '\'=X, "É"',
        new Date(e.start).toISOString(),
        new Date(e.end ?? 5000).toISOString(),
        e.note ? "'" + e.note : '',
        2,
        3,
        1,
        0,
        +(e.end === null),
      ]),
      ['Empty', '', '', '', 2, 3, 1, 1, 0],
    ],
    { bom: true, record_delimiter: 'windows', quoted_string: true },
  );
  const data = { ...db.snapshot(), entries };
  assert.equal(exportCSV(data, 5000), expected);
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-csv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.csv');
  db.replace(data, 5000, true);
  t.mock.method(db, 'snapshot', () => assert.fail('CSV export must stream the sessions'));
  t.mock.method(Date, 'now', () => 5000);
  const files = new TransferFiles(db, new Backups(dir, db));
  assert.deepEqual(files.write(file), { projects: 2, sessions: entries.length, skipped: 0 });
  assert.equal(readFileSync(file, 'utf8'), expected);
});

test('a streaming export sees one committed revision and releases a failed read', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-csv-'));
  const path = join(dir, 'profile.sqlite');
  const reader = new Tracker(path);
  const writer = new Tracker(path);
  t.after(() => {
    reader.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writer.commit(create);
  const entry = { kind: 'save', projectId: 1, start: 100, end: 500, note: 'Before' } as const;
  writer.commit(entry);
  reader.readExport(({ projects, entries }) => {
    assert.equal(projects.length, 1);
    writer.commit({ ...entry, id: 1, note: 'After' });
    assert.equal([...entries][0].note, 'Before');
  });
  assert.throws(
    () =>
      reader.readExport(({ entries }) => {
        for (const row of entries) throw Error('Failed write: ' + row.note);
      }),
    /Failed write: After/,
  );
  reader.readExport(({ entries }) => assert.equal([...entries][0].note, 'After'));
  reader.commit({ ...create, name: 'Writable' });
});

test('a failed CSV flush closes the temporary file and preserves the destination', async (t) => {
  const { default: sync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-csv-'));
  const db = new Tracker(':memory:');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.commit(create);
  const path = join(dir, 'sample.csv');
  writeFileSync(path, 'Project\nOriginal');
  const files = new TransferFiles(db, new Backups(dir, db));
  let fd: number | undefined;
  const flush = t.mock.method(sync, 'fsyncSync', (handle: number) => {
    fd = handle;
    throw Error('Could not flush');
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => files.write(path), /Could not flush/);
    assert.ok(fd !== undefined);
    assert.throws(() => sync.fstatSync(fd!), { code: 'EBADF' });
    assert.equal(readFileSync(path, 'utf8'), 'Project\nOriginal');
    assert.deepEqual(readdirSync(dir), ['sample.csv']);
  } finally {
    flush.mock.restore();
    syncBuiltinESMExports();
  }
});

test('CSV preview stops at the first invalid record and never offers a partial import', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-preview-'));
  const db = new Tracker(':memory:');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const files = new TransferFiles(db, new Backups(dir, db));
  const path = join(dir, 'preview.csv');
  const preview = (csv: string) => {
    writeFileSync(path, csv);
    return files.prepare(path);
  };
  const header = '\uFEFF"Note","End"," Project ","Start"\r\n';
  const row = '"Café\r\n""🕒""",2020-01-01T02:00:00Z,One,2020-01-01T01:00:00Z\r\n';
  const valid = header + row + '\r\n' + row;
  const invalid = valid + 'Note,bad,Two,bad\r\n';
  assert.deepEqual(preview(valid), { projects: 1, sessions: 1, skipped: 1 });
  assert.throws(() => preview(invalid + ',bad,Three,bad'), /Invalid CSV record 3\./);
  assert.throws(() => files.commit(), /Choose the CSV again/);
  assert.throws(() => preview(invalid + '"unclosed'), /Invalid CSV record 3\./);
  assert.throws(() => preview(invalid + 'too,few'), /Invalid CSV record 3\./);
  assert.throws(() => preview('Bad header\n"unclosed'), /Project column/);
  assert.throws(() => preview(valid + '"unclosed'), /Malformed CSV/);
  assert.throws(() => preview(valid + 'too,few'), /Malformed CSV/);
  assert.throws(() => files.commit(), /Choose the CSV again/);
  assert.equal(db.snapshot().projects.length, 0);
  assert.deepEqual(preview('\uFEFF' + valid), { projects: 1, sessions: 1, skipped: 1 });
  files.commit();
  assert.equal(db.snapshot().entries[0].note, 'Café\r\n"🕒"');
});

test('CSV previews only load the imported dates, including touching and running entries', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-csv-'));
  const db = new Tracker(':memory:', () => 5000);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'sample.csv');
  const files = new TransferFiles(db, new Backups(dir, db));
  db.commit(create);
  db.commit({ kind: 'save', projectId: 1, start: 100, end: 1000, note: 'Long' });
  db.commit({ kind: 'start', id: 1 });
  db.commit({ kind: 'stop', id: 1 });
  db.commit({ ...create, name: 'Beta', start: true });
  const data = db.snapshot();
  const range = t.mock.method(db, 'importEntries');
  t.mock.method(db, 'snapshot', () => assert.fail('Preview must not load the complete history'));
  writeFileSync(path, 'Project\nOther');
  assert.equal(files.prepare(path).projects, 1);
  assert.equal(range.mock.callCount(), 0);
  writeFileSync(path, exportCSV({ ...data, entries: data.entries.slice(0, 2) }, 5000));
  assert.deepEqual(files.prepare(path), { projects: 0, sessions: 0, skipped: 2 });
  assert.deepEqual(
    range.mock.calls.map((c) => c.arguments),
    [
      [1, 5000, 5000],
      [2, 5000, 5000],
    ],
  );
  const later = 365 * 86400000;
  const csv = [
    'Project,Start,End,Note',
    ['Alpha', new Date(later).toISOString(), new Date(later + 1000).toISOString(), 'Later'].join(','),
    ['alpha', new Date(100).toISOString(), new Date(1000).toISOString(), 'Long'].join(','),
    ['New', new Date(100).toISOString(), new Date(1000).toISOString(), 'New project'].join(','),
  ].join('\n');
  writeFileSync(path, csv);
  assert.deepEqual(files.prepare(path), { projects: 1, sessions: 2, skipped: 1 });
  assert.deepEqual(
    range.mock.calls.slice(2).map((c) => c.arguments),
    [
      [1, 100, 1000],
      [1, later, later + 1000],
    ],
  );
  // Adjacent records share a read without losing the exact duplicate.
  writeFileSync(
    path,
    [
      'Project,Start,End,Note',
      ['Alpha', new Date(1000).toISOString(), new Date(4500).toISOString(), 'Adjacent'].join(','),
      ['Alpha', new Date(100).toISOString(), new Date(1000).toISOString(), 'Long'].join(','),
    ].join('\n'),
  );
  assert.deepEqual(files.prepare(path), { projects: 0, sessions: 1, skipped: 1 });
  assert.deepEqual(
    range.mock.calls.slice(4).map((c) => c.arguments),
    [[1, 100, 4500]],
  );
  // The same live timer can be found in two distant windows.
  writeFileSync(
    path,
    [
      'Project,Start,End',
      ['Beta', new Date(5000).toISOString(), new Date(5100).toISOString()].join(','),
      ['Beta', new Date(later).toISOString(), new Date(later + 1000).toISOString()].join(','),
    ].join('\n'),
  );
  assert.throws(() => files.prepare(path), /Overlapping/);
  const interval = (projectId: number, start: number, end: number) => {
    writeFileSync(
      path,
      exportCSV({ ...data, entries: [{ id: 4, projectId, start, end, note: 'Added' }] }, 6000),
    );
    return files.prepare(path);
  };
  assert.throws(() => interval(1, 200, 300), /Overlapping/);
  assert.throws(() => interval(2, 5100, 5300), /Overlapping/);
  assert.equal(interval(1, 1000, 5000).sessions, 1);
});

test('sparse CSV previews skip intervening sessions and stop at a definite overlap', (t) => {
  const now = 86400000;
  const store = new Tracker(':memory:', () => now);
  t.after(() => store.close());
  store.commit(create);
  const entries = Array.from({ length: 1200 }, (_, i) => {
    const start = (i + 1) * 60000;
    return { id: i + 1, projectId: 1, start, end: start + 30000, note: 'Session ' + i };
  });
  const data = { ...store.snapshot(), entries };
  store.replace(data, now, true);
  let visited = 0;
  const indexed = {
    projects: data.projects,
    *entries(project: number, first: number, last: number) {
      for (const e of store.importEntries(project, first, last)) {
        visited++;
        yield e;
      }
    },
  };
  const first = entries[0],
    last = entries.at(-1)!;
  const csv = (rows: typeof entries) => exportCSV({ ...data, entries: rows }, now);
  const sparse = csv([last, first, first]);
  assert.deepEqual(planImport(sparse, indexed, now), { projects: [], entries: [], skipped: 3 });
  assert.ok(visited <= 4, 'A gap should cause an indexed seek');
  visited = 0;
  const overlap = csv([{ ...first, start: 0, end: now }]);
  assert.throws(() => planImport(overlap, indexed, now), /Overlapping time entries in Alpha/);
  assert.equal(visited, 1);
  // A duplicate still blocks a different note, and a stopped iterator can be reused.
  const conflict = csv([first, { ...first, note: 'Different' }]);
  assert.throws(() => planImport(conflict, indexed, now), /Overlapping/);
  const fresh = csv([{ ...first, start: first.end, end: entries[1].start }, last]);
  assert.deepEqual(planImport(fresh, indexed, now), planImport(fresh, data, now));
});

test('CSV duplicates at an instant match every note regardless of index order', (t) => {
  const db = new Tracker(':memory:', () => 5000);
  t.after(() => db.close());
  db.commit(create);
  for (const note of ['First', 'Second']) {
    db.commit({ kind: 'start', id: 1 });
    db.commit({ kind: 'stop', id: 1 });
    db.commit({ kind: 'save', ...db.snapshot().entries[0], note });
  }
  const data = db.snapshot();
  const [second, first] = data.entries;
  const indexed = {
    projects: data.projects,
    entries: (id: number, start: number, end: number) => db.importEntries(id, start, end),
  };
  const third = { ...first, note: 'Third' };
  const later = { ...third, start: 6000, end: 6000 };
  for (const source of [indexed, data]) {
    for (const entries of [[first], [second], [second, first], [first, second]]) {
      const csv = exportCSV({ ...data, entries }, 6000);
      assert.deepEqual(planImport(csv, source, 6000), { projects: [], entries: [], skipped: entries.length });
    }
    const csv = exportCSV({ ...data, entries: [third, first, third, later] }, 6000);
    const plan = planImport(csv, source, 6000);
    assert.equal(plan.skipped, 2);
    assert.deepEqual(
      plan.entries.map((e) => [e.start, e.note]),
      [
        [5000, 'Third'],
        [6000, 'Third'],
      ],
    );
  }
});

test('instant stops and just-started timers round-trip without fabricating time', (t) => {
  const source = new Tracker(':memory:', () => 5000);
  const dest = new Tracker(':memory:');
  t.after(() => {
    source.close();
    dest.close();
  });
  source.apply({ ...create, start: true });
  source.apply({ kind: 'stop', id: 1 });
  source.apply({ ...create, name: 'Beta', start: true });
  const data = source.snapshot();
  const text = exportCSV(data, 5000);
  assert.equal(planImport(text, data, 5000).skipped, 2);
  const plan = planImport(text, dest.snapshot(), 5000);
  assert.deepEqual(
    plan.entries.map((e) => e.end - e.start),
    [0, 0],
  );
  dest.append(plan);
  assert.equal(planImport(text, dest.snapshot(), 5000).skipped, 2);
  assert.ok(dest.snapshot().entries.every((e) => e.start === 5000 && e.end === 5000));
  assert.throws(() => planImport(text, dest.snapshot(), 4999), /Invalid CSV/);
});

test('CSV import rejects malformed, overlapping or future data and rolls back partial writes', (t) => {
  const db = new Tracker(':memory:');
  t.after(() => db.close());
  const data = db.snapshot(),
    now = Date.parse('2026-01-03T00:00:00Z');
  const row = 'A,2026-01-01T01:00:00Z,2026-01-01T01:30:00Z';
  const header = 'Project,Start,End\n';
  assert.throws(() => planImport(header + row.replace('01:30', '01:00'), data, now), /Invalid CSV record 1/);
  const valid = planImport(header + row + '\n' + row, data, now);
  assert.equal(valid.skipped, 1);
  assert.equal(planImport('Project\nOne\nTwo', data, now).projects.length, 2);
  for (const [index, csv] of [
    'wrong\nX',
    'Project\n"unclosed',
    header + 'A,1,2',
    header + ' ,a,b',
    header + row.replaceAll('2026', '2027'),
    header + row + '\n' + row.replace('01:00', '01:10'),
    'Project,Pinned\nX,no',
  ].entries()) {
    assert.throws(
      () => planImport(csv, data, now),
      [
        /Project column/,
        /Malformed CSV/,
        /Invalid CSV/,
        /Invalid CSV/,
        /Invalid CSV/,
        /Overlapping time entries in/,
        /Invalid CSV/,
      ][index],
    );
  }
  assert.throws(
    () => db.append({ ...valid, entries: [{ project: 'missing', start: 1, end: 2, note: '' }] }),
    /NOT NULL|constraint/i,
  );
  assert.deepEqual(db.snapshot(), data);
});

function validity(
  payload: string,
  key: import('node:crypto').KeyObject,
  issued = Date.now(),
  expires = issued + 86400000,
) {
  return {
    issued,
    expires,
    proof: sign(null, Buffer.from(JSON.stringify([payload, issued, expires])), key).toString('base64'),
  };
}
test('updates require a newer signed manifest, correct installer and explicit install', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  for (const windows of [true, false]) {
    const temp = mkdtempSync(join(tmpdir(), 'clockstitch-updater-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const file = windows ? 'Clockstitch-Setup.exe' : 'Clockstitch.dmg';
    const hash = (name: string) => createHash('sha256').update(name).digest('hex');
    let version = '0.3.9',
      dated = false,
      broken = false,
      tamper = false,
      installed = 0;
    const events: UpdateStatus[] = [];
    let installError: Error | undefined;
    const updates: Updates = new Updates({
      cache: temp,
      current: '0.5.0',
      windows,
      publicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
      change: (state) => events.push(state),
      install: async (path, target, expires) => {
        assert.equal(basename(path), file);
        assert.equal(target, version);
        assert.ok(expires > Date.now());
        assert.equal((await updates.run('install')).stage, 'installing');
        assert.equal((await updates.run('check')).stage, 'installing');
        assert.equal(readFileSync(path, 'utf8'), file);
        if (installError) throw installError;
        installed++;
      },
      download: async (url, _limit, consume) => {
        if (url.endsWith('.json')) {
          const payload = JSON.stringify({
            version,
            windows: hash('Clockstitch-Setup.exe'),
            mac: hash('Clockstitch.dmg'),
          });
          const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
          await consume(
            Buffer.from(
              JSON.stringify({
                payload: broken ? payload + ' ' : payload,
                signature,
                ...(dated ? validity(payload, privateKey) : {}),
              }),
            ),
          );
        } else {
          assert.ok(url.endsWith('/v0.10.0/' + file));
          const content = tamper ? (windows ? 'Clockstitch.dmg' : 'Clockstitch-Setup.exe') : file;
          await consume(Buffer.from(content.slice(0, 3)), content.length);
          await consume(Buffer.from(content.slice(3)), content.length);
        }
      },
    });
    assert.equal((await updates.run('install')).stage, 'idle');
    assert.equal((await updates.run('check')).stage, 'error');
    dated = true;
    assert.equal((await updates.run('check')).stage, 'current');
    version = '0.5.0';
    assert.equal((await updates.run('check')).stage, 'current');
    version = '0.10.0';
    broken = true;
    assert.equal((await updates.run('check')).stage, 'error');
    broken = false;
    tamper = true;
    const check = updates.run('check');
    assert.equal((await updates.run('install')).stage, 'checking');
    assert.equal((await check).latest, version);
    assert.match(updates.status().error!, /Checksum mismatch/);
    assert.ok(!events.some((s) => s.stage === 'ready'));
    assert.equal(installed, 0);
    assert.equal((await updates.run('install')).stage, 'error');
    assert.equal(
      updates.status().manualDownload,
      undefined,
      'Checksum errors must not suggest a manual install',
    );
    assert.equal(readdirSync(temp).length, 0);
    tamper = false;
    for (installError of [
      new InstallError('Pending request'),
      new Error('Transient failure'),
      new ManualInstallError('Read-only installation'),
    ]) {
      assert.equal((await updates.run('check')).stage, 'ready');
      const status = await updates.run('install');
      assert.equal(status.stage, 'error');
      assert.equal(!!status.manualDownload, installError instanceof ManualInstallError);
      assert.equal(readdirSync(temp).length, 0);
    }
    installError = undefined;
    assert.equal((await updates.run('check')).stage, 'ready');
    assert.equal((await updates.run('install')).stage, 'restarting');
    assert.equal(updates.status().manualDownload, undefined);
    assert.equal((await updates.run('install')).stage, 'restarting');
    assert.equal(installed, 1);
    assert.deepEqual(
      events
        .filter((e) => e.stage === 'downloading')
        .slice(-3)
        .map((e) => e.progress),
      [undefined, Math.floor(300 / file.length), 99],
    );
    assert.ok(events.some((s) => s.stage === 'ready'));
    assert.equal(updates.status().latest, '0.10.0');
  }
});

test('background updates reuse verified bytes, recover from interruption and recheck the file on restart', async (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'clockstitch-cache-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const file = join(cache, 'Clockstitch.dmg');
  let version = '1.0.0',
    downloads = 0,
    installs = 0,
    interrupted = true,
    offline = false;
  const createUpdater = (current = '0.5.0') =>
    new Updates({
      current,
      cache,
      windows: false,
      publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
      change: () => {},
      install: async (path) => {
        assert.equal(readFileSync(path, 'utf8'), version);
        installs++;
      },
      download: async (url, _, consume) => {
        if (offline) throw Error('offline');
        if (url.endsWith('.json')) {
          const hash = createHash('sha256').update(version).digest('hex');
          const payload = JSON.stringify({ version, mac: hash, windows: hash });
          return consume(
            Buffer.from(
              JSON.stringify({
                payload,
                signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
                ...validity(payload, privateKey),
              }),
            ),
          );
        }
        downloads++;
        await consume(Buffer.from(version));
        if (interrupted) throw Error('connection lost');
      },
    });
  const first = createUpdater();
  assert.equal((await first.run('check')).stage, 'error');
  assert.equal(downloads, 1);
  assert.deepEqual(readdirSync(cache), []);
  assert.equal((await first.run('install')).stage, 'error');
  interrupted = false;
  // An interrupted process can leave a partial download or a stale file.
  writeFileSync(file + '.partial', 'partial');
  writeFileSync(file, 'stale');
  assert.equal((await first.run('check')).stage, 'ready');
  assert.deepEqual(readdirSync(cache), ['Clockstitch.dmg']);
  assert.equal(readFileSync(file, 'utf8'), version);
  assert.equal((await first.run('check')).stage, 'ready');
  const reopened = createUpdater();
  assert.equal((await reopened.run('install')).stage, 'idle');
  assert.equal((await reopened.run('check')).stage, 'ready');
  offline = true;
  assert.equal((await reopened.run('check')).stage, 'ready');
  assert.equal(downloads, 2);
  writeFileSync(file, 'modified');
  assert.match((await reopened.run('install')).error!, /Checksum mismatch/);
  assert.deepEqual(readdirSync(cache), []);
  assert.equal(installs, 0);
  offline = false;
  assert.equal((await reopened.run('check')).stage, 'ready');
  version = '1.1.0';
  assert.equal((await reopened.run('check')).latest, version);
  assert.equal(readFileSync(file, 'utf8'), version);
  assert.equal(downloads, 4);
  assert.equal(installs, 0);
  offline = true;
  assert.equal((await reopened.run('install')).stage, 'restarting');
  assert.equal(installs, 1);
  assert.equal(downloads, 4);
  offline = false;
  writeFileSync(join(cache, 'unrelated'), 'keep');
  assert.equal((await createUpdater(version).run('check')).stage, 'current');
  assert.deepEqual(readdirSync(cache), ['unrelated']);
  assert.equal(downloads, 4);
});

test('update transport rejects HTTP errors, empty and oversized manifests and streams verified installers', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'clockstitch-stream-'));
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    rmSync(temp, { recursive: true, force: true });
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bytes = Buffer.from('installer');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const payload = JSON.stringify({ version: '1.0.0', windows: digest, mac: digest });
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
  const manifest = JSON.stringify({ payload, signature, ...validity(payload, privateKey) });
  const replies = [
    new Response(null, { status: 404 }),
    new Response(''),
    new Response(JSON.stringify({ payload, signature: null })),
    new Response(manifest + ' '.repeat(65537)),
    new Response(manifest, { headers: { 'content-length': '65537' } }),
  ];
  const invalidCount = replies.length;
  replies.push(
    new Response(manifest),
    new Response(bytes, { headers: { 'content-length': String(bytes.length) } }),
  );
  const requests: string[] = [];
  globalThis.fetch = async (url, options) => {
    requests.push(String(url));
    assert.equal(options?.credentials, 'omit');
    assert.match(new Headers(options?.headers).get('user-agent') ?? '', /^Mozilla\/5\.0 /);
    return replies.shift()!;
  };
  let opened = false;
  const progress: (number | undefined)[] = [];
  const updates = new Updates({
    cache: temp,
    current: '0.5.0',
    windows: true,
    publicKeys: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
    change: (state) => {
      if (state.stage === 'downloading') progress.push(state.progress);
    },
    install: async (path) => {
      assert.deepEqual(readFileSync(path), bytes);
      opened = true;
    },
  });
  for (let i = 0; i < invalidCount; i++) assert.equal((await updates.run('check')).stage, 'error');
  assert.equal((await updates.run('check')).stage, 'ready');
  assert.equal(opened, false);
  assert.equal(requests.length, invalidCount + 2);
  assert.deepEqual(progress, [undefined, 99]);
  assert.equal((await updates.run('install')).stage, 'restarting');
  assert.equal(opened, true);
  assert.equal(requests.length, invalidCount + 2);
  const releases = 'https://github.com/clockstitch/clockstitch/releases';
  assert.equal(requests[0], releases + '/latest/download/clockstitch-update.json');
  assert.equal(requests.at(-1), releases + '/download/v1.0.0/Clockstitch-Setup.exe');
});

test('a signed offer can advance, renew or expire without being downgraded by a stale check', async (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'clockstitch-renewal-'));
  const floorFile = join(cache, 'update-floor.json');
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const bytes = Buffer.from('signed update');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  let now = Date.parse('2026-12-01T00:00:00Z');
  let manifest = '';
  const updates = new Updates({
    current: '1.0.0',
    cache: join(cache, 'Updates'),
    floorFile,
    clock: () => now,
    windows: false,
    publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
    change: () => {},
    install: async () => assert.fail('Unexpected installation'),
    download: async (url, _limit, consume) => consume(url.endsWith('.json') ? Buffer.from(manifest) : bytes),
  });
  const check = async (version: string) => {
    const payload = JSON.stringify({ version, mac: digest, windows: 'b'.repeat(64) });
    const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
    manifest = JSON.stringify({ payload, signature, ...validity(payload, privateKey, now, now + 1000) });
    const status = await updates.run('check');
    assert.equal(status.stage, 'ready');
    return status;
  };
  assert.equal((await check('1.0.1')).latest, '1.0.1');
  assert.equal((await check('1.1.0')).latest, '1.1.0');
  now += 500;
  assert.equal((await check('1.1.0')).latest, '1.1.0');
  now += 500;
  assert.equal((await check('1.0.1')).latest, '1.1.0');
  now += 500;
  // Once 1.1.0 has been verified, an older 1.0.1 offer cannot roll it back even after expiry.
  const rolledBack = await updates.run('check');
  assert.equal(rolledBack.stage, 'withdrawn');
  assert.equal(rolledBack.latest, undefined);
  assert.match(rolledBack.notice!, /1\.1\.0 is no longer the latest release.*To use 1\.0\.1/);
  assert.equal(rolledBack.manualDownload, true);
  // A fresh manifest at or above the persisted verified version still succeeds.
  assert.equal((await check('1.1.0')).latest, '1.1.0');
  // Restarting the app preserves the verified version floor and blocks replaying 1.0.1.
  const restarted = new Updates({
    current: '1.0.0',
    cache: join(cache, 'Updates'),
    floorFile,
    clock: () => now,
    windows: false,
    publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
    change: () => {},
    install: async () => assert.fail('Unexpected installation'),
    download: async (url, _limit, consume) => consume(url.endsWith('.json') ? Buffer.from(manifest) : bytes),
  });
  const stalePayload = JSON.stringify({ version: '1.0.1', mac: digest, windows: 'b'.repeat(64) });
  const staleSig = sign(null, Buffer.from(stalePayload), privateKey).toString('base64');
  manifest = JSON.stringify({
    payload: stalePayload,
    signature: staleSig,
    ...validity(stalePayload, privateKey, now, now + 1000),
  });
  const blocked = await restarted.run('check');
  assert.equal(blocked.stage, 'withdrawn');
  assert.equal(blocked.error, undefined);
  assert.equal(blocked.manualDownload, true);
  now += 1500;
  manifest = 'offline';
  const failed = await updates.run('check');
  assert.equal(failed.stage, 'error');
  assert.equal(failed.latest, undefined);
  assert.deepEqual(await updates.run('install'), failed);
});

test(
  'a stalled installer times out, removes the partial download and allows a retry',
  { timeout: 5000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'clockstitch-timeout-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const bytes = Buffer.from('installer'.repeat(30));
    const progressEvents: (number | undefined)[] = [];
    const digest = createHash('sha256').update(bytes).digest('hex');
    const payload = JSON.stringify({ version: '1.0.0', windows: digest, mac: digest });
    const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
    const manifest = JSON.stringify({ payload, signature, ...validity(payload, privateKey) });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let stalled = true;
    let aborted = false;
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('.json')) return new Response(manifest);
      if (!stalled) return new Response(bytes);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 1));
          controller.enqueue(bytes.subarray(1, 3));
          options.signal!.addEventListener('abort', () => {
            aborted = true;
            controller.error(Error('aborted'));
          });
        },
      });
      return new Response(body, { headers: { 'content-length': String(bytes.length) } });
    });
    let attempts = 0;
    const updates = new Updates({
      cache: temp,
      current: '0.5.0',
      windows: false,
      publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
      change: ({ stage, progress }) => {
        if (stage === 'downloading') progressEvents.push(progress);
        if (progress) {
          t.mock.timers.tick(59999);
          assert.equal(aborted, false);
          t.mock.timers.tick(1);
        }
      },
      install: async () => {
        attempts++;
        throw Error('private operating system error');
      },
    });
    const result = await updates.run('check');
    assert.equal(aborted, true);
    assert.match(result.error!, /Download timed out.*unchanged/);
    assert.equal(attempts, 0);
    assert.deepEqual(readdirSync(temp), []);
    assert.deepEqual(progressEvents, [undefined, 1]);
    stalled = false;
    assert.equal((await updates.run('check')).stage, 'ready');
    // A lock on the failed installer must not hide the original error or leak a local path.
    const locked = t.mock.method(fs, 'unlink', async () => {
      throw Error('locked: ' + temp);
    });
    syncBuiltinESMExports();
    try {
      const retry = await updates.run('install');
      assert.equal(attempts, 1);
      assert.deepEqual(
        locked.mock.calls.map(({ arguments: args }) => args[0]),
        [join(temp, 'Clockstitch.dmg.partial'), join(temp, 'Clockstitch.dmg')],
      );
      assert.equal(
        retry.error,
        'Could not install the update. Your installed version is unchanged. Try again.',
      );
    } finally {
      locked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await updates.run('check')).stage, 'ready');
    rmSync(temp, { recursive: true, force: true });
    const unavailable = await updates.run('install');
    assert.match(unavailable.error!, /installed version is unchanged/);
    assert.equal(attempts, 1);
  },
);

test('save and stop uses the store clock, rejects stale requests and keeps manual future times invalid', (t) => {
  let now = 10000;
  const db = new Tracker(':memory:', () => now);
  t.after(() => db.close());
  db.apply({ ...create, start: true });
  now = 12000;
  const edit = { kind: 'save', id: 1, projectId: 1, start: 9000, note: 'edited\nnote', end: 'now' } as const;
  assert.throws(() => db.apply({ ...edit, end: now + 1 }), /future/);
  assert.throws(() => db.apply({ ...edit, id: undefined }), /no longer running/);
  assert.equal(db.snapshot().entries[0].end, null);
  assert.deepEqual(
    { ...db.apply(edit).entries[0] },
    {
      id: 1,
      projectId: 1,
      start: 9000,
      note: edit.note,
      end: now,
    },
  );
  now += 5000;
  assert.throws(() => db.apply(edit), /no longer running/);
  assert.equal(db.snapshot().entries[0].end, 12000);
});

test('CSV size, encoding, duplicate headers, formula prefixes and failed replacements', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-csv-'));
  const store = new Tracker(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const backups = new Backups(dir, store),
    files = new TransferFiles(store, backups);
  const path = join(dir, 'sample.csv');
  writeFileSync(path, Buffer.from('Project\nCafé', 'latin1'));
  assert.throws(() => files.prepare(path), /UTF-8/);
  truncateSync(path, 64 * 1024 * 1024 + 1);
  assert.throws(() => files.prepare(path), /64 MB/);
  writeFileSync(path, 'Project\nExisting');
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'EIO']) {
    const broken = new TransferFiles(store, backups, () => {
      throw Object.assign(Error('disk'), { code });
    });
    assert.throws(() => broken.write(path), code === 'EIO' ? /disk/ : /Close it/);
    assert.equal(readFileSync(path, 'utf8'), 'Project\nExisting');
    assert.deepEqual(readdirSync(dir), ['sample.csv']);
  }
  const data = store.snapshot();
  const plan = (text: string) => planImport(text, data, Date.now());
  assert.throws(() => plan(''), /Project column/);
  assert.throws(() => plan('Project,Project\nx,y'), /Project column/);
  assert.throws(() => plan('Project\n' + 'a'.repeat(8200)), /Malformed/);
  assert.throws(() => plan('Project\n' + 'A\n'.repeat(250_001)), /too many records/);
  assert.throws(
    () => plan('Project,Start,End,Note\nZ,2024-01-02T00:00:00Z,2024-01-02T01:00:00Z,' + 'x'.repeat(501)),
    /Invalid CSV/,
  );
  const list = plan('Project\nA\nB\nC\nD\nE\nF\nG\nH\nI\nabc\nABC\nÉ\né');
  assert.deepEqual(
    list.projects.map((p) => p.color),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  assert.deepEqual(
    list.projects.map((p) => p.icon),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  const mixed = plan('Project,Color,Icon,Archived\nA,0,23,1\nB,1,2,0\nC,1,3,0\nD,,,0\nE,,,0');
  assert.deepEqual(
    mixed.projects.map((p) => p.color),
    [0, 1, 1, 0, 2],
  );
  for (const row of ['12,0', '0,24'])
    assert.throws(() => plan('Project,Color,Icon\nA,' + row), /Invalid CSV/);
  const many = plan('Project\n' + Array.from({ length: 25 }, (_, i) => 'Client ' + i).join('\n'));
  assert.deepEqual(
    many.projects.map((p) => [p.color, p.icon]),
    Array.from({ length: 25 }, (_, i) => [i % 12, i % 24]),
  );
  assert.deepEqual(
    plan(exportCSV({ ...data, projects: many.projects.map((p, id) => ({ ...p, id: id + 1 })) }, Date.now()))
      .projects,
    many.projects,
  );
  for (const prefix of ['=', '+', '-', '@', '\t', '\r', "'", '  =']) {
    const note = prefix + 'text, quoted "example"';
    const text = exportCSV(
      {
        ...data,
        projects: [{ id: 1, name: 'Test', pinned: false, color: 0, icon: 0, archived: false }],
        entries: [{ id: 1, projectId: 1, start: 1000, end: 2000, note }],
      },
      3000,
    );
    assert.ok(text.includes('"' + "'" + prefix));
    assert.equal(plan(text).entries[0].note, note);
  }
});

test('Update proofs bind both dates to the exact payload and a trusted key, including a staged successor', async (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'clockstitch-expiry-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const keys = [generateKeyPairSync('ed25519'), generateKeyPairSync('ed25519')];
  const key = keys[1].privateKey;
  const bytes = Buffer.from('verified disk image');
  const payload = JSON.stringify({
    version: '1.0.0',
    mac: createHash('sha256').update(bytes).digest('hex'),
    windows: 'b'.repeat(64),
  });
  const signature = sign(null, Buffer.from(payload), key).toString('base64');
  let now = Date.now();
  const good = validity(payload, key, now);
  let fields: object = {};
  const updates = new Updates({
    current: '0.5.0',
    publicKeys: keys.map((k) => String(k.publicKey.export({ type: 'spki', format: 'pem' }))),
    clock: () => now,
    cache,
    windows: false,
    change: () => {},
    install: async () => assert.fail('Unexpected installation'),
    download: async (url, _limit, consume) =>
      consume(url.endsWith('.json') ? Buffer.from(JSON.stringify({ payload, signature, ...fields })) : bytes),
  });
  for (fields of [
    {},
    validity(payload, key, now - 86400001),
    validity(payload, key, now + 3600000),
    validity(payload, key, now, now + 91 * 86400000),
    { ...good, expires: good.expires + 1 },
    validity(payload, keys[0].privateKey, now),
  ]) {
    assert.equal((await updates.run('check')).stage, 'error');
  }
  fields = good;
  assert.equal((await updates.run('check')).stage, 'ready');
  fields = validity(payload, key, now - 86400001);
  assert.equal((await updates.run('check')).stage, 'ready');
  now = good.expires;
  assert.match((await updates.run('install')).error!, /expired/);
  assert.equal(updates.status().latest, undefined);
  assert.deepEqual(readdirSync(cache), []);
});

test('CSV text round-trips without a spreadsheet formula prefix', () => {
  const store = new Tracker(':memory:');
  try {
    const data = store.snapshot();
    let seed = 991;
    const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0);
    const alphabet = Array.from('x ,\\"\n\r\t=+-@\'é猫🕒');
    for (let i = 0; i < 160; i++) {
      const note =
        alphabet[i % alphabet.length] +
        Array.from({ length: random() % 75 }, () => alphabet[random() % alphabet.length]).join('');
      const project = ['@A', '-B', '+C', '=D', "'E"][i % 5];
      const csv = exportCSV(
        {
          ...data,
          projects: [{ id: 1, name: project, color: 0, icon: 0, pinned: false, archived: false }],
          entries: [{ projectId: 1, id: 1, start: 1000, end: 2000, note }],
        },
        3000,
      );
      const row = parse(csv, { bom: true })[1];
      for (const cell of row) assert.doesNotMatch(cell, /^[=+@\t\r-]/);
      assert.deepEqual(planImport(csv, data, 3000).entries, [{ project, start: 1000, end: 2000, note }]);
    }
  } finally {
    store.close();
  }
});

test('a linked update cache cannot redirect installer writes or cleanup', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clockstitch-linked-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'other');
  const cache = join(root, 'Updates');
  await fs.mkdir(target);
  await fs.symlink(target, cache, process.platform === 'win32' ? 'junction' : 'dir');
  const file = join(target, 'Clockstitch.dmg');
  writeFileSync(file, 'unrelated');
  writeFileSync(file + '.partial', 'unfinished');

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const payload = JSON.stringify({ version: '1.0.0', mac: 'a'.repeat(64), windows: 'b'.repeat(64) });
  const manifest = Buffer.from(
    JSON.stringify({
      payload,
      signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
      ...validity(payload, privateKey),
    }),
  );
  const requests: string[] = [];
  const updates = new Updates({
    current: '0.5.0',
    cache,
    windows: false,
    publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
    change: () => {},
    install: async () => assert.fail('Unexpected installation'),
    download: async (url, _, consume) => {
      requests.push(url);
      await consume(manifest);
    },
  });
  const result = await updates.run('check');
  assert.equal(result.stage, 'error');
  assert.match(result.error!, /Could not download/);
  assert.deepEqual(await updates.run('install'), result);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /clockstitch-update\.json$/);
  assert.equal(readFileSync(file, 'utf8'), 'unrelated');
  assert.equal(readFileSync(file + '.partial', 'utf8'), 'unfinished');
});

for (const phase of ['download', 'failed download', 'restart verification']) {
  test(`expiry during ${phase} clears the offer without launching the installer`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'clockstitch-expiry-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    let now = Date.now();
    let installs = 0;
    const bytes = Buffer.from('dummy');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const payload = JSON.stringify({ version: '1.0.0', windows: hash, mac: hash });
    const proof = validity(payload, privateKey, now);
    const manifest = JSON.stringify({
      payload,
      signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
      ...proof,
    });
    const updates = new Updates({
      current: '0.5.0',
      windows: true,
      publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
      cache: dir,
      clock: () => now++,
      change: ({ stage }) => {
        // The first install check passes. The signature expires while the file is rehashed.
        if (stage === 'installing') now = proof.expires - 1;
      },
      install: async () => {
        installs++;
      },
      download: async (url, _, consume) => {
        if (url.endsWith('.json')) return consume(Buffer.from(manifest));
        await consume(bytes);
        if (phase !== 'restart verification') now = proof.expires;
        if (phase === 'failed download') throw Error('Download unavailable.');
      },
    });
    let result = await updates.run('check');
    if (phase === 'restart verification') {
      assert.equal(result.stage, 'ready');
      assert.deepEqual(readdirSync(dir), ['Clockstitch-Setup.exe']);
      result = await updates.run('install');
    }
    assert.equal(result.stage, 'error');
    assert.equal((await updates.run('install')).stage, 'error');
    assert.match(result.error!, /Update information expired.*GitHub Releases/);
    assert.equal(result.manualDownload, true);
    assert.equal(result.latest, undefined);
    assert.equal(installs, 0);
    assert.deepEqual(readdirSync(dir), []);
  });
}

test('A quiet release cycle does not invalidate an authenticated current version', async (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'clockstitch-current-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const payload = JSON.stringify({ version: '0.5.0', mac: 'a'.repeat(64), windows: 'b'.repeat(64) });
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
  const dates = validity(payload, privateKey, Date.now() - 100 * 86400000);
  for (const current of ['0.5.0', '0.6.0', '0.4.0']) {
    let fields = dates;
    const updates = new Updates({
      current,
      publicKeys: [String(publicKey.export({ type: 'spki', format: 'pem' }))],
      cache,
      windows: false,
      change: () => {},
      install: async () => assert.fail('Unexpected installation'),
      download: async (_url, _limit, consume) =>
        consume(Buffer.from(JSON.stringify({ payload, signature, ...fields }))),
    });
    const status = await updates.run('check');
    assert.equal(status.stage, current === '0.4.0' ? 'error' : 'current');
    assert.equal(!!status.manualDownload, current === '0.4.0');
    if (status.manualDownload) assert.match(status.error!, /GitHub Releases/);
    assert.equal((await updates.run('install')).latest, undefined);
    fields = { ...dates, expires: dates.expires + 1 };
    assert.equal((await updates.run('check')).stage, 'error');
    assert.equal(updates.status().manualDownload, undefined);
  }
});

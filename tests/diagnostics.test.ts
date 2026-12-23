import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { describeError, Diagnostics, scrub } from '../src/diagnostics';
import { Tracker } from '../src/store';

const secret = 'Acme merger';
function withStack(message: string, stack: string, extra = {}) {
  return Object.assign(Error(message), { stack }, extra);
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-diagnostics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const system = { version: '1.2.3', os: 'darwin 26.1 arm64' };
  return { dir, file: join(dir, 'diagnostics.log'), log: new Diagnostics(dir, system) };
}

test('an error keeps its type, code and code locations but never its message', () => {
  let error: Error;
  try {
    const store = new Tracker(':memory:');
    store.commit({ kind: 'create', name: secret, color: 0, icon: 0, start: false });
    store.commit({ kind: 'create', name: secret, color: 0, icon: 0, start: false });
    assert.fail();
  } catch (e) {
    error = e as Error;
  }
  const text = describeError(error);
  assert.match(text, /^Error\n {4}at .*\(src\/store\.ts:\d+/);
  assert.doesNotMatch(text, /in use/);
  const sqlite = describeError(
    Object.assign(Error("UNIQUE constraint failed near 'Acme merger'"), {
      errcode: 2067,
      code: 'ERR_SQLITE_ERROR',
    }),
  );
  assert.match(sqlite, /^Error SQLITE 2067\n/);
  assert.doesNotMatch(sqlite, /Acme|UNIQUE/);
});

test('paths in every platform format are reduced to files of this app', () => {
  const stack = (path: string) => describeError(withStack('x', `Error: x\n    at run (${path}:12:34)`));
  for (const path of [
    '/Applications/Clockstitch.app/Contents/Resources/app.asar/main.cjs',
    '/Users/jane.doe/Applications/Clockstitch.app/Contents/Resources/app.asar/main.cjs',
    'C:\\Users\\Jane Doe\\AppData\\Local\\Programs\\Clockstitch\\resources\\app.asar\\main.cjs',
    'file:///C:/Users/Jane%20Doe/app.asar/main.cjs',
    '\\\\server\\Jane Doe\\main.cjs',
  ])
    assert.equal(stack(path), 'Error\n    at run (main.cjs:12:34)', path);
  assert.equal(stack('node:internal/fs/utils'), 'Error\n    at run (node:internal/fs/utils:12:34)');
  assert.equal(
    stack('/home/jane/clockstitch/src/main/power.ts'),
    'Error\n    at run (src/main/power.ts:12:34)',
  );
  for (const path of [
    '/Users/jane/Acme merger/plan.js',
    'C:\\Acme merger\\domain.cjs',
    'node:Acme merger',
    '/Users/jane/%E0%A4%A/main.cjs',
    '/Users/jane/main.cjs/notes',
  ])
    assert.equal(stack(path), 'Error\n    at run (other code)', path);
});

test('text that imitates a stack frame inside a message is dropped', () => {
  const fake = '\n    at Acme (/Users/jane/main.cjs:1:2)\n    at Merger (main.cjs:3:4)';
  const real = '\n    at async Service.dispatch (/x/main.cjs:5:6)\n    at new Tracker (/x/main.cjs:7:8)';
  const expected = 'Error\n    at async Service.dispatch (main.cjs:5:6)\n    at new Tracker (main.cjs:7:8)';
  assert.equal(describeError(withStack('Note' + fake, 'Error: Note' + fake + real)), expected);
  assert.equal(describeError(Error('Note' + fake)).includes('Acme'), false);
  // The message changed after V8 wrote the stack, so its old text is unknown.
  const changed = describeError(withStack('Later', 'Error: Note' + fake + real));
  assert.doesNotMatch(changed, /Acme|Merger|Note/);
  assert.match(changed, /\(main\.cjs:7:8\)$/);
  assert.equal(describeError(withStack('', 'Error' + real)), expected);
});

test('names, codes, causes and thrown values cannot carry text', () => {
  const error = withStack('a', 'Error: a', { name: secret, code: secret });
  assert.equal(describeError(error), 'Error');
  assert.equal(
    describeError(withStack('a', 'Error: a', { name: 'ZodError', code: 'ENOSPC' })),
    'ZodError ENOSPC',
  );
  const cause = Error(secret, { cause: Object.assign(Error(secret), { errcode: 11 }) });
  assert.match(
    describeError(withStack('a', 'Error: a', { cause })),
    /^Error caused by Error caused by Error SQLITE 11$/,
  );
  const loop = withStack('a', 'Error: a');
  loop.cause = loop;
  assert.equal(describeError(loop).match(/caused by/g)!.length, 3);
  for (const value of [secret, 5, null, undefined, () => secret])
    assert.doesNotMatch(describeError(value), /Acme/);
  assert.equal(describeError({ message: secret, stack: secret, name: secret }), 'Error');
  const deep = 'Error: a' + '\n    at run (main.cjs:1:2)'.repeat(500);
  assert.equal(describeError(withStack('a', deep)).split('\n').length, 21);
});

test('scrubbing removes home folders, profile paths and user names in any spelling', () => {
  const mac = {
    home: '/Users/jane.doe',
    user: 'jane.doe',
    dir: '/Users/jane.doe/Library/Application Support/Clockstitch Time Tracker',
  };
  assert.equal(scrub(`open ${mac.dir}/a.sqlite`, mac), 'open <data folder>/a.sqlite');
  assert.equal(
    scrub('file:///Users/jane.doe/Library/Application%20Support/Clockstitch%20Time%20Tracker/x', mac),
    'file:<data folder>/x',
  );
  assert.equal(
    scrub('/Users/jane.doe/Desktop and /Users/other person/x', mac),
    '~/Desktop and /Users/<user>/x',
  );
  assert.equal(scrub('owner Jane.Doe, janexdoe', mac), 'owner <user>, janexdoe');
  const windows = {
    home: 'C:\\Users\\Jane (Work)',
    user: 'Jane (Work)',
    dir: 'C:\\Users\\Jane (Work)\\AppData\\Local\\Clockstitch Time Tracker',
  };
  for (const text of [
    'C:\\Users\\Jane (Work)\\AppData\\Local\\Clockstitch Time Tracker\\x',
    'c:/users/jane (work)/appdata/local/clockstitch time tracker\\x',
    'C:\\\\Users\\\\Jane (Work)\\\\AppData\\\\Local\\\\Clockstitch Time Tracker\\x',
  ])
    assert.equal(scrub(text, windows), '<data folder>\\x', text);
  assert.equal(scrub('C:\\Users\\Jane (Work)\\Desktop', windows), '~\\Desktop');
  assert.equal(
    scrub('D:\\Documents and Settings\\Bob Smith\\x \\\\Users\\Bob\\y', windows),
    'D:\\Documents and Settings\\<user>\\x \\\\Users\\<user>\\y',
  );
  assert.equal(scrub('by jane (work).', windows), 'by <user>.');
  // Very short or missing values must not blank out ordinary text.
  assert.equal(scrub('a path /x', { home: '/', user: '', dir: '/x' }), 'a path /x');
});

test('the log stays small, survives rotation and copies as readable text', (t) => {
  const { dir, file, log } = fixture(t);
  assert.match(
    log.text(),
    /^Clockstitch 1\.2\.3\ndarwin 26\.1 arm64\n\nNo crashes or storage failures recorded\.\n$/,
  );
  assert.equal(existsSync(file), false);
  log.record('main', 'renderer crashed');
  log.recordError(
    'worker',
    'automatic damaged',
    { name: 'Error', message: secret, stack: 'Error: ' + secret },
    'SQLITE 11',
  );
  const text = log.text();
  assert.match(text, /T[\d:.]+Z renderer crashed \[main, 1\.2\.3, darwin 26\.1 arm64\]\n/);
  assert.match(text, /automatic damaged \[worker, .*\]\n {2}Error SQLITE 11\n/);
  assert.doesNotMatch(text, /Acme/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  // Text written by an earlier version is cleaned again when it is copied.
  writeFileSync(file, `old ${join(homedir(), 'x')} ${userInfo().username} ${dir}\n`);
  const old = log.text();
  assert.ok(!old.includes(homedir()) && !old.includes(dir));
  assert.match(old, /old .* <user> <data folder>/);

  for (let i = 0; i < 3000; i++) log.recordError('main', 'uncaught exception ' + i, Error(secret));
  assert.ok(statSync(file).size < 70000 && statSync(file + '.old').size < 70000);
  const long = log.text();
  assert.ok(long.length < 66000);
  assert.match(long, /uncaught exception 2999/);
  assert.match(long.split('\n')[3], /^\S+Z uncaught/);

  // Recording is best effort. A missing folder must never cause another error.
  rmSync(dir, { recursive: true });
  log.record('main', 'renderer crashed');
  assert.match(log.text(), /No crashes/);
  assert.throws(() => readFileSync(file));
});

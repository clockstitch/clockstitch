// Instrument a disposable checkout before esbuild strips TypeScript and JSX.
// Normal builds, installers and the existing Node coverage gates are unchanged.
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInstrumenter } from 'istanbul-lib-instrument';
import coverage from 'istanbul-lib-coverage';
import report from 'istanbul-lib-report';
import reports from 'istanbul-reports';

const output = resolve('.cache/coverage');
await mkdir(output, { recursive: true });
const work = await mkdtemp(resolve('.cache/instrumented-'));
const raw = join(work, 'counters');
const map = coverage.createCoverageMap({});
function run(...args) {
  const result = spawnSync(process.execPath, args, {
    cwd: work,
    env: { ...process.env, CLOCKSTITCH_COVERAGE_DIR: raw, CLOCKSTITCH_ORIGINAL_SOURCE: resolve('src') },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(args.join(' ') + ' failed');
}
try {
  await mkdir(raw);
  for (const path of [
    'tests',
    'src',
    'scripts',
    'skills',
    'assets',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'CHANGELOG.md',
  ])
    await cp(path, join(work, path), { recursive: true });
  await symlink(resolve('node_modules'), join(work, 'node_modules'), 'junction');
  const sources = (await readdir('src', { recursive: true })).filter(
    (name) => /\.tsx?$/.test(name) && !name.endsWith('.d.ts'),
  );
  const instrumenter = createInstrumenter({
    esModules: true,
    parserPlugins: ['typescript', 'jsx'],
    coverageGlobalScope: 'globalThis',
    coverageGlobalScopeFunc: false,
  });
  for (const name of sources) {
    const original = resolve('src', name);
    const source = instrumenter.instrumentSync(await readFile(original, 'utf8'), original);
    map.addFileCoverage(instrumenter.lastFileCoverage());
    await writeFile(join(work, 'src', name), source);
  }

  // Keep counter files private to this run. Child processes and worker threads
  // each have a separate global object, so give each one a fresh output file.
  await writeFile(
    join(work, 'src', 'record.mjs'),
    `
    import { writeFileSync } from 'node:fs';
    import { randomUUID } from 'node:crypto';
    import { join } from 'node:path';
    process.once('exit', () => {
      writeFileSync(join(${JSON.stringify(raw)}, randomUUID() + '.json'), JSON.stringify(globalThis.__coverage__));
    });
  `,
  );
  async function record(name) {
    const path = join(work, 'src', name);
    // Modules in src/main and src/ui are one folder below the recorder.
    const recorder = (dirname(name) === '.' ? './' : '../') + 'record.mjs';
    await writeFile(path, `import '${recorder}';\n` + (await readFile(path, 'utf8')));
  }
  const entryPoints = ['main.ts', 'backup-worker.ts', 'connector.ts'];
  for (const name of entryPoints) await record(name);
  run('scripts/build.mjs');
  run('tests/renderer-cases.mjs');

  // Only add the Node recorder to shared modules after bundling the browser code.
  for (const name of sources)
    if (name.endsWith('.ts') && name !== 'preload.ts' && !entryPoints.includes(name)) await record(name);
  const tests = (await readdir('tests')).filter((file) => /\.test\.(mjs|ts)$/.test(file));
  run('--import', 'tsx', '--test', ...tests.map((file) => join('tests', file)));
  run('tests/desktop.mjs');
  run('tests/desktop-audit.mjs');
  run('tests/desktop-edges.mjs');
  run('tests/timer-corrections.mjs');
  run('tests/billing-desktop.mjs');
  run('tests/billing-periods.mjs');
  run('tests/report-options.mjs');
  run('tests/tracking-only.mjs');
  run('tests/finding-desktop.mjs');
  run('tests/unsaved-desktop.mjs');
  run('tests/reminders-desktop.mjs');

  for (const file of await readdir(raw)) map.merge(JSON.parse(await readFile(join(raw, file), 'utf8')));
  const context = report.createContext({ dir: output, coverageMap: map });
  for (const format of ['text', 'json', 'json-summary', 'html', 'lcovonly'])
    reports.create(format).execute(context);
  console.log('Coverage report:', join(output, 'index.html'));
  for (const file of map.files())
    if (!map.fileCoverageFor(file).toSummary().statements.covered)
      throw Error('No coverage recorded for ' + file);
} catch (error) {
  // Keep the ordinary failure evidence after removing the disposable build.
  const failures = join(work, '.cache/test-failures');
  if (await readdir(failures).catch(() => false))
    await cp(failures, join(output, 'test-failures'), { recursive: true });
  throw error;
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 3 });
}

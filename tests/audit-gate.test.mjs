import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { npmFindings, osvFindings, review, shippedPackages } from '../scripts/audit-gate.mjs';
import { retryOnce } from '../scripts/verify-signatures.mjs';
import exceptions from '../scripts/advisory-exceptions.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };

const id = 'GHSA-rwwr-mcmf-whxp';
const other = 'GHSA-2222-3333-4444';
const now = Date.parse('2027-01-10T12:00:00Z');
const exception = { id, package: 'builder', reason: 'Reads our own files.', expires: '2027-01-31' };
const shipped = shippedPackages({
  packages: {
    '': {},
    'node_modules/app': {},
    'node_modules/app/node_modules/@scope/nested': {},
    'node_modules/alias': { name: 'real-name' },
    'node_modules/either': { devOptional: true },
    'node_modules/electron': { dev: true },
    'node_modules/builder': { dev: true },
  },
});
const advisory = (name, severity = 'high', ghsa = id) => ({
  name,
  title: 'Unsafe parser',
  url: 'https://github.com/advisories/' + ghsa,
  severity,
});
const npmReport = (vulnerabilities) => ({ auditReportVersion: 2, vulnerabilities });
const entry = (name, via, severity = 'high') => ({ [name]: { name, severity, via } });
const osvReport = (name, ids, ecosystem = 'npm') => ({
  results: [
    {
      packages: [
        {
          package: { name, ecosystem },
          vulnerabilities: ids.map((id) => ({ id, summary: 'Unsafe parser' })),
        },
      ],
    },
  ],
});
const builder = npmReport({
  ...entry('builder', [advisory('builder')]),
  ...entry('packager', ['builder']),
});
const problems = (findings, list, at = now) => review(findings, list, shipped, at).problems;

test('a reviewed exception for a build-only package passes both scans', () => {
  for (const findings of [npmFindings(builder), osvFindings(osvReport('builder', [id]), 1)]) {
    assert.match(problems(findings, []).join(), /GHSA-rwwr-mcmf-whxp in builder/);
    const { problems: left, accepted } = review(findings, [exception], shipped, now);
    assert.deepEqual(left, []);
    assert.match(accepted.join(), /until 2027-01-31\. Reads our own files/);
  }
  assert.deepEqual(problems(npmFindings(npmReport({})), []), []);
  assert.deepEqual(problems(osvFindings({ results: [] }, 0), []), []);
});

test('an exception never covers another advisory, package or ecosystem', () => {
  const second = npmReport(entry('builder', [advisory('builder'), advisory('builder', 'critical', other)]));
  assert.match(problems(npmFindings(second), [exception]).join(), /^Advisory GHSA-2222-3333-4444/);
  const moved = npmReport(entry('packager', [advisory('packager')]));
  assert.match(problems(npmFindings(moved), [exception]).join('\n'), /matches nothing[\s\S]*in packager/);
  const both = osvFindings(osvReport('builder', [id, 'MAL-2027-1']), 1);
  assert.match(problems(both, [exception]).join(), /^Advisory MAL-2027-1/);
  const python = osvFindings(osvReport('builder', [id], 'PyPI'), 1);
  assert.equal(problems(python, [exception]).length, 2);
});

test('packages that ship in the app cannot have an exception', () => {
  assert.deepEqual([...shipped.names].sort(), ['@scope/nested', 'app', 'either', 'electron', 'real-name']);
  for (const name of shipped.names) {
    const findings = npmFindings(npmReport(entry(name, [advisory(name)])));
    const result = problems(findings, [{ ...exception, package: name }]).join('\n');
    assert.match(result, /ships in the app/);
    assert.match(result, /Advisory GHSA-rwwr-mcmf-whxp/);
  }
  assert.throws(() => shippedPackages({ packages: { 'node_modules/a': { dev: true } } }), /runtime packages/);
});

test('expired, unused, duplicate and incomplete exceptions fail', () => {
  const findings = npmFindings(builder);
  const lastMoment = Date.parse('2027-01-31T23:59:59Z');
  assert.deepEqual(problems(findings, [exception], lastMoment), []);
  assert.match(problems(findings, [exception], lastMoment + 1000).join('\n'), /expired[\s\S]*Advisory/);
  assert.match(problems([], [exception]).join(), /matches nothing/);
  assert.match(problems(findings, [exception, exception]).join(), /listed twice/);
  for (const change of [
    { reason: ' ' },
    { reason: undefined },
    { id: 'CVE-2026-1' },
    { id: '*' },
    { note: 'extra' },
    { expires: '2027-02-30' },
    { expires: 'never' },
    { expires: '2028-01-01' },
  ])
    assert.equal(problems(findings, [{ ...exception, ...change }]).length, 2, JSON.stringify(change));
  assert.throws(() => review(findings, {}, shipped, now), /list/);
});

test('npm blocks high and critical advisories and OSV blocks every advisory', () => {
  for (const [severity, count] of [
    ['low', 0],
    ['moderate', 0],
    ['high', 1],
    ['critical', 1],
    ['unheard-of', 1],
  ]) {
    const report = npmReport(entry('builder', [advisory('builder', severity)], severity));
    assert.equal(problems(npmFindings(report), []).length, count, severity);
  }
  const unclear = npmReport({ ...entry('one', ['two']), ...entry('two', ['one']) });
  assert.equal(problems(npmFindings(unclear), []).length, 2);
});

test('incomplete scan results fail instead of passing', () => {
  for (const report of [
    null,
    {},
    { message: 'registry error' },
    { auditReportVersion: 3, vulnerabilities: {} },
  ])
    assert.throws(() => npmFindings(report), /no report/);
  assert.throws(() => osvFindings({ results: [] }, 127), /did not finish/);
  assert.throws(() => osvFindings({}, 0), /did not finish/);
  assert.throws(() => osvFindings({ results: [] }, 1), /does not match/);
  assert.throws(() => osvFindings(osvReport('builder', [id]), 0), /does not match/);
});

test('checked-in exceptions stay off packages used by the app', () => {
  const { names } = shippedPackages(lock);
  for (const { package: name } of exceptions) assert(!names.has(name), name);
  for (const name of ['react', 'zod', '@modelcontextprotocol/sdk', 'csv-parse', 'electron'])
    assert(names.has(name), name);
});

test('packages imported by the app are runtime dependencies', () => {
  // Instrumentation reprints the sources, so read the originals.
  const sources = process.env.CLOCKSTITCH_ORIGINAL_SOURCE ?? 'src';
  const files = readdirSync(sources, { recursive: true }).filter((name) => /\.tsx?$/.test(name));
  const imported = new Set();
  for (const name of files) {
    const source = readFileSync(join(sources, name), 'utf8');
    for (const [, module] of source.matchAll(
      /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*'([^'.\s][^'\s]*)'/g,
    ))
      if (!module.startsWith('node:') && module !== 'electron')
        imported.add(module.match(/^(?:@[^/]+\/)?[^/]+/)[0]);
  }
  assert(imported.has('react') && imported.has('@modelcontextprotocol/sdk'));
  for (const name of imported) assert(Object.hasOwn(pkg.dependencies, name), name);
});

test('signature checks retry once and still fail when the failure repeats', async () => {
  for (const [results, passed, runs, waits] of [
    [[true], true, 1, 0],
    [[false, true], true, 2, 1],
    [[false, false, true], false, 2, 1],
  ]) {
    let ran = 0;
    let waited = 0;
    const result = await retryOnce(
      () => results[ran++],
      () => waited++,
    );
    assert.deepEqual([result, ran, waited], [passed, runs, waits]);
  }
});

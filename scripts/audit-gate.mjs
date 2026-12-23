// Fails on dependency advisories unless advisory-exceptions.json has a reviewed, current exception.
//   node scripts/audit-gate.mjs npm               runs npm audit and blocks high and critical advisories
//   node scripts/audit-gate.mjs osv REPORT CODE   reads OSV-Scanner JSON and blocks every advisory
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { npm } from './run-npm.mjs';

const advisoryId = /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/;
const day = 86_400_000;
const maxDays = 90;

// Packages in the app: everything `dependencies` installs, plus the Electron runtime.
export function shippedPackages(lock) {
  const folders = new Set();
  const names = new Set(['electron']);
  for (const [folder, entry] of Object.entries(lock.packages)) {
    if (!folder || entry.dev) continue;
    folders.add(folder);
    names.add(entry.name ?? folder.split('node_modules/').pop());
  }
  if (!folders.size) throw Error('Expected runtime packages in package-lock.json.');
  return { folders, names };
}

export function npmFindings(report) {
  const packages = report?.vulnerabilities;
  if (report?.auditReportVersion !== 2 || !packages) throw Error('npm audit returned no report.');
  const blocking = (severity) => !['info', 'low', 'moderate'].includes(severity);
  const findings = [];
  for (const { via } of Object.values(packages)) {
    for (const item of via) {
      if (typeof item === 'string') continue;
      findings.push({
        id: String(item.url ?? item.source)
          .split('/')
          .pop(),
        ecosystem: 'npm',
        package: item.name,
        title: item.title,
        blocking: blocking(item.severity),
      });
    }
  }
  // A package can be listed only because of a dependency. Never drop one whose cause is unclear.
  const explained = (name, seen = new Set()) => {
    if (seen.has(name)) return false;
    seen.add(name);
    return (packages[name]?.via ?? []).some((item) =>
      typeof item === 'string' ? explained(item, seen) : blocking(item.severity),
    );
  };
  for (const { name, severity } of Object.values(packages)) {
    if (blocking(severity) && !explained(name))
      findings.push({ id: 'unknown', ecosystem: 'npm', package: name, title: severity, blocking: true });
  }
  return findings;
}

// The scanner exits with 1 when it finds an advisory and 0 when it finds none.
export function osvFindings(report, code) {
  if (!Array.isArray(report?.results) || ![0, 1].includes(code)) throw Error('OSV-Scanner did not finish.');
  const findings = report.results.flatMap(({ packages }) =>
    packages.flatMap((item) =>
      item.vulnerabilities.map(({ id, summary }) => ({
        id,
        ecosystem: item.package.ecosystem,
        package: item.package.name,
        title: summary ?? '',
        blocking: true,
      })),
    ),
  );
  if ((code === 1) !== findings.length > 0) throw Error('OSV-Scanner result does not match its report.');
  return findings;
}

function exceptionProblem(item, shipped, now) {
  const fields = ['id', 'package', 'reason', 'expires'];
  if (
    Object.keys(item).sort().join() !== [...fields].sort().join() ||
    fields.some((field) => typeof item[field] !== 'string' || !item[field].trim()) ||
    !advisoryId.test(item.id)
  )
    return 'needs a GHSA id, package, reason and expires date';
  if (shipped.names.has(item.package)) return 'covers a package that ships in the app';
  const expires = Date.parse(item.expires + 'T00:00:00Z');
  if (Number.isNaN(expires) || new Date(expires).toISOString().slice(0, 10) !== item.expires)
    return 'needs an expires date as YYYY-MM-DD';
  // The exception still applies on its expiry date, in UTC.
  if (now >= expires + day) return 'expired on ' + item.expires;
  if (expires - now > maxDays * day) return 'must expire within ' + maxDays + ' days';
}

export function review(findings, exceptions, shipped, now = Date.now()) {
  if (!Array.isArray(exceptions)) throw Error('Expected a list of advisory exceptions.');
  const problems = [];
  const accepted = [];
  const covered = new Set();
  const seen = new Set();
  for (const item of exceptions) {
    const label = 'Exception ' + item.id + ' for ' + item.package;
    const key = item.id + ' ' + item.package;
    const problem = seen.has(key) ? 'is listed twice' : exceptionProblem(item, shipped, now);
    seen.add(key);
    if (problem) {
      problems.push(label + ' ' + problem + '.');
      continue;
    }
    const matches = findings.filter(
      (found) => found.ecosystem === 'npm' && found.id === item.id && found.package === item.package,
    );
    if (!matches.length) problems.push(label + ' matches nothing. Remove it.');
    else accepted.push(label + ' until ' + item.expires + '. ' + item.reason);
    for (const found of matches) covered.add(found);
  }
  const open = findings.filter((found) => found.blocking && !covered.has(found));
  for (const line of new Set(open.map((found) => `${found.id} in ${found.package}. ${found.title}`)))
    problems.push('Advisory ' + line);
  return { problems, accepted };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const [source, file, code] = process.argv.slice(2);
  let findings;
  if (source === 'npm') {
    const { stdout } = npm('audit --include=dev --json', { stdio: ['ignore', 'pipe', 'inherit'] });
    findings = npmFindings(JSON.parse(stdout));
  } else if (source === 'osv' && file && code) {
    findings = osvFindings(read(file), Number(code));
  } else throw Error('Usage: node scripts/audit-gate.mjs npm | osv REPORT CODE');
  const { problems, accepted } = review(
    findings,
    read('scripts/advisory-exceptions.json'),
    shippedPackages(read('package-lock.json')),
  );
  for (const line of accepted) console.log('Accepted: ' + line);
  for (const line of problems) console.error('Blocked: ' + line);
  if (problems.length) process.exitCode = 1;
  else console.log('No blocking advisories in the ' + source + ' report.');
}

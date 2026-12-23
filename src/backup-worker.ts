import { databasePath } from './profile';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Tracker } from './store';
import { BackupCopies, Backups } from './backups';
import { recoverDatabase } from './recovery';
import { TransferFiles } from './transfer-files';
import type { Data } from './model';
import type { BackupJob, CopyJob, CopyReply, WorkerFailure, WorkerReply, WorkerSetup } from './backup-client';
import { classify, plainMessage } from './failures';
import { detectTimeZone } from './time-zone';
import { loadPeriod, report } from './billing-report';
import { loadMeters } from './budget';
import { notedEntries, reportCsvBlocks } from './billing-csv';

const { dir, role }: WorkerSetup = workerData;
const port = parentPort!;

function reportFailure(event: string, error: unknown) {
  const { kind, code } = classify(error);
  // An error can carry values that cannot be sent to another thread.
  const sent = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : {};
  port.postMessage({ failure: { event: event + ' ' + kind, code, error: sent } satisfies WorkerFailure });
}

function openProfile() {
  const store = new Tracker(databasePath(dir));
  const backups = new Backups(dir, store, Date.now, {
    status: undefined,
    select() {},
    // Tell the client at once, so a crash later in this job cannot lose the copy.
    flush(copy) {
      if (copy) port.postMessage({ copy });
      return false;
    },
  });
  backups.onFailure = (error) => reportFailure('automatic', error);
  const transfers = new TransferFiles(store, backups);
  let cache: { version: ReturnType<Tracker['version']>; data: Data } | undefined;
  function current() {
    const version = store.version();
    // Share one live window across reports, meters and automatic backup checks.
    const since = store.currentSince();
    if (!cache || cache.version !== version || cache.data.since !== since)
      cache = { version, data: store.reportData(since) };
    return cache.data;
  }
  const reports = {
    current,
    entriesBetween: store.entriesBetween.bind(store),
    trackedUsage: store.trackedUsage.bind(store),
    billedCharges: store.billedCharges.bind(store),
    projectTimes: store.projectTimes.bind(store),
    workDigest: store.workDigest.bind(store),
  };
  const forget = () => {
    cache = undefined;
  };
  return { store, backups, transfers, reports, forget };
}

function runDatabase() {
  let profile = openProfile();
  try {
    profile.backups.clearInterrupted();
  } catch {
    /* An inaccessible folder is reported by status and retried by automatic. */
  }
  function execute(job: BackupJob, committing: () => void): WorkerReply {
    const { store, backups, transfers, reports, forget } = profile;
    switch (job.kind) {
      case 'meters':
        return { meters: store.readTransaction(() => loadMeters(reports, job.now)) };
      case 'search':
        return { search: store.readTransaction(() => store.search(job.query)) };
      case 'billing-report': {
        const now = Date.now();
        const data = store.readTransaction(() => loadPeriod(reports, job.query, 'report', now));
        return { report: report(data, job.query, now) };
      }
      case 'billing-csv': {
        const now = Date.now();
        const { query, hidden, trackingOnly } = job;
        const { data, notes } = store.readTransaction(() => {
          const data = loadPeriod(reports, query, trackingOnly ? 'tracking' : 'export', now);
          return { data, notes: job.notes ? store.notes(notedEntries(data, query)) : undefined };
        });
        transfers.writeCsv(job.file, reportCsvBlocks(data, query, now, hidden, trackingOnly, notes));
        return {};
      }
      case 'csv-write':
        return { transfer: transfers.write(job.file) };
      case 'csv-read':
        return { transfer: transfers.prepare(job.file) };
      case 'csv-commit':
        forget();
        committing();
        return { transfer: transfers.commit(), status: backups.status() };
      case 'csv-cancel':
        transfers.cancel();
        return {};
      case 'list':
        return { status: backups.status() };
      case 'automatic':
        return backups.automatic(reports.current()) ? { status: backups.status() } : {};
      case 'close':
        backups.automatic(reports.current());
        return {};
      case 'folder':
        backups.ensure();
        return {};
      case 'create':
        backups.create('manual');
        return { status: backups.status() };
      case 'delete':
        backups.remove(job.file);
        return { status: backups.status() };
      case 'preview':
        return { preview: backups.select(job.file, job) };
      case 'external':
        return { preview: backups.preview(job.file, job) };
      case 'restore':
        // Main prevents all mutations and timer approvals until this completes.
        forget();
        backups.restore(job.token, job.resume, { revision: job.revision, pending: null }, committing);
        return { restored: true, status: backups.status() };
      case 'recover': {
        const selected = backups.damagedRestore;
        if (!selected) throw Error('Review the backup again before restoring.');
        store.close();
        try {
          recoverDatabase(dir, selected.file, (source) => {
            if (source.checksum !== selected.checksum)
              throw Error('The file changed. Choose the backup again.');
            committing();
            return selected.resume ? 'resume' : 'stop';
          });
        } finally {
          // After an interrupted recovery the file can be missing. Opening it
          // would create an empty database in its place.
          if (existsSync(databasePath(dir))) profile = openProfile();
        }
        return { restored: true, status: profile.backups.status() };
      }
      default:
        throw Error('Unsupported backup operation.');
    }
  }
  return (id: number, job: BackupJob) => {
    let reply: WorkerReply;
    try {
      reply = execute(job, () => port.postMessage({ id, committing: true }));
    } catch (error) {
      const { backups } = profile;
      const search = job.kind === 'search';
      const report =
        search || job.kind === 'billing-report' || job.kind === 'meters' || job.kind === 'billing-csv';
      const { kind } = classify(error);
      if (kind !== 'other' || report) reportFailure(job.kind, error);
      if (kind === 'damaged' && report) {
        backups.noteDamage(error);
        reply = { error: plainMessage(error as Error) };
      } else if (job.kind === 'billing-csv')
        reply = {
          error:
            'Could not save the ' +
            (job.trackingOnly ? 'time' : 'billing') +
            ' CSV. Check the file name and folder permissions.',
        };
      else if (search) reply = { error: 'Could not search your time entries. Try again.' };
      else if (report) reply = { error: 'Could not calculate this report. Try again.' };
      else {
        reply = backups.failure(error);
        if (job.kind === 'restore' && backups.damagedRestore) reply.damaged = true;
      }
    }
    if (job.kind === 'close') profile.store.close();
    port.postMessage({ id, reply });
    if (job.kind === 'close') port.close();
  };
}

function runCopies() {
  const copies = new BackupCopies(join(dir, 'Backups'), Date.now);
  return (id: number, job: CopyJob) => {
    const reply: CopyReply = {};
    try {
      if (job.kind === 'select') copies.select(job.folder, job.cleanup);
      else if (job.kind === 'queue') copies.queue(job.records);
      else if (job.kind === 'flush') reply.changed = copies.flush();
    } catch (error) {
      reply.error = error instanceof Error ? plainMessage(error) : 'Could not change the backup destination.';
    }
    port.postMessage({ id, reply: { ...reply, status: copies.status } });
  };
}

const run = (role === 'copies' ? runCopies() : runDatabase()) as (id: number, job: unknown) => void;
port.on('message', (message: { id: number; job: unknown } | { timeZone: true }) => {
  if ('timeZone' in message) detectTimeZone();
  else run(message.id, message.job);
});

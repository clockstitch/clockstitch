import { databasePath } from './profile';
import { parentPort, workerData } from 'node:worker_threads';
import { Tracker } from './store';
import { Backups } from './backups';
import { TransferFiles } from './transfer-files';
import type { Data } from './model';
import type { BackupJob, Request, WorkerReply } from './backup-client';
import { loadPeriod, report } from './billing-report';
import { loadMeters } from './budget';
import { reportCsvBlocks } from './billing-csv';

const dir: string = workerData;
const store = new Tracker(databasePath(dir));
const backups = new Backups(dir, store);
const transfers = new TransferFiles(store, backups);
try {
  backups.clearInterrupted();
} catch {
  /* An inaccessible folder is reported by status and retried by automatic. */
}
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
};
function check() {
  return backups.automatic(current());
}
function execute(job: BackupJob): WorkerReply {
  switch (job.kind) {
    case 'meters':
      return { meters: store.readTransaction(() => loadMeters(reports, job.now)) };
    case 'search':
      return { search: store.readTransaction(() => store.search(job.query)) };
    case 'billing-report': {
      const data = store.readTransaction(() => loadPeriod(reports, job.query));
      return { report: report(data, job.query, Date.now()) };
    }
    case 'billing-csv': {
      const data = store.readTransaction(() =>
        loadPeriod(reports, job.query, job.trackingOnly ? 'tracking' : 'export'),
      );
      transfers.writeCsv(
        job.file,
        reportCsvBlocks(data, job.query, Date.now(), job.hidden, job.trackingOnly),
      );
      return {};
    }
    case 'csv-write':
      return { transfer: transfers.write(job.file) };
    case 'csv-read':
      return { transfer: transfers.prepare(job.file) };
    case 'csv-commit':
      cache = undefined;
      return { transfer: transfers.commit(), status: backups.status() };
    case 'csv-cancel':
      transfers.cancel();
      return {};
    case 'destination':
      backups.setDestination(job.folder, job.cleanup);
      return { status: backups.status() };
    case 'list':
      return { status: backups.status() };
    case 'automatic':
      return check() ? { status: backups.status() } : {};
    case 'close':
      check();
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
      cache = undefined;
      backups.restore(job.token, job.resume, { revision: job.revision, pending: null });
      return { restored: true, status: backups.status() };
  }
}
const port = parentPort!;
port.on('message', ({ id, job }: Request) => {
  let reply: WorkerReply;
  try {
    reply = execute(job);
  } catch (error) {
    reply =
      job.kind === 'billing-report' || job.kind === 'meters'
        ? { error: 'Could not calculate this report. Try again.' }
        : job.kind === 'search'
          ? { error: 'Could not search time entries. Try again.' }
          : job.kind === 'billing-csv'
            ? {
                error:
                  'Could not save the ' +
                  (job.trackingOnly ? 'time' : 'billing') +
                  ' CSV. Check the file name and folder permissions.',
              }
            : backups.failure(error);
  }
  if (job.kind === 'close') store.close();
  port.postMessage({ id, reply });
  if (job.kind === 'close') port.close();
});

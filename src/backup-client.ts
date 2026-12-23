import { lstatSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { CopyRecord } from './backups';
import type { BackupReply, BackupStatus, CopyStatus } from './model';
import type { BillingQuery, BillingReport } from './billing-report';
import type { LiveMeter } from './budget';
import type { SearchPage, SearchQuery } from './entry-search';
import { within, WorkerHost, type StopReason } from './worker-host';

export type WorkerReply = BackupReply & {
  report?: BillingReport;
  meters?: LiveMeter[];
  search?: SearchPage;
};

export type BackupJob =
  | { kind: 'billing-report'; query: BillingQuery }
  | {
      kind: 'billing-csv';
      query: BillingQuery;
      file: string;
      hidden: boolean;
      trackingOnly?: boolean;
      notes?: boolean;
    }
  | { kind: 'meters'; now: number }
  | { kind: 'search'; query: SearchQuery }
  | { kind: 'csv-read' | 'csv-write'; file: string }
  | { kind: 'csv-commit' | 'csv-cancel' }
  | { kind: 'automatic' | 'close' | 'list' | 'create' | 'folder' }
  | { kind: 'destination'; folder: string | null; cleanup: boolean }
  | { kind: 'delete'; file: string }
  | { kind: 'preview' | 'external'; file: string; revision: number }
  | { kind: 'restore'; token: string; resume: boolean; revision: number }
  // Finish a restore that found the live database damaged. Only valid while
  // the main process has its own connection closed.
  | { kind: 'recover' };
export type CopyJob =
  | { kind: 'status' | 'flush' }
  | { kind: 'queue'; records: CopyRecord[] }
  | { kind: 'select'; folder: string | null; cleanup: boolean };
export type CopyReply = { status?: CopyStatus; changed?: boolean; error?: string; stopped?: StopReason };
export type WorkerSetup = { dir: string; role: 'database' | 'copies' };
export type WorkerFailure = { event: string; code?: string; error: unknown };

function stoppedMessage(job: BackupJob, reason: StopReason) {
  switch (job.kind) {
    // Only shown if the database confirms that nothing was committed.
    case 'restore':
      return 'The backup process stopped before the restore finished. Your current data is unchanged.';
    case 'csv-commit':
      return 'The backup process stopped before the import finished. Nothing was imported.';
    case 'recover':
      return 'The backup process stopped during the restore. Your original files are still in the data folder or in its Recovery folder. Reopen Clockstitch.';
    case 'csv-read':
    case 'csv-write':
    case 'billing-csv':
    case 'external':
      if (reason === 'timeout')
        return 'The file’s folder is not responding. Check its drive or network connection and try again.';
  }
  return reason === 'timeout'
    ? 'The backup process stopped responding. Try again.'
    : 'The backup process stopped. Check your backups and try again.';
}
const notResponding =
  'The backup folder is not responding. New backups are saved on this computer. Clockstitch will retry.';

const defaultLimits = {
  // A large backup can take a while to reach a slow drive.
  copy: 120_000,
  // Long enough for an ordinary copy to finish before the reply.
  grace: 5000,
  // The main process waits up to eight seconds before it quits.
  close: 6500,
};

// One worker owns the database and the local Backups folder. Another only
// touches the folder for extra copies, which can be a disconnected drive.
export class BackupClient {
  readonly folder: string;
  // Extra copies can finish after the request that created them.
  onStatus?: (status: BackupStatus) => void;
  onFailure?: (failure: WorkerFailure) => void;
  private database: WorkerHost<BackupJob, WorkerReply>;
  private copies: WorkerHost<CopyJob, CopyReply>;
  private created: CopyRecord[] = [];
  private destination?: CopyStatus;
  private loaded = false;
  private flushing?: Promise<boolean>;
  private announcing = false;
  private closing = false;
  // Saving the list of files to copy never touches the extra folder.
  private queuing = false;
  private stale = false;
  // A folder that hung. Leave it alone until its stopped worker has exited.
  private unresponsive?: string;
  constructor(
    private dir: string,
    workerPath = join(__dirname, 'backup-worker.cjs'),
    private timeoutMs = 30_000,
    private limits = defaultLimits,
  ) {
    this.folder = join(dir, 'Backups');
    const failed = (event: string) => (error: Error) => this.onFailure?.({ event, error });
    this.database = new WorkerHost<BackupJob, WorkerReply>({
      path: workerPath,
      data: { dir, role: 'database' } satisfies WorkerSetup,
      timeout: () => this.timeoutMs,
      stopped: (job, reason) => ({ error: stoppedMessage(job, reason) }),
      message: ({ copy, failure }) => {
        if (copy) this.created.push(copy as CopyRecord);
        if (failure) this.onFailure?.(failure as WorkerFailure);
      },
      failed: failed('backup worker'),
    });
    this.copies = new WorkerHost<CopyJob, CopyReply>({
      path: workerPath,
      data: { dir, role: 'copies' } satisfies WorkerSetup,
      timeout: ({ kind }) => (kind === 'flush' ? limits.copy : this.timeoutMs),
      stopped: (_, reason) => ({ stopped: reason }),
      failed: failed('copy worker'),
    });
  }
  // A stopped worker still waits for a drive. Its thread would keep the app
  // from exiting, because Node waits for every worker before it ends.
  get blocked() {
    return this.database.stuck || this.copies.stuck;
  }
  async terminate(closed = false) {
    await Promise.all([this.database.stop(1000, closed), this.copies.stop(1000)]);
  }
  // Workers cache the time zone they started in.
  refreshTimeZone() {
    this.database.notify({ timeZone: true });
    this.copies.notify({ timeZone: true });
  }
  run(job: BackupJob): Promise<WorkerReply> {
    if (job.kind === 'destination') return this.choose(job.folder, job.cleanup);
    if (job.kind === 'close') return this.close();
    return this.perform(job, job.kind === 'create' || job.kind === 'automatic' ? this.limits.grace : 0);
  }
  private async perform(job: BackupJob, wait: number): Promise<WorkerReply> {
    const reply = await this.database.run(job);
    const automatic = job.kind === 'automatic';
    let changed = false;
    const copying = automatic || this.created.length ? this.flush() : undefined;
    if (copying) {
      const result = wait ? await within(copying, wait) : undefined;
      if (result === undefined) this.announce(copying);
      else changed = result;
    }
    if (automatic) {
      // Replace an earlier error in the window once a check works again.
      const recovered = this.stale && !reply.error;
      this.stale = !!reply.error;
      if ((changed || recovered) && !reply.status)
        reply.status = (await this.database.run({ kind: 'list' })).status;
    }
    return this.withDestination(reply);
  }
  private async withDestination(reply: WorkerReply) {
    if (reply.status) {
      await this.load();
      if (this.destination) reply.status.destination = this.destination;
    }
    return reply;
  }
  private announce(copying: Promise<boolean>) {
    if (this.announcing) return;
    this.announcing = true;
    void copying.then(async (changed) => {
      this.announcing = false;
      if (!changed || this.closing) return;
      const { status } = await this.perform({ kind: 'list' }, 0);
      if (status) this.onStatus?.(status);
    });
  }
  // Most people have no extra copies. Start the second worker only when needed.
  private async load() {
    if (this.loaded) return;
    if (!lstatSync(join(this.dir, 'backup-destination.json'), { throwIfNoEntry: false })) return;
    const { status, stopped } = await this.copies.run({ kind: 'status' });
    if (this.loaded || stopped) return;
    this.destination = status;
    this.loaded = true;
  }
  private flush() {
    this.flushing ??= this.copy().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }
  // Returns true if the status shown to people changed.
  private async copy() {
    let changed = false;
    do {
      await this.load();
      const records = this.created.splice(0);
      const folder = this.destination?.folder;
      if (!folder) return changed;
      if (records.length) {
        this.queuing = true;
        const { stopped } = await this.copies.run({ kind: 'queue', records });
        this.queuing = false;
        if (stopped) {
          this.created.unshift(...records);
          return changed;
        }
      }
      if (this.closing || (this.unresponsive === folder && this.copies.stuck)) return changed;
      const reply = await this.copies.run({ kind: 'flush' });
      if (reply.stopped) {
        if (reply.stopped === 'timeout') this.unresponsive = folder;
        changed ||= this.destination!.warning !== notResponding;
        this.destination = { ...this.destination!, warning: notResponding };
      } else {
        this.unresponsive = undefined;
        changed ||= !!reply.changed || this.destination!.warning !== (reply.status?.warning ?? '');
        this.destination = reply.status;
      }
    } while (this.created.length);
    return changed;
  }
  private async choose(folder: string | null, cleanup: boolean): Promise<WorkerReply> {
    if (folder) {
      const { error, status } = await this.database.run({ kind: 'folder' });
      if (error) return this.withDestination({ error, status });
    }
    // Never leave someone waiting for the folder they want to replace.
    if (this.flushing && (await within(this.flushing, this.limits.grace)) === undefined) {
      this.copies.abandon();
      await this.flushing;
    }
    const reply = await this.copies.run({ kind: 'select', folder, cleanup });
    if (!reply.stopped) {
      this.destination = reply.status;
      this.loaded = true;
    }
    const error = reply.stopped
      ? 'That folder is not responding. Check its drive or network connection and try again.'
      : reply.error;
    if (error || !folder) {
      const { status } = await this.perform({ kind: 'list' }, 0);
      return { ...(error && { error }), status };
    }
    return this.perform({ kind: 'create' }, this.timeoutMs || this.limits.grace);
  }
  private async close(): Promise<WorkerReply> {
    const deadline = performance.now() + this.limits.close;
    // A blocked copy has to be replaced by a new worker that saves the queue.
    // Starting one takes a while on a busy computer.
    const saving = Math.min(2500, this.limits.close * 0.4);
    // A job stuck on another drive must not cost the final backup.
    this.database.hurry(2000);
    const reply = await this.database.run({ kind: 'close' });
    const copying = this.flush();
    if ((await within(copying, Math.max(0, deadline - saving - performance.now()))) === undefined) {
      // Save what is left to copy. The next launch continues with it.
      this.closing = true;
      if (!this.queuing) this.copies.abandon();
      await within(copying, Math.max(500, deadline + 500 - performance.now()));
    }
    await this.terminate(true);
    this.closing = false;
    return reply;
  }
}

// Checking a disconnected drive can take minutes. Never do it synchronously.
export async function folderResponds(folder: string | undefined, ms = 2000) {
  return (
    !!folder &&
    !!(await within(
      access(folder).then(
        () => true,
        () => false,
      ),
      ms,
    ))
  );
}

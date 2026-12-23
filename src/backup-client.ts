import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import type { BackupReply } from './model';
import type { BillingQuery, BillingReport } from './billing-report';
import type { LiveMeter } from './budget';
import type { SearchPage, SearchQuery } from './entry-search';

export type WorkerReply = BackupReply & {
  report?: BillingReport;
  meters?: LiveMeter[];
  search?: SearchPage;
};

export type BackupJob =
  | { kind: 'billing-report'; query: BillingQuery }
  | { kind: 'billing-csv'; query: BillingQuery; file: string; hidden: boolean; trackingOnly?: boolean }
  | { kind: 'meters'; now: number }
  | { kind: 'search'; query: SearchQuery }
  | { kind: 'csv-read' | 'csv-write'; file: string }
  | { kind: 'csv-commit' | 'csv-cancel' }
  | { kind: 'automatic' | 'close' | 'list' | 'create' | 'folder' }
  | { kind: 'destination'; folder: string | null; cleanup: boolean }
  | { kind: 'delete'; file: string }
  | { kind: 'preview' | 'external'; file: string; revision: number }
  | { kind: 'restore'; token: string; resume: boolean; revision: number };
export type Request = { id: number; job: BackupJob };
type Response = { id: number; reply: WorkerReply };
export class BackupClient {
  readonly folder: string;
  private worker?: Worker;
  private next = 0;
  private pending = new Map<number, { resolve: (r: WorkerReply) => void; timer?: NodeJS.Timeout }>();
  constructor(
    private dir: string,
    private workerPath = join(__dirname, 'backup-worker.cjs'),
    private timeoutMs = 30_000,
  ) {
    this.folder = join(dir, 'Backups');
  }
  private launch() {
    const worker = new Worker(this.workerPath, {
      workerData: this.dir,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    this.worker = worker;
    worker.on('message', ({ id, reply }: Response) => {
      const item = this.pending.get(id);
      if (!item) return;
      if (item.timer) clearTimeout(item.timer);
      this.pending.delete(id);
      item.resolve(reply);
    });
    worker.on('error', (err) => console.error('Backup worker', err.message));
    worker.on('exit', () => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      const error = 'The backup process stopped. Check your backups and try again.';
      for (const item of this.pending.values()) {
        if (item.timer) clearTimeout(item.timer);
        item.resolve({ error, status: { items: [], warning: error } });
      }
      this.pending.clear();
    });
    return worker;
  }
  async terminate() {
    if (this.worker) await this.worker.terminate();
  }
  run(job: BackupJob): Promise<WorkerReply> {
    const worker = this.worker ?? this.launch();
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer =
        this.timeoutMs > 0
          ? setTimeout(() => {
              if (this.worker === worker) void worker.terminate();
            }, this.timeoutMs)
          : undefined;
      timer?.unref();
      this.pending.set(id, { resolve, timer });
      try {
        worker.postMessage({ id, job } satisfies Request);
      } catch (e) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
}

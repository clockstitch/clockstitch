import { SHARE_ENV, Worker } from 'node:worker_threads';

export type StopReason = 'exited' | 'timeout';
type Task<Job, Reply> = {
  id: number;
  job: Job;
  resolve: (reply: Reply) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
  committing?: boolean;
};
type Options<Job, Reply> = {
  path: string;
  data: unknown;
  // Zero or less waits forever.
  timeout: (job: Job) => number;
  stopped: (job: Job, reason: StopReason) => Reply;
  // Messages that are not part of a reply.
  message?: (message: Record<string, unknown>) => void;
  failed?: (error: Error) => void;
};

// Every blocked worker keeps a thread. Stop adding more if the disk is gone.
const maxBlocked = 3;

// Resolves to undefined if the promise takes longer.
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs one job at a time in a worker, and replaces the worker when a job hangs.
//
// terminate() cannot interrupt a system call, such as opening a file on a
// disconnected network drive. The thread waits until that call returns, but
// never runs another line of JavaScript. A worker can therefore be replaced at
// once, unless it reported that it is changing the database. Then a late
// COMMIT could still land, so the next worker waits until this one has exited.
export class WorkerHost<Job, Reply extends object> {
  private worker?: Worker;
  private running?: Task<Job, Reply>;
  private waiting: Task<Job, Reply>[] = [];
  private blocked = new Map<Worker, Promise<unknown>>();
  private next = 0;
  constructor(private options: Options<Job, Reply>) {}

  // A stopped worker is still waiting for the system.
  get stuck() {
    return this.blocked.size > 0;
  }
  run(job: Job): Promise<Reply> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ id: ++this.next, job, resolve, reject });
      this.advance();
    });
  }
  // Reaches a running worker only. A new one starts with current settings.
  notify(message: object) {
    this.worker?.postMessage(message);
  }
  private launch() {
    const worker = new Worker(this.options.path, {
      workerData: this.options.data,
      env: SHARE_ENV,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    worker.on('message', (message: Record<string, unknown>) => {
      if (this.worker !== worker) return;
      const task = this.running;
      if (message.id === undefined) this.options.message?.(message);
      else if (task?.id !== message.id) return;
      else if (message.committing) {
        task!.committing = true;
        this.arm(task!, this.options.timeout(task!.job) * 10);
      } else {
        this.finish();
        task!.resolve(message.reply as Reply);
        this.advance();
      }
    });
    worker.on('error', (error: Error) => {
      console.error('Backup worker', error.message);
      this.options.failed?.(error);
    });
    worker.on('exit', () => {
      this.blocked.delete(worker);
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.stopTask('exited');
      this.advance();
    });
    return worker;
  }
  private arm(task: Task<Job, Reply>, ms: number) {
    clearTimeout(task.timer);
    if (ms <= 0) return;
    // After this thread was busy or the computer slept, timers run before any
    // message that already arrived. Let a reply or a commit notice go first.
    const timer = setTimeout(() => setImmediate(expire), ms);
    const expire = () => {
      if (this.running !== task || task.timer !== timer) return;
      if (task.committing) void this.worker?.terminate();
      else this.abandon();
    };
    timer.unref();
    task.timer = timer;
  }
  private finish() {
    clearTimeout(this.running?.timer);
    this.running = undefined;
  }
  private stopTask(reason: StopReason) {
    const task = this.running;
    this.finish();
    task?.resolve(this.options.stopped(task.job, reason));
  }
  private advance() {
    while (!this.running) {
      const task = this.waiting.shift();
      if (!task) return;
      if (this.blocked.size >= maxBlocked) {
        task.resolve(this.options.stopped(task.job, 'timeout'));
        continue;
      }
      this.worker ??= this.launch();
      try {
        this.worker.postMessage({ id: task.id, job: task.job });
      } catch (error) {
        task.reject(error);
        continue;
      }
      this.running = task;
      this.arm(task, this.options.timeout(task.job));
    }
  }
  private detach(leave = 0) {
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return;
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    this.blocked.set(
      worker,
      leave ? within(exited, leave).then(() => worker.terminate()) : worker.terminate(),
    );
  }
  // Give up on the running job. The jobs behind it continue in a new worker.
  abandon() {
    if (!this.running || this.running.committing) return;
    this.detach();
    this.stopTask('timeout');
    this.advance();
  }
  // Give the running job this much longer at most.
  hurry(ms: number) {
    if (this.running && !this.running.committing) this.arm(this.running, ms);
  }
  // Waits briefly for the thread to end. A stuck one is left behind. A worker
  // that is leaving has done its last job and ends itself. Terminating it at
  // once would cut off its exit, or not, depending on which thread is faster.
  async stop(ms: number, leaving = false) {
    const waiting = this.waiting.splice(0);
    this.detach(leaving && !this.running ? ms : 0);
    this.stopTask('exited');
    for (const task of waiting) task.resolve(this.options.stopped(task.job, 'exited'));
    await within(Promise.all(this.blocked.values()), ms);
  }
}

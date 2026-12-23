import { claimAlerts, nextBudgetCheck, type BudgetUpdate, type LiveMeter } from './budget';
import { billingDate } from './billing';
import { dayStart, type State } from './model';

type Source = {
  snapshot: () => State;
  load: (now: number) => Promise<LiveMeter[] | undefined>;
  claim: (keys: string[]) => string[];
  publish: (update: BudgetUpdate) => void;
  schedule?: (delay?: number) => void;
  clock: () => number;
};
export class BudgetMonitor {
  private seen = new Set<string>();
  private loading = false;
  private closed = false;
  private failures = 0;
  // Budgets can start a new day before or after this computer does.
  private date = '';
  current?: BudgetUpdate;
  constructor(private source: Source) {}
  close() {
    this.closed = true;
  }
  async tick() {
    if (this.closed || this.loading) return;
    const { clock, snapshot, load, claim, publish } = this.source;
    const { revision, billing } = snapshot();
    const now = clock(),
      day = dayStart(now);
    if (!billing?.policies.some((p) => p.terms.budget)) {
      this.current = undefined;
      this.failures = 0;
      this.source.schedule?.();
      return;
    }
    if (this.current?.revision !== revision || this.current.day !== day) this.failures = 0;
    const date = billingDate(billing, now);
    const refresh =
      this.current?.revision !== revision ||
      this.current.day !== day ||
      this.date !== date ||
      this.current.failed;
    let meters = this.current?.meters ?? [];
    let nextCheck = Infinity;
    this.loading = true;
    try {
      if (refresh) {
        const result = await load(now);
        if (this.closed || revision !== snapshot().revision || day !== dayStart(clock())) return;
        if (!result) throw Error('Budget calculation failed.');
        meters = result;
        this.date = date;
        this.seen.clear();
      }
      const evaluated = clock();
      const alerts = claimAlerts(meters, evaluated, this.seen, claim);
      nextCheck = evaluated + nextBudgetCheck(meters, evaluated);
      this.failures = 0;
      if (refresh || alerts.length) {
        this.current = { revision, day, meters, alerts };
        publish(this.current);
      }
    } catch {
      this.failures++;
      if (!this.closed && revision === snapshot().revision && !this.current?.failed) {
        this.current = { revision, day, meters: [], alerts: [], failed: true };
        publish(this.current);
      }
    } finally {
      this.loading = false;
      // Several edits may commit while the worker is reading. Coalesce
      // them and never notify from a superseded version of the ledger.
      if (revision !== snapshot().revision || day !== dayStart(clock())) void this.tick();
      else if (!this.closed) {
        const delay = this.failures
          ? Math.min(300_000, 5000 * 2 ** (this.failures - 1))
          : Math.min(5000, Math.max(1, nextCheck - clock()));
        this.source.schedule?.(delay);
      }
    }
  }
}

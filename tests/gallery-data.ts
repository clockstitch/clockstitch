// Sample work for the screenshot gallery. The app's own store, reports, search
// and assistant requests run on it, so the pictures show what the app shows.
import { loadMeters } from '../src/budget';
import { BudgetMonitor } from '../src/budget-monitor';
import { loadPeriod, report } from '../src/billing-report';
import {
  billingQuerySchema,
  initialTerms,
  type BillingTerms,
  type Budget,
  type Rounding,
} from '../src/billing-model';
import type { Action, StateUpdate } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';
import { searchSchema } from '../src/validation';

const minute = 60000;
type Work = [day: number, hour: number, minutes: number, projectId: number, note: string];
const november: Work[] = [
  [3, 9, 150, 1, 'Homepage wireframes'],
  [3, 13, 120, 2, 'Interview guide'],
  [5, 9.5, 95, 1, 'Homepage copy'],
  [5, 14, 75, 4, 'Invoice cleanup'],
  [10, 9, 180, 2, 'Customer interviews'],
  [11, 10, 130, 1, 'Navigation review'],
  [12, 13, 60, 3, 'Sprint planning'],
  [17, 9, 165, 2, 'Interview notes'],
  [18, 9.5, 140, 1, 'Homepage prototype'],
  [19, 15, 85, 4, 'Supplier calls'],
  [24, 9, 110, 1, 'Typography and color'],
  [25, 10, 125, 2, 'Survey results'],
];
const december: Work[] = [
  [1, 9, 170, 1, 'Homepage layout'],
  [1, 14, 90, 4, 'Monthly accounts'],
  [2, 9.5, 140, 2, 'Customer interviews'],
  [3, 9, 155, 1, 'Homepage images'],
  [3, 13, 55, 3, 'Sprint planning'],
  [4, 10, 80, 4, 'Office move checklist'],
  [7, 9, 190, 2, 'Interview summary'],
  [8, 9.5, 145, 1, 'Pricing page'],
  [8, 14, 70, 3, 'Roadmap review'],
  [9, 9, 160, 2, 'Survey design'],
  [10, 10, 125, 1, 'Homepage review'],
  [10, 14, 65, 4, 'Supplier calls'],
  [11, 9, 100, 1, 'Mobile layouts'],
  [11, 13, 150, 2, 'Usability tests'],
];

export function sampleProfile(now: number, publish: (update: StateUpdate) => void) {
  // Entries, billing and corrections happen on the days they describe.
  let clock = new Date(2026, 9, 30, 9).getTime();
  const store = new Tracker(':memory:', () => clock);
  const budgets = new BudgetMonitor({
    snapshot: () => service.snapshot(),
    load: (now) => Promise.resolve(store.readTransaction(() => loadMeters(reports, now))),
    // Earlier alerts were already dismissed.
    claim: () => [],
    publish: () => {},
    clock: () => clock,
  });
  const service = new Service(
    store,
    (state, patch) =>
      publish(
        patch
          ? {
              revision: state.revision,
              pending: state.pending,
              activity: state.activity,
              undo: state.undo,
              ...patch,
            }
          : state,
      ),
    undefined,
    undefined,
    () => clock,
  );
  // The same readers that the backup worker passes to its reports.
  const reports = {
    current: () => store.reportData(store.currentSince()),
    entriesBetween: store.entriesBetween.bind(store),
    trackedUsage: store.trackedUsage.bind(store),
    billedCharges: store.billedCharges.bind(store),
    projectTimes: store.projectTimes.bind(store),
    workDigest: store.workDigest.bind(store),
  };
  const act = (action: Action) => service.dispatch(service.snapshot().revision, action);
  const add = (month: number, work: Work[]) => {
    for (const [day, hour, minutes, projectId, note] of work) {
      const start = new Date(2026, month, day).setMinutes(hour * 60);
      clock = Math.max(clock, start + minutes * minute);
      act({ kind: 'save', projectId, start, end: start + minutes * minute, note });
    }
  };
  const terms = (rate: number, changes: Partial<BillingTerms> = {}): BillingTerms => ({
    ...initialTerms,
    billable: true,
    rate,
    ...changes,
  });
  const budget = (hours: number, overage: Budget['overage']): Budget => ({
    minutes: hours * 60,
    period: 'month',
    basis: 'billable',
    overage,
    thresholds: [75, 90],
    desktop: true,
  });
  const halfHours: Rounding = { mode: 'up', increment: 30, scope: 'entry' };
  const projects: [string, BillingTerms?][] = [
    ['Studio', terms(100, { rounding: halfHours, budget: budget(20, 'review') })],
    ['Research', terms(85, { budget: budget(30, 'warn') })],
    ['Planning'],
    ['Operations', terms(70)],
  ];
  act({
    kind: 'rounding',
    effective: '2026-11-01',
    rounding: { mode: 'nearest', increment: 15, scope: 'day' },
  });
  for (const [i, [name, rates]] of projects.entries())
    act({
      kind: 'create',
      name,
      color: i,
      icon: i,
      start: false,
      ...(rates && { billing: { effective: '2026-11-01', terms: rates } }),
    });
  add(10, november);
  clock = new Date(2026, 11, 1, 8, 30).getTime();
  act({ kind: 'markBilled', projectIds: [1, 2, 4], from: '2026-11-01', to: '2026-11-30' });
  add(11, december);
  // A session that ran longer than recorded, corrected after billing.
  const late = store.search({ text: 'typography', limit: 1 }).entries[0];
  act({ kind: 'save', ...late, end: late.end! + 45 * minute });
  act({ kind: 'markBilled', projectIds: [4], from: '2026-12-01', to: '2026-12-11' });
  clock = now - 42 * minute;
  act({ kind: 'start', id: 2, note: 'Usability notes' });
  clock = now;
  return {
    snapshot: () => service.snapshot(),
    history: (day: number, revision: number) => service.history(day, revision),
    entry: (id: number) => service.entry(id),
    act: (revision: number, action: Action) => {
      const undo = service.dispatch(revision, action);
      return undo ? { undo } : {};
    },
    search: (query: unknown) => store.readTransaction(() => store.search(searchSchema.parse(query))),
    report(request: unknown) {
      const query = billingQuerySchema.parse(request);
      return report(
        store.readTransaction(() => loadPeriod(reports, query, 'report', now)),
        query,
        now,
      );
    },
    async budgets() {
      await budgets.tick();
      return budgets.current;
    },
    // Leaves the request waiting for an answer in the window.
    request() {
      act({ kind: 'connect', name: 'Work assistant', access: 'ask' });
      const input = {
        op: 'add',
        id: 1,
        date: '2026-12-11',
        minutes: 90,
        requestId: 'galleryhomepage',
        note: 'Homepage review with the client. They approved the new layout.',
      } as const;
      service
        .tool('Local MCP', input, new AbortController().signal, service.connectionCode(1))
        .catch(() => {});
    },
  };
}

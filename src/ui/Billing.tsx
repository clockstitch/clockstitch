import { useState, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef } from 'react';
import { ChevronDown, TriangleAlert } from 'lucide-react';
import { billingDate, dateKey, currencyDigits, policyAt, rounded, type Money } from '../billing';
import type { BillingQuery, BillingReport } from '../billing-report';
import { usage, budgetTime, type BudgetUpdate, type LiveMeter } from '../budget';
import { billableHoursMs, type Charge, type Meter } from '../ledger';
import { dayStart, sanitizeLabel, type Entry, type Project, type State } from '../model';
import { minute, type TimeRange } from '../duration';
import { api, compact, clockFormat, monthLabel, running, span, type UI } from './shared';

const amounts = new Map<string, Intl.NumberFormat>();
let locale = clockFormat;
export function moneyValue(amount: number, currency: string, rate = false) {
  if (locale !== clockFormat) {
    amounts.clear();
    locale = clockFormat;
  }
  const key = rate ? currency + ':rate' : currency;
  let formatter = amounts.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
      ...(rate && { maximumFractionDigits: 4 }),
    });
    amounts.set(key, formatter);
  }
  return formatter.format(rate ? amount : amount / 10 ** currencyDigits(currency));
}
export function money(amount: number, currency: string, rate = false) {
  const value = moneyValue(amount, currency, rate);
  // Some currencies use their ISO code as the narrow symbol.
  return value.includes(currency) ? value : value + ' ' + currency;
}
export function moneyList(amounts: Money) {
  return (
    Object.entries(amounts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, n]) => money(n, code))
      .join(' · ') || '—'
  );
}
// Each window owns a small set of completed reports. Replacing the loader
// isolates in-flight work from a newer revision, date or time zone.
export function useReportLoader(state: State, today: number) {
  const { revision, billing } = state;
  const live = running(state).length > 0;
  const date = billingDate(billing, Date.now());
  const format = clockFormat;
  return useMemo<UI['loadReport']>(() => {
    const reports = new Map<string, BillingReport>();
    return async (query) => {
      const key = JSON.stringify(query);
      const cached = reports.get(key);
      // Each visit gets a fresh identity for the expanded project and chart.
      if (cached) return { ...cached };
      const report = await api.billingReport(query, revision);
      // The computer's time zone or locale changed while this was loading.
      if (format !== clockFormat) return report;
      const finished = !live || report.until <= (report.zone?.today ?? today);
      if (finished && dayStart(report.at) === today && billingDate(billing, report.at) === date) {
        reports.set(key, report);
        if (reports.size > 5) reports.delete(reports.keys().next().value!);
      }
      return report;
    };
  }, [revision, billing, today, date, live, format]);
}

export function useReport({ loadReport }: UI, query: BillingQuery, enabled = true) {
  const [attempt, retry] = useState(0);
  const scope = JSON.stringify(query);
  // A new object for each attempt, so that only its own reply is shown.
  const request = useMemo(
    () => ({ query: JSON.parse(scope) as BillingQuery, loadReport, attempt, enabled }),
    [scope, loadReport, attempt, enabled],
  );
  const [reply, setReply] = useState<{ request: typeof request; report?: BillingReport }>();
  useEffect(() => {
    if (!request.enabled) return;
    let active = true;
    void request.loadReport(request.query).then(
      (report) => {
        if (active) setReply({ request, report });
      },
      () => {
        if (active) setReply({ request });
      },
    );
    return () => {
      active = false;
    };
  }, [request]);
  const current = enabled && reply?.request === request;
  return {
    report: current ? reply.report : undefined,
    failed: current && !reply.report,
    retry: () => retry((n) => n + 1),
  };
}

export function useBudgets(
  state: State,
  now: number,
  notify: (alerts: BudgetUpdate['alerts']) => void,
  page: UI['page'],
) {
  const [value, setValue] = useState<BudgetUpdate>();
  const enabled = state.billing?.policies.some((p) => !!p.terms.budget);
  useEffect(() => {
    if (!enabled) return;
    let received = false,
      active = true;
    const receive = (update: BudgetUpdate) => {
      received = true;
      setValue(update);
    };
    const off = api.onBudgets(receive);
    void api
      .budgets()
      .then((v) => {
        if (active && !received && v) receive(v);
      })
      .catch(() => {});
    return () => {
      active = false;
      off();
    };
  }, [enabled]);
  const current =
    enabled && value?.revision === state.revision && value.day === dayStart(now) ? value : undefined;
  const announce = useEffectEvent((current: BudgetUpdate) => {
    // Timers already shows the live warning with a choice to stop or continue.
    const alerts = current.alerts.filter(
      ({ projectId }) =>
        page !== 'timers' ||
        !current.meters.some((m) => {
          if (m.projectId !== projectId || !m.active) return false;
          const progress = usage(m, now);
          return progress.warning || progress.remaining <= 0;
        }),
    );
    if (alerts.length) notify(alerts);
  });
  // Once for each update, whatever the clock or the page does afterwards.
  useEffect(() => {
    if (!compact && current?.alerts.length) announce(current);
  }, [current]);
  return current;
}

// A budget alert is only sent once, so it stays until someone dismisses it.
// Wait for a visible window so a screen reader announces it there too.
export function BudgetNotice({
  alerts,
  projects,
  go,
  dismiss,
}: {
  alerts: BudgetUpdate['alerts'];
  projects: Project[];
  go: UI['go'];
  dismiss: () => void;
}) {
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  // Keep the latest message for each project.
  const latest = new Map(alerts.map((alert) => [alert.projectId, alert.message]));
  const [[id, message] = [0, ''], ...others] = latest;
  const name = sanitizeLabel(projects.find((p) => p.id === id)?.name ?? '') || 'Project';
  return (
    <div role="status">
      {visible && latest.size > 0 && (
        <div className="budget-notice">
          <TriangleAlert aria-hidden />
          <span>
            {others.length ? 'Budget alerts for ' + latest.size + ' projects.' : name + ' · ' + message}
          </span>
          <button
            className="tlink"
            onClick={() => {
              dismiss();
              go('projects');
            }}
          >
            View projects
          </button>
          <button className="ghost" aria-label="Dismiss budget alert" onClick={dismiss}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

export function periodName(m: Meter) {
  switch (m.budget.period) {
    case 'lifetime':
      return 'Lifetime';
    case 'week':
    case 'custom':
      return dateKey(m.from) + ' – ' + dateKey(m.until - 1);
    case 'quarter':
      return 'Q' + (Math.floor(new Date(m.from).getMonth() / 3) + 1) + ' ' + new Date(m.from).getFullYear();
    case 'month':
      return monthLabel(m.from);
  }
}
export const cadence = {
  week: 'Weekly',
  month: 'Monthly',
  quarter: 'Quarterly',
  lifetime: 'Lifetime',
  custom: 'Date range',
};

export function MeterBar({
  meter,
  now,
  name,
  showBasis,
  detail = false,
}: {
  meter: LiveMeter;
  now: number;
  name: string;
  showBasis: boolean;
  detail?: boolean;
}) {
  const { limit, used, alertRemaining: remaining, percent, attention } = usage(meter, now);
  const label =
    remaining < 0
      ? budgetTime(-remaining) + ' over'
      : remaining === 0
        ? 'Limit reached'
        : budgetTime(remaining) + ' left';
  const period = meter.startPeriod ? 'Start date' : cadence[meter.budget.period];
  const basis = meter.budget.basis;
  const showUsage = detail || meter.active?.rounding || meter.startPeriod;
  const explanation =
    (meter.startPeriod ? 'Billed on start date · ' : '') +
    periodName(meter) +
    ' · ' +
    budgetTime(used) +
    ' of ' +
    budgetTime(limit) +
    ' ' +
    basis +
    (meter.active?.rounding ? ' if stopped now' : '') +
    ' · ' +
    percent +
    '%';
  return (
    <span className={'meter' + (remaining < 0 ? ' over' : attention ? ' near' : '')} title={explanation}>
      <span className="spread">
        <small>
          {period} · {showBasis && !showUsage && <span className="meter-used">{budgetTime(used)} of </span>}
          {budgetTime(limit)}
          {showBasis && !showUsage && ' ' + basis}
        </small>
        <strong>{label}</strong>
      </span>
      <progress
        aria-label={name + ' ' + basis + ' hours used'}
        aria-valuetext={explanation}
        value={Math.min(used, limit)}
        max={limit}
      />
      {showUsage && (
        <small>
          {budgetTime(used)} {basis}
          {meter.active?.rounding ? ' if stopped now' : ' · ' + percent + '%'}
        </small>
      )}
    </span>
  );
}

function roundingLabel(rounding: ReturnType<typeof policyAt>['rounding']) {
  if (rounding.mode === 'off') return 'Exact time';
  const mode = { nearest: 'Nearest', up: 'Round up to', down: 'Round down to' }[rounding.mode];
  return mode + ' ' + rounding.increment + ' min per ' + rounding.scope;
}

// Reuse one index for the whole list. Overnight timers can have two meters.
export function useProjectMeters(update?: BudgetUpdate) {
  return useMemo(() => {
    const projects = new Map<number, LiveMeter[]>();
    for (const meter of update?.meters ?? []) {
      const meters = projects.get(meter.projectId) ?? [];
      meters.push(meter);
      projects.set(meter.projectId, meters);
    }
    return projects;
  }, [update?.meters]);
}
type MeterProps = { p: Project; meters?: LiveMeter[]; now: number };
type Policy = ReturnType<typeof policyAt>;

export function ProjectRate({
  p,
  policy,
  hidden,
  open,
}: Pick<UI, 'open'> & { p: Project; policy: Policy; hidden?: boolean }) {
  const { billable, rate, currency, rounding } = policy;
  const rateLabel = hidden
    ? 'Rate hidden'
    : rate === null
      ? 'Set hourly rate'
      : money(rate, currency, true) + '/hr';
  return (
    <button
      className="edit-terms project-rate"
      onClick={() => open({ kind: 'project', project: p, section: 'billing' })}
      title={'Edit billing for ' + p.name}
    >
      {billable ? (
        <>
          <strong>{rateLabel}</strong>
          <small>{roundingLabel(rounding)}</small>
        </>
      ) : (
        <small>Set up billing</small>
      )}
    </button>
  );
}

export function ProjectBudget({
  p,
  meters = [],
  now,
  open,
  billingEnabled,
  manage,
}: MeterProps &
  Pick<UI, 'open' | 'billingEnabled'> & {
    manage?: { configured: Policy['budget']; loading: boolean; failed?: boolean };
  }) {
  if (!meters.length && !manage) return null;
  const configured = manage?.configured;
  const budget = !billingEnabled && configured?.basis === 'billable' ? null : configured;
  return (
    <button
      className="edit-terms project-budget"
      title={'Edit budget for ' + p.name}
      onClick={() => open({ kind: 'project', project: p, section: 'budget' })}
    >
      {meters.map((meter) => (
        <MeterBar
          key={meter.from}
          meter={meter}
          now={now}
          name={p.name}
          showBasis={billingEnabled}
          detail={!!manage}
        />
      ))}
      {!meters.length && (
        <small>
          {!budget
            ? 'Set budget'
            : p.archived
              ? cadence[budget.period] + ' · ' + budgetTime(budget.minutes * minute)
              : manage?.failed
                ? 'Usage unavailable'
                : manage?.loading
                  ? 'Loading…'
                  : 'Outside budget dates'}
        </small>
      )}
    </button>
  );
}

export function BudgetWarning({ meters, now, current }: Omit<MeterProps, 'p'> & { current: Entry }) {
  const [dismissed, dismiss] = useState('');
  const m = meters?.find((x) => x.active && usage(x, now).attention);
  if (!m?.active || m.active.id !== current.id) return null;
  const progress = usage(m, now);
  const remaining = progress.alertRemaining;
  const active = m.active;
  const id = [
    m.from,
    m.until,
    m.budget.basis,
    progress.limit,
    m.allowanceSince,
    active.id,
    Math.sign(remaining),
  ].join(':');
  if ((!progress.warning && remaining > 0) || dismissed === id) return null;
  return (
    <div className="budget-warning" role="status">
      <TriangleAlert />
      <span>
        {progress.warning && remaining > 0
          ? 'The next ' + budgetTime(progress.next) + ' billing increment will put you over budget.'
          : remaining < 0
            ? m.budget.basis === 'billable'
              ? 'Stopping now would put you ' + budgetTime(-remaining) + ' over budget.'
              : 'You’re ' + budgetTime(-remaining) + ' over budget.'
            : 'You’ve reached the budget.'}
      </span>
      <button className="ghost" onClick={() => dismiss(id)}>
        Keep running
      </button>
    </div>
  );
}
export function MiniWarning({ meters, now, p }: MeterProps) {
  const meter = meters?.find((m) => usage(m, now).attention);
  if (!meter) return null;
  return (
    <span
      className="mini-warning"
      role="img"
      aria-label={p.name + ' budget warning'}
      title={periodName(meter) + ' · ' + meter.budget.basis + ' budget warning'}
    >
      <TriangleAlert />
    </span>
  );
}

export function EntryCharge({
  row,
  daily,
  running,
  loading,
  elsewhere,
}: {
  row?: Charge;
  // The billing date of an entry that is outside this one.
  elsewhere?: string;
  daily?: {
    charge: Charge;
    primary: boolean;
    name: string;
    detailId: string;
    open: boolean;
    toggle: () => void;
  };
  running: boolean;
  loading: boolean;
}) {
  if (daily) {
    const { charge, primary, name, detailId, open, toggle } = daily;
    const { groupSize = 1 } = charge;
    const label = !primary ? 'Included in daily total' : groupSize === 1 ? 'By day' : groupSize + ' entries';
    return (
      <button
        type="button"
        className="entry-charge daily-toggle"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
      >
        {primary && (
          <span>
            {groupSize > 1
              ? budgetTime(billableHoursMs(charge)) + ' day total'
              : span(billableHoursMs(charge))}
          </span>
        )}
        <span className="by-day">
          {label} <ChevronDown aria-hidden="true" />
        </span>
        <span className="sr-only">Daily rounding for {name}</span>
        {primary && <ChargeStatus row={charge} />}
      </button>
    );
  }
  if (!row || row.method === 'continued') {
    const reason = running
      ? 'Running'
      : loading
        ? '…'
        : row
          ? 'Billed on start date'
          : elsewhere
            ? 'Billing date ' + elsewhere
            : 'Nonbillable';
    return (
      <span className="entry-charge">
        <small>{reason}</small>
      </span>
    );
  }
  return (
    <span className="entry-charge">
      <span>{span(billableHoursMs(row))}</span>
      {row.method === 'override' && <small>Manual</small>}
      <ChargeStatus row={row} />
    </span>
  );
}

function ChargeStatus({ row }: { row: Charge }) {
  const status =
    row.status === 'capped'
      ? 'Capped'
      : row.status === 'exclude'
        ? 'Excess excluded'
        : row.status === 'pending'
          ? row.basis === 'billable'
            ? 'Pending'
            : 'Flagged'
          : '';
  return (
    <>
      {status && <small className={row.status === 'pending' ? 'held' : ''}>{status}</small>}
      {row.billed !== undefined && <small>Billed</small>}
    </>
  );
}

export function DailyDetails({
  charge,
  project,
  state,
  id,
}: {
  charge: Charge;
  project: Project;
  state: State;
  id: string;
}) {
  const details = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    details.current?.closest('.ledger-row')?.scrollIntoView({ block: 'nearest' });
  }, []);
  const { rounding } = policyAt(state.billing, project.id, dateKey(charge.day));
  const { groupSize, tracked, billable, status } = charge;
  const step = rounding.increment + '-minute increments';
  const rule = {
    up: 'Rounded up in ' + step,
    down: 'Rounded down in ' + step,
    nearest:
      'Rounded to the nearest ' + (rounding.increment === 1 ? 'minute' : rounding.increment + ' minutes'),
    off: 'Exact time',
  }[rounding.mode];
  return (
    <div ref={details} id={id} className="daily-details">
      <div>
        <strong>{project.name}</strong>
        <small>
          {groupSize === 1 ? '1 entry' : groupSize + ' entries combined'} · {rule}
        </small>
      </div>
      <strong>
        {span(tracked)} tracked → {status === 'capped' && <>{span(billable)} rounded → </>}
        {span(billableHoursMs(charge))} billable
      </strong>
    </div>
  );
}

export function invalidMinutes(value: string | null) {
  return value !== null && (!/^\d+$/.test(value) || Number(value) > 60_000_000);
}

// Null means calculate automatically. An explicit zero is a real override.
export function BillableField({
  ui,
  project,
  day,
  range,
  draft,
  setDraft,
}: {
  ui: UI;
  project: number;
  day: number;
  range?: TimeRange;
  draft: string | null;
  setDraft: (value: string | null) => void;
}) {
  const data = ui.state.billing;
  const { billable, rounding, budget } = policyAt(
    data,
    project,
    range ? billingDate(data, range.start) : dateKey(day),
  );
  const manual = draft !== null;
  if (!ui.billingEnabled || (!billable && !manual)) return null;
  const daily = rounding.mode !== 'off' && rounding.scope === 'day';
  const amount = range && (manual ? Number(draft) * minute : rounded(range.end - range.start, rounding));
  const invalid = invalidMinutes(draft);
  const overnight = range && billingDate(data, range.start) !== billingDate(data, range.end - 1);
  const show =
    billable &&
    !invalid &&
    (manual || (!daily && (!overnight || rounding.scope === 'entry'))) &&
    amount !== undefined &&
    Number.isSafeInteger(amount) &&
    amount >= 0 &&
    amount <= 60_000_000 * minute;
  return (
    <div className={manual ? 'entry-billing stack manual' : 'entry-billing stack'}>
      <div className="spread">
        <strong>Billable time</strong>
        {manual ? (
          <button type="button" className="tlink" onClick={() => setDraft(null)}>
            Reset to automatic
          </button>
        ) : (
          <button
            type="button"
            className="tlink"
            disabled={!range}
            onClick={() =>
              setDraft(String(Math.ceil((daily && range ? range.end - range.start : (amount ?? 0)) / minute)))
            }
          >
            Override
          </button>
        )}
      </div>
      {manual && (
        <label>
          Billable minutes
          <input
            type="text"
            inputMode="numeric"
            required
            pattern="[0-9]+"
            maxLength={8}
            value={draft}
            aria-invalid={invalid}
            onChange={(ev) => setDraft(ev.target.value)}
            onFocus={(ev) => ev.target.select()}
          />
          {invalid && <small className="error">Enter 0 to 60,000,000 whole minutes.</small>}
        </label>
      )}
      {show && (
        <strong className="billable-duration" aria-live="polite">
          {span(amount)}
        </strong>
      )}
      <small>
        {!billable
          ? 'This override is inactive while billing is off.'
          : manual
            ? 'Manual minutes are billed separately. Tracked time stays unchanged.'
            : daily
              ? roundingLabel(rounding) + '. See Reports for the daily total.'
              : roundingLabel(rounding) +
                (overnight && rounding.scope === 'entry' ? '. Billed once on the start date.' : '')}
        {show && budget?.basis === 'billable' && budget.overage !== 'warn' && ' · Before budget adjustments'}
      </small>
      {data?.locks?.some(
        (lock) => range && lock.projectId === project && lock.from < range.end && lock.until > range.start,
      ) && <small>Some of this time is marked as billed. The billed charges stay the same.</small>}
    </div>
  );
}

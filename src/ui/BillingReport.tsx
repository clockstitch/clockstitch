import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Download, Eye, EyeOff } from 'lucide-react';
import { monthStart, dateKey, price, type Money } from '../billing';
import type { BilledPeriod, BillingReport, BudgetPace, ProjectSummary } from '../billing-report';
import type { Charge } from '../ledger';
import { addDays, dayStart, summary, type Action, type Project } from '../model';
import { OtherMonths, SeriesToggle, TrendAmount, type ProjectTrend } from './SeriesLegend';
import {
  api,
  clock,
  dateLabel,
  duration,
  entryTime,
  span,
  Stats,
  style,
  Tile,
  icons,
  type UI,
} from './shared';
import { budgetTime } from '../budget';
import { MeterBar, money, moneyList, useReport } from './Billing';
import {
  BilledDetails,
  BilledStatus,
  billableWork,
  MarkBilled,
  UnmarkBilled,
  type BillableWork,
} from './BillingLocks';
import { zoneLabel } from './BillingSettings';
import { reportQuery } from './ReportOptions';
import { DateInput } from './TimeInput';
import { BudgetChart } from './BudgetChart';
import { type Metric, withLiveTime } from '../report-graphs';
import {
  type ChartState,
  CurrencyPicker,
  HourBars,
  HoursKey,
  monthName,
  MixRing,
  projectMix,
  type ProjectMix,
  rankProjects,
  ReportCharts,
  type ReportRow,
} from './ReportCharts';

export function MonthPicker({ ui }: { ui: UI }) {
  const month = monthStart(ui.date),
    { today } = ui,
    latest = monthStart(today);
  function select(t: number) {
    ui.setDate(t === latest ? today : t);
  }
  return (
    <div className="row picker">
      <button
        className="iconbutton"
        title="Previous month"
        disabled={monthStart(month, -1) < 0}
        onClick={() => select(monthStart(month, -1))}
      >
        <ChevronLeft />
      </button>
      <label className="datelabel">
        <span aria-live="polite">{monthName(month)}</span>
        <DateInput
          type="month"
          aria-label="Choose month"
          value={dateKey(month).slice(0, 7)}
          max={dateKey(latest).slice(0, 7)}
          min="1970-01"
          change={(value) => {
            const t = Date.parse(value + '-01T00:00');
            const valid = t >= 0 && t <= latest;
            if (valid) select(t);
            return valid;
          }}
        />
      </label>
      <button
        className="iconbutton"
        title="Next month"
        disabled={month >= latest}
        onClick={() => select(monthStart(month, 1))}
      >
        <ChevronRight />
      </button>
      {month !== latest && (
        <button className="ghost" onClick={() => select(latest)}>
          This month
        </button>
      )}
    </div>
  );
}

const statuses = {
  warn: 'Warn only',
  capped: 'Capped',
  pending: 'Pending review',
  bill: 'Included',
  exclude: 'Excluded',
  reviewed: 'Reviewed',
};
type Decide = (row: Charge, decision: 'bill' | 'exclude' | null) => void;
function Review({
  row,
  ui,
  decide,
  inline = false,
}: {
  row: Charge;
  ui: UI;
  decide: Decide;
  inline?: boolean;
}) {
  const tracked = row.basis === 'tracked';
  const value =
    ui.billingEnabled &&
    !ui.state.billing?.hideAmounts &&
    !tracked &&
    row.rate !== null &&
    money(
      price(row.billable, row.rate, row.currency) - price(row.billable - row.over, row.rate, row.currency),
      row.currency,
    );
  return (
    <div className="review-line">
      <div className="stack">
        {!inline && (
          <strong>
            {dateLabel(row.day, true)} · {row.method === 'daily' ? 'Day total' : clock(row.start)}
          </strong>
        )}
        <small>
          {span(row.over)} {row.basis} over{value && ' · ' + value} · {statuses[row.status!]}
          {tracked && ui.billingEnabled && ' · Charges unchanged'}
        </small>
      </div>
      {row.reviewKey && (
        <div className="row">
          {row.status === 'pending' ? (
            tracked ? (
              <button className="outline" onClick={() => decide(row, 'bill')}>
                Mark reviewed
              </button>
            ) : (
              <>
                <button className="ghost" onClick={() => decide(row, 'exclude')}>
                  Exclude
                </button>
                <button className="outline" onClick={() => decide(row, 'bill')}>
                  Bill excess
                </button>
              </>
            )
          ) : (
            <button className="tlink" onClick={() => decide(row, null)}>
              Reopen review
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Amounts({ totals }: { totals: Money }) {
  const codes = Object.keys(totals).sort();
  return <>{codes.length ? codes.map((code) => <span key={code}>{money(totals[code], code)}</span>) : '—'}</>;
}
// Native disclosure groups keep keyboard support and close the previous
// project. Only mount the selected chart or entry list, even on large reports.
export function ReportProject({
  heading,
  children,
  project,
  trend,
  mix,
  className,
  onExpand,
  periodStart = 0,
}: {
  periodStart?: number;
  onExpand?: (active: boolean) => void;
  heading: ReactNode;
  children: ReactNode;
  project: Project;
  trend?: ProjectTrend;
  mix?: ProjectMix;
  className: string;
}) {
  // Reuse the same project row while browsing dates. A disclosure belongs
  // to the period it was opened in, including for native keyboard toggles.
  const [openPeriod, setOpenPeriod] = useState<number>();
  const expanded = openPeriod === periodStart;
  const details = (
    <details
      name="report-projects"
      open={expanded}
      className={'project ' + className}
      style={style(project.color)}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        setOpenPeriod(event.currentTarget.open ? periodStart : undefined);
        onExpand?.(event.currentTarget.open);
      }}
    >
      {heading}
      {expanded && <Breakdown>{children}</Breakdown>}
    </details>
  );
  // Preserve the disclosure when switching between the trend and mix.
  if (!trend && !mix) return details;
  return (
    <div
      className={trend ? 'project trend-row' : undefined}
      style={trend ? style(project.color) : undefined}
      onPointerEnter={() => trend?.highlight(project.id)}
      onPointerLeave={() => trend?.highlight()}
      onFocus={(event) => {
        if (event.target.matches(':focus-visible')) trend?.highlight(project.id);
      }}
      onBlur={() => trend?.highlight()}
    >
      {trend && <SeriesToggle trend={trend} project={project} />}
      {details}
    </div>
  );
}

// Only the open disclosure needs a layout effect. Keep its summary in view
// when the project has more entries than fit in the viewport.
function Breakdown({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = ref.current!.closest('details');
    if (!row?.open) return;
    const viewport = row.closest('main')!;
    row.scrollIntoView({ block: row.offsetHeight > viewport.clientHeight ? 'start' : 'nearest' });
  }, []);
  return (
    <div ref={ref} className="project-breakdown">
      {children}
    </div>
  );
}

export function DayEntries({
  ui,
  projectId,
  reviews,
  range = { from: ui.date, until: addDays(ui.date, 1) },
}: {
  ui: UI;
  projectId: number;
  reviews?: Map<number, ReactNode>;
  // A billing date in another time zone starts at a different instant.
  range?: { from: number; until: number };
}) {
  const { state, now } = ui;
  const { from, until } = range;
  if (ui.historyStatus)
    return <small>{ui.historyStatus === 'error' ? 'Entries unavailable' : 'Loading entries…'}</small>;
  const entries = state.entries.filter(
    (e) => e.projectId === projectId && Math.min(e.end ?? now, until) > Math.max(e.start, from),
  );
  return (
    <ul className="report-entries" aria-label="Time entries">
      {entries.map((e) => {
        const end = e.end ?? now;
        const running = e.end === null && end < until;
        const elapsed = Math.min(end, until) - Math.max(e.start, from);
        // A short entry can start and stop within the same clock minute.
        const precise =
          elapsed < 60_000 ||
          (state.settings.seconds && (e.start % 60_000 !== 0 || (!running && end % 60_000 !== 0)));
        return (
          <li key={e.id}>
            <button
              className="entry-open"
              title="Edit time entry"
              onClick={() => ui.open({ kind: 'session', entry: e, date: dayStart(Math.max(e.start, from)) })}
            >
              <span className="entry-range">
                {e.start < from ? 'Earlier' : clock(e.start, precise)} –{' '}
                {end >= until ? 'Next day' : running ? 'Now' : clock(end, precise)}
              </span>
              <span className="entry-note">{e.note}</span>
              <strong className={'mono' + (running ? ' on' : ' entry-time')} title={duration(elapsed)}>
                {running
                  ? duration(elapsed, state.settings.seconds || elapsed < 60_000)
                  : entryTime(elapsed, state.settings.seconds)}
              </strong>
              {icons.edit}
            </button>
            {reviews?.get(e.id)}
          </li>
        );
      })}
    </ul>
  );
}

export function DailyBreakdown({
  days,
  openDay,
  ui,
  extra = 0,
}: {
  days: ProjectSummary['days'];
  openDay: (day: number) => void;
  ui: UI;
  extra?: number;
}) {
  return days.map((d) => (
    <div key={d.day} className="spread report-day">
      <button className="tlink" onClick={() => openDay(d.day)}>
        {dateLabel(d.day, true)}
      </button>
      <small>
        {span(d.tracked + (d.day === ui.today ? extra : 0))} tracked
        {ui.billingEnabled && ' · ' + span(d.billable) + ' billable'}
      </small>
    </div>
  ));
}

type ProjectActions = {
  decide: Decide;
  openDay: (day: number) => void;
  range: { from: number; until: number };
  work?: BillableWork;
  billed?: ReactNode;
};
function ProjectLine({
  ui,
  item,
  maxHours,
  showMoney,
  showBudget,
  trend,
  mix,
  onExpand,
  budget,
  decide,
  openDay,
  range,
  billed,
  work,
}: ProjectActions & {
  ui: UI;
  item: ReportRow;
  maxHours: number;
  showMoney: boolean;
  showBudget: boolean;
  trend?: ProjectTrend;
  mix?: ProjectMix;
  onExpand: (open: boolean) => void;
  budget?: ReactNode;
}) {
  const { project: p } = item;
  const hidden = !showMoney;
  const rates = item.rates.map((r) =>
    r.rate === null ? 'Rate not set' : money(r.rate, r.currency, true) + '/hr',
  );
  const pending = item.overages.filter((r) => r.status === 'pending').length;
  const changed = !!work?.periods.some((period) => period.change);
  const status = !ui.billingEnabled
    ? ''
    : item.rates.length
      ? hidden
        ? 'Billable'
        : rates.join(' · ')
      : item.running
        ? 'Running'
        : item.continued
          ? 'Billed on start date'
          : 'Nonbillable';
  return (
    <ReportProject
      className={'billing-project' + (item.overages.length ? ' review' : '')}
      onExpand={onExpand}
      project={p}
      trend={trend}
      mix={mix}
      heading={
        <summary
          className={trend ? 'trend-summary' : 'billing-line'}
          id={'overages-' + p.id}
          data-pending={pending > 0 || undefined}
          data-changed={changed || undefined}
        >
          {trend ? (
            <>
              <strong className="trend-name">
                {p.name}
                {p.archived && <small> · Archived</small>}
              </strong>
              <TrendAmount trend={trend} totals={item} />
            </>
          ) : (
            <>
              <span className="project-title">
                <Tile p={p} />
                <span className="stack">
                  <strong>{p.name}</strong>
                  {(status || p.archived) && (
                    <small>{[status, p.archived && 'Archived'].filter(Boolean).join(' · ')}</small>
                  )}
                </span>
              </span>
              {mix ? (
                <span className="project-share">
                  <span className="report-bar" aria-hidden>
                    <i style={{ width: mix.share(item) + '%' }} />
                  </span>
                  <span>{mix.percent(item)}</span>
                </span>
              ) : (
                <HourBars row={item} max={maxHours} compare={ui.billingEnabled} />
              )}
              <span className="amount-cell tracked">
                <small>Tracked</small>
                {span(item.tracked)}
              </span>
              {ui.billingEnabled && (
                <span className="amount-cell billable">
                  <small>Billable</small>
                  {span(item.billable)}
                </span>
              )}
              {!hidden && (
                <span className="amount-cell estimate">
                  <small>Estimated</small>
                  <Amounts totals={item.earnings} />
                </span>
              )}
            </>
          )}
          {(trend ? item.meter : showBudget) && (
            <span className="balance">
              {item.meter ? (
                <MeterBar meter={item.meter} name={p.name} now={ui.now} showBasis={ui.billingEnabled} />
              ) : (
                <small className="no-allowance" aria-label="No budget" role="img">
                  —
                </small>
              )}
            </span>
          )}
          <span className="line-state">
            {pending ? (
              <span className="needs-review">{pending} pending</span>
            ) : changed ? (
              <span className="needs-review">Changed</span>
            ) : work?.periods.length ? (
              <small>{work.open.count ? 'Partly billed' : 'Billed'}</small>
            ) : item.capped > 0 ? (
              <small>Capped</small>
            ) : item.overages.length > 0 ? (
              <small>Overages · {item.overages.length}</small>
            ) : null}
            {icons.next}
          </span>
        </summary>
      }
    >
      {(ui.billingEnabled || trend) && (
        <div className="compact-billing">
          {trend && <strong>{span(item.tracked)} tracked</strong>}
          {status && <span>{status}</span>}
          {ui.billingEnabled && <strong>{span(item.billable)} billable</strong>}
          {showMoney && (
            <span>
              Estimated <Amounts totals={item.earnings} />
            </span>
          )}
        </div>
      )}
      <ProjectDetails
        item={item}
        ui={ui}
        budget={budget}
        decide={decide}
        openDay={openDay}
        range={range}
        billed={billed}
      />
    </ReportProject>
  );
}

function ProjectDetails({
  item,
  ui,
  budget,
  decide,
  openDay,
  range,
  billed,
}: ProjectActions & { item: ReportRow; ui: UI; budget?: ReactNode }) {
  const entryReviews = new Map<number, ReactNode>();
  const reviews: ReactNode[] = [];
  for (const [i, row] of item.overages.entries()) {
    // Daily rounding can produce one review shared by several entries.
    if (ui.period === 'day' && row.entryId !== undefined && !ui.historyStatus) {
      entryReviews.set(row.entryId, <Review ui={ui} row={row} decide={decide} inline />);
    } else {
      reviews.push(<Review ui={ui} key={row.reviewKey ?? i} row={row} decide={decide} />);
    }
  }
  const counts = (
    <small>
      {item.count} {item.count === 1 ? 'entry' : 'entries'}
      {ui.billingEnabled && ' · ' + span(item.eligible) + ' eligible'}
      {item.pending > 0 && ' · ' + span(item.pending) + ' pending review'}
      {item.capped > 0 && ' · ' + span(item.capped) + ' beyond cap'}
      {item.excluded > 0 && ' · ' + span(item.excluded) + ' excluded'}
    </small>
  );
  return (
    <>
      {' '}
      {budget}
      {ui.period === 'day' && (
        <>
          {counts}
          <DayEntries ui={ui} projectId={item.projectId} reviews={entryReviews} range={range} />
        </>
      )}
      {reviews}
      {billed}
      {ui.period !== 'day' && (
        <details className="day-totals" open={!budget}>
          <summary>
            <span>Daily breakdown</span>
            {counts}
          </summary>
          <DailyBreakdown days={item.days} ui={ui} openDay={openDay} extra={item.extra} />
        </details>
      )}
    </>
  );
}

export function ReportExport({ ui, notes, children }: { ui: UI; notes: boolean; children: ReactNode }) {
  const query = reportQuery(ui);
  // A result belongs to the report that was on screen when it was exported.
  const view = JSON.stringify([query, ui.billingEnabled, notes]);
  const shown = useRef(view);
  const [status, setStatus] = useState('');
  useLayoutEffect(() => {
    shown.current = view;
    setStatus('');
  }, [view]);
  const busy = status === 'Saving…';
  const hidden = !!ui.state.billing?.hideAmounts;
  const exportLabel = !ui.billingEnabled
    ? 'Export time CSV'
    : hidden
      ? 'Export hours CSV'
      : 'Export billing CSV';
  const saved = !ui.billingEnabled ? 'Time CSV saved' : hidden ? 'Hours CSV saved' : 'Billing CSV saved';
  async function save() {
    const finish = (message: string) => shown.current === view && setStatus(message);
    setStatus('Saving…');
    try {
      const result = await api.billingCsv(
        { ...query, trackingOnly: !ui.billingEnabled, notes },
        ui.state.revision,
      );
      finish(result.error ?? (result.canceled ? '' : saved));
    } catch {
      finish('Could not save the report CSV. Try again.');
    }
  }
  return (
    <>
      <div className="report-export">
        {ui.billingEnabled && (
          <button
            className="ghost privacy-control"
            disabled={busy}
            title={
              hidden
                ? 'Show rates and earnings and include them in CSV exports'
                : 'Hide rates and earnings and export hours only'
            }
            onClick={() => void ui.act({ kind: 'hideAmounts', value: !hidden })}
          >
            {hidden ? <Eye /> : <EyeOff />}
            {hidden ? 'Show amounts' : 'Hide amounts'}
          </button>
        )}
        {children}
        <button
          className="outline"
          title={exportLabel + (notes ? ' with notes' : '')}
          disabled={busy}
          onClick={() => void save()}
        >
          <Download />
          {exportLabel}
        </button>
      </div>
      <small className="export-status" role="status">
        {status}
      </small>
    </>
  );
}

export function BillingReportView({
  ui,
  openDay,
  charts,
}: {
  ui: UI;
  openDay: (day: number) => void;
  charts: ChartState;
}) {
  const { report, failed, retry } = useReport(ui, reportQuery(ui));
  const container = useRef<HTMLDivElement>(null);
  const [sort, setSort] = useState<{ metric: Metric; descending: boolean; currency?: string }>({
    metric: 'tracked',
    descending: true,
  });
  const [expanded, setExpanded] = useState<{ id: number; report: BillingReport }>();
  // Clicking a plotted month updates the report without moving the
  // other five points. Never re-use that window after a data or date change.
  const [pinned, setPinned] = useState<{ trend: BillingReport['trend']; revision: number; day: number }>();
  const focusMonth = useRef(false);
  useLayoutEffect(() => {
    if (!report || !focusMonth.current) return;
    if (document.activeElement === document.body)
      container.current?.querySelector<HTMLElement>('.trend button[aria-pressed=true]')?.focus();
    focusMonth.current = false;
  }, [report]);
  const [review, setReview] = useState<{
    projectId?: number;
    expand: boolean;
    revision: number;
    height: number;
  }>();
  const [marking, setMarking] = useState<{ report: BillingReport; projectId?: number }>();
  const [unmarking, setUnmarking] = useState<{
    report: BillingReport;
    project: Project;
    period: BilledPeriod;
  }>();
  async function save(action: Action, projectId?: number, expand = false) {
    // The worker rebuilds totals after a decision. Preserve space for the
    // report and restore keyboard focus to the project being changed.
    setReview({
      projectId,
      expand,
      revision: ui.state.revision + 1,
      height: container.current!.offsetHeight,
    });
    if (!(await ui.act(action))) setReview(undefined);
  }
  const decide: Decide = ({ projectId, reviewKey }, decision) =>
    void save({ kind: 'reviewBilling', projectId, key: reviewKey!, decision }, projectId);
  useLayoutEffect(() => {
    if (!review || !report || ui.state.revision < review.revision) return;
    if (ui.state.revision === review.revision && document.activeElement?.matches('body, main h1')) {
      const row = document.getElementById('overages-' + review.projectId);
      if (row && (review.expand || row.dataset.pending)) row.closest('details')!.open = true;
      (row ?? container.current?.querySelector<HTMLElement>('.billed-status'))?.focus();
    }
    setReview(undefined);
  }, [review, report, ui.state.revision]);
  if (failed)
    return (
      <div className="blank" role="alert">
        Couldn’t load this report.
        <button className="outline" onClick={retry}>
          Try again
        </button>
      </div>
    );
  if (!report)
    return (
      <p role="status" style={{ minHeight: review?.height }}>
        Calculating report…
      </p>
    );
  const { totals: t, trend, projection, projects, elapsed, at, from, until } = report;
  const hidden = !!ui.state.billing?.hideAmounts;
  // Only open timers keep advancing between commits. Completed charges stay
  // fixed while the displayed project hours follow the same clock as Timers.
  const range = report.zone ?? { from, until };
  const today = report.zone?.today ?? dayStart(ui.now);
  const { projects: chosen } = ui.reportScope;
  const shown = chosen ? ui.state.entries.filter((e) => chosen.includes(e.projectId)) : ui.state.entries;
  const extra = summary(shown, Math.max(at, range.from), range.until, ui.now);
  const financial = ui.billingEnabled;
  const monthly = ui.period === 'month';
  const running = t.running + extra.total;
  const showMoney = !hidden && financial;
  const hasReviews = t.flagged > 0 || (financial && t.pending > 0);
  const tracked = t.tracked + extra.total;
  const wallTime = elapsed + extra.elapsed;
  const byId = new Map(ui.state.projects.map((p) => [p.id, p]));
  const rows = projects.map((item) => {
    const live = extra.totals.get(item.projectId) ?? 0;
    const row = { ...item, project: byId.get(item.projectId)!, tracked: item.tracked + live, extra: live };
    if (!financial) {
      // Previous policies still exist for historical entries. Only expose
      // tracked budgets and their review actions while billing is inactive.
      if (row.meter?.budget.basis !== 'tracked') row.meter = undefined;
      row.overages = row.overages.filter((r) => r.basis === 'tracked');
      row.pending = row.capped = row.excluded = 0;
    }
    return row;
  });
  const work = financial ? rows.map((row) => billableWork(row, ui.state.entries, range, ui.now)) : [];
  const changed = work.filter((item) => item.periods.some((period) => period.change)).length;
  const budgets = new Map<number, BudgetPace>();
  for (const budget of report.budgets) {
    if (financial || budget.budget.basis === 'tracked') budgets.set(budget.projectId, budget);
  }
  const reported = new Set(rows.map((r) => r.projectId));
  const unused = [...budgets.values()].filter((b) => !reported.has(b.projectId));
  const through = dayStart(Math.max(from, Math.min(report.zone?.today ?? at, until - 1)));
  const chart = (meter?: BudgetPace) =>
    meter && <BudgetChart meter={meter} through={through} current={through === today} />;
  const showBudget = rows.some((r) => r.meter);
  const maxHours = rows.reduce((max, r) => Math.max(max, r.tracked, financial ? r.billable : 0), 1);
  const codes = showMoney ? Object.keys(t.earnings).sort() : [];
  const { options } = charts;
  const mixing = monthly && !options.month.hidden && options.view === 'mix';
  const showNext = (state: 'pending' | 'changed') => {
    const row = container.current?.querySelector<HTMLElement>(
      '.billing-project > summary[data-' + state + ']',
    );
    if (!row) return;
    row.closest('details')!.open = true;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'center' });
  };
  const timeline =
    monthly &&
    pinned &&
    pinned.revision === ui.state.revision &&
    pinned.day === dayStart(at) &&
    pinned.trend.some((m) => m.month === from)
      ? pinned.trend
      : trend;
  // Pinned points keep the same six dates during drill-down. On return, use
  // the fresh worker snapshot so the active timer never adds the same time twice.
  const current = trend.at(-1);
  const points = timeline.map((m) => (current && m.month === from ? withLiveTime(current, extra) : m));
  const selectMonth = (month: number) => {
    if (month === from) return;
    setPinned({ trend: points, revision: ui.state.revision, day: dayStart(at) });
    focusMonth.current = true;
    ui.setDate(month === monthStart(today) ? today : month);
  };

  const explanation = (
    <details className="billing-notes">
      <summary>How totals are calculated</summary>
      <div className="stack">
        <p>
          Tracked hours add up time across projects.
          {tracked > wallTime && ' Elapsed time counts overlapping minutes only once.'}
        </p>
        {financial && (
          <p>
            Billable hours reflect rounding, manual overrides and caps. {span(t.eligible)} is eligible after
            reviews and exclusions.
          </p>
        )}
        {showMoney && (
          <p>
            Estimates include eligible completed work with a rate.
            {projection &&
              (Object.keys(projection).length > 0
                ? ' The projection uses average daily billable hours through today, scheduled rates and budget limits.'
                : ' Add a rate and finish a billable entry to see a projection.')}
          </p>
        )}
      </div>
    </details>
  );
  const notices = (
    <>
      {hasReviews && (
        <div className="spread review-callout">
          <div className="stack">
            {financial && t.pending > 0 && (
              <p className="review-note">
                <strong>{budgetTime(t.pending)} billable awaiting review</strong>
                {!hidden && Object.keys(t.held).length > 0 && ' · ' + moneyList(t.held)} · Excluded from
                estimates
              </p>
            )}
            {t.flagged > 0 && (
              <p className="review-note">
                <strong>{budgetTime(t.flagged)} awaiting review</strong>
                {financial && ' · Tracked time · Charges unchanged'}
              </p>
            )}
          </div>
          <button className="outline" onClick={() => showNext('pending')}>
            Review overages <ChevronRight />
          </button>
        </div>
      )}
      {changed > 0 && (
        <div className="spread review-callout">
          <p className="review-note">
            <strong>
              Entries changed in {changed} billed {changed === 1 ? 'project' : 'projects'}
            </strong>{' '}
            · Totals still show what was billed
          </p>
          <button className="outline" onClick={() => showNext('changed')}>
            Show changes <ChevronRight />
          </button>
        </div>
      )}
      <div className="report-flags">
        {running > 0 && (
          <p>
            {span(running)} still running.{financial && ' Billable hours update when timers stop.'}
          </p>
        )}
        {financial && hidden && <p>Financial amounts are hidden. The CSV includes hours only.</p>}
        {showMoney && t.unpriced > 0 && <p>{span(t.unpriced)} has no rate and is excluded from earnings.</p>}
        {showMoney && report.missingFutureRate && (
          <p>Some upcoming work has no rate and is excluded from the projection.</p>
        )}
        {financial && (t.capped > 0 || t.excluded > 0) && (
          <p>
            <strong>{span(t.eligible)} eligible</strong>
            {t.capped > 0 && ' · ' + span(t.capped) + ' beyond cap'}
            {t.excluded > 0 && ' · ' + span(t.excluded) + ' excluded'}
          </p>
        )}
        {report.zone && ui.state.billing?.zone && (
          <p>Dates follow the billing time zone, {zoneLabel(ui.state.billing.zone)}.</p>
        )}
      </div>
      <BilledStatus work={work} showMoney={showMoney} mark={() => setMarking({ report })} />
    </>
  );
  const billing = (projectId: number) => {
    const item = work.find(({ project }) => project.id === projectId);
    if (!item) return {};
    const { project } = item;
    return {
      work: item,
      billed: (
        <BilledDetails
          work={item}
          showMoney={showMoney}
          mark={() => setMarking({ report, projectId })}
          unmark={(period) => setUnmarking({ report, project, period })}
        />
      ),
    };
  };
  const list = (trend?: ProjectTrend) => {
    const requested = mixing ? options.currency : sort.currency;
    const currency = trend?.currency ?? (requested && codes.includes(requested) ? requested : codes[0]);
    const measure = mixing ? (options.mixMetric ?? 'tracked') : sort.metric;
    const metric = trend
      ? trend.metric === 'compare'
        ? sort.metric === 'billable'
          ? 'billable'
          : 'tracked'
        : trend.metric
      : !financial || (measure === 'earnings' && !codes.length)
        ? 'tracked'
        : measure;
    const mix = mixing ? projectMix(rows, metric, currency) : undefined;
    const descending = mixing ? options.mixAscending !== metric : sort.metric !== metric || sort.descending;
    const sorted = rankProjects(rows, metric, currency, descending);
    const chooseSort = (value: Metric, label: string) => {
      const selected = value === metric;
      const Icon = descending ? ArrowDown : ArrowUp;
      return (
        <button
          aria-label={
            'Sort by ' +
            (value === 'earnings'
              ? 'estimated earnings' + (trend?.currency ? ' · ' + trend.currency : '')
              : value + ' hours')
          }
          aria-pressed={selected}
          aria-description={selected ? (descending ? 'Highest first' : 'Lowest first') : undefined}
          onClick={() =>
            mixing
              ? charts.change({ mixMetric: value, mixAscending: selected && descending ? value : undefined })
              : setSort({ ...sort, metric: value, descending: !selected || !descending })
          }
        >
          {label}
          {selected && <Icon aria-hidden />}
        </button>
      );
    };

    return (
      <>
        {!trend && (
          <div className="report-actions">
            <div className="row">
              <h2>
                {mix
                  ? 'Share of ' + (metric === 'earnings' ? 'earnings · ' + currency : metric + ' hours')
                  : financial
                    ? 'Hours compared'
                    : 'Tracked time by project'}
              </h2>
              {financial && !mix && <HoursKey />}
              {!mix && metric === 'earnings' && (
                <CurrencyPicker
                  codes={codes}
                  selected={currency}
                  label="Sort currency"
                  change={(currency) => setSort({ ...sort, currency })}
                />
              )}
            </div>
            {explanation}
          </div>
        )}
        <div className={mix ? 'report-projects with-mix' : 'report-projects'}>
          {mix && (
            <MixRing
              rows={sorted}
              mix={mix}
              highlight={expanded?.report === report ? expanded.id : undefined}
              toggle={(id) => {
                const row = document.getElementById('overages-' + id)?.closest('details');
                if (row) row.open = !row.open;
              }}
            />
          )}
          <div className="project-table" data-metric={metric}>
            {!!projects.length &&
              (trend ? (
                <div className="trend-columns groupname" role="group" aria-label="Sort projects">
                  <span>{monthly ? monthName(from) : 'Week total'}</span>
                  {trend.metric !== 'earnings' &&
                    trend.metric !== 'billable' &&
                    chooseSort('tracked', 'Tracked')}
                  {(trend.metric === 'billable' || trend.metric === 'compare') &&
                    chooseSort('billable', 'Billable')}
                  {trend.metric === 'earnings' && chooseSort('earnings', 'Earnings · ' + trend.currency)}
                </div>
              ) : (
                <div className="billing-line groupname" role="group" aria-label="Sort projects">
                  <span>Project</span>
                  <span className="bar-scale">
                    {mix ? (
                      'Share'
                    ) : (
                      <>
                        0 <span>{budgetTime(maxHours)}</span>
                      </>
                    )}
                  </span>
                  {chooseSort('tracked', 'Tracked')}
                  {financial && chooseSort('billable', 'Billable')}
                  {showMoney && (codes.length ? chooseSort('earnings', 'Estimated') : <span>Estimated</span>)}
                  {showBudget && <span>Hour budget</span>}
                  <span>Details</span>
                </div>
              ))}
            {sorted.map((item) => (
              <ProjectLine
                key={item.projectId}
                item={item}
                ui={ui}
                maxHours={maxHours}
                showMoney={showMoney}
                showBudget={showBudget}
                mix={mix}
                trend={trend}
                onExpand={(open) =>
                  setExpanded((last) =>
                    open ? { id: item.projectId, report } : last?.id === item.projectId ? undefined : last,
                  )
                }
                budget={chart(budgets.get(item.projectId))}
                decide={decide}
                openDay={openDay}
                range={range}
                {...billing(item.projectId)}
              />
            ))}
            {!projects.length && !mix && <div className="blank">No time tracked in this period</div>}
          </div>
        </div>
        {!!unused.length && (
          <section className="unused-budgets" aria-label="Other project budgets">
            <div className="groupname">
              Projects without entries {ui.period === 'custom' ? 'in these dates' : 'this ' + ui.period}
            </div>
            {unused.map((meter) => {
              const p = byId.get(meter.projectId)!;
              return (
                <ReportProject
                  key={p.id}
                  project={p}
                  trend={trend}
                  className="budget-only"
                  heading={
                    <summary className={trend ? 'trend-summary' : 'budget-only-row'}>
                      <span className="row">
                        {!trend && <Tile p={p} />}
                        <strong>{p.name}</strong>
                      </span>
                      <MeterBar meter={meter} name={p.name} now={ui.now} showBasis={ui.billingEnabled} />
                      {icons.next}
                    </summary>
                  }
                >
                  {chart(meter)}
                </ReportProject>
              );
            })}
          </section>
        )}

        {monthly && trend && (
          <OtherMonths trend={trend} listed={new Set([...reported, ...budgets.keys()])} projects={byId} />
        )}
        {trend && explanation}
      </>
    );
  };
  return (
    <div
      className={
        'billing-report' +
        (showMoney ? '' : ' hours-only') +
        (financial ? '' : ' tracking-only') +
        (showBudget ? '' : ' no-budget')
      }
      ref={container}
    >
      <Stats
        data={{ total: tracked, elapsed: wallTime }}
        billable={financial ? t.billable : undefined}
        report
      >
        {showMoney && (
          <div className="stat earnings">
            <small>Estimated earnings</small>
            <strong>
              <Amounts totals={t.earnings} />
            </strong>
          </div>
        )}
        {showMoney && projection && (
          <div className="stat projection">
            <small>Projected month-end</small>
            <strong>
              {Object.keys(projection).length ? <Amounts totals={projection} /> : 'Unavailable'}
            </strong>
          </div>
        )}
      </Stats>

      {ui.period === 'day' || ui.period === 'custom' ? (
        <>
          {notices}
          {list()}
        </>
      ) : (
        <ReportCharts
          ui={ui}
          charts={charts}
          notices={notices}
          select={monthly ? selectMonth : openDay}
          {...(monthly
            ? { report, trend: points }
            : { days: report.week.map((d) => (d.day === today ? withLiveTime(d, extra) : d)) })}
        >
          {list}
        </ReportCharts>
      )}
      {marking?.report === report && (
        <MarkBilled
          ui={ui}
          work={
            marking.projectId === undefined
              ? work
              : work.filter(({ project }) => project.id === marking.projectId)
          }
          from={from}
          to={Math.min(today, addDays(until, -1))}
          showMoney={showMoney}
          close={() => setMarking(undefined)}
          submit={(projectIds, dates) =>
            save({ kind: 'markBilled', projectIds, ...dates }, marking.projectId, true)
          }
        />
      )}
      {unmarking?.report === report && (
        <UnmarkBilled
          {...unmarking}
          showMoney={showMoney}
          close={() => setUnmarking(undefined)}
          submit={() =>
            save({ kind: 'unmarkBilled', ids: [unmarking.period.id] }, unmarking.project.id, true)
          }
        />
      )}
    </div>
  );
}

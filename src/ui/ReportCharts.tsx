import { useMemo, useState, type ReactNode } from 'react';
import { ChartNoAxesCombined, ChartPie, ChevronDown, ChartColumn, ChartLine } from 'lucide-react';
import { monthStart } from '../billing';
import type { BillingReport, ProjectSummary } from '../billing-report';
import { type Project } from '../model';
import { moneyValue } from './Billing';
import { SeriesLegend, type ProjectTrend } from './SeriesLegend';
import { TrendPlot, type PlotPoint } from './TrendPlot';
import { projectSeries, type GraphStyle, type Measure, type Metric, type Visibility } from '../report-graphs';
import { dateLabel, dateFormatter, clockFormat, monthLabel, span, style, type UI } from './shared';

export type ReportRow = ProjectSummary & { project: Project; extra: number };
type RankRow = Pick<ReportRow, 'project' | 'tracked' | 'billable' | 'earnings'>;
type View = 'trend' | 'mix';

const shortMonth = dateFormatter({ month: 'short' });
const weekday = dateFormatter({ weekday: 'short' });
export function monthName(t: number, short = false) {
  return (short ? shortMonth : monthLabel)(t);
}

export function rankProjects<T extends RankRow>(
  rows: T[],
  metric: Metric,
  currency: string,
  descending = true,
) {
  const value = (r: T) => (metric === 'earnings' ? r.earnings[currency] : r[metric]);
  return rows.toSorted((a, b) => {
    const left = value(a),
      right = value(b);
    // Always put unpriced work last, even when sorting low to high.
    if (left === undefined || right === undefined)
      return Number(left === undefined) - Number(right === undefined);
    return descending ? right - left : left - right;
  });
}

export function HoursKey() {
  return (
    <span className="chart-key">
      <span>
        <i className="tracked-color" />
        Tracked
      </span>
      <span>
        <i className="billable-color" />
        Billable
      </span>
    </span>
  );
}

function Bar({ value, max }: { value: number; max: number }) {
  return (
    <span aria-hidden className="report-bar">
      <i style={{ width: Math.min(100, (value / Math.max(1, max)) * 100) + '%' }} />
    </span>
  );
}

export function HourBars({ row, max, compare = true }: { row: RankRow; max: number; compare?: boolean }) {
  return (
    <span className="hour-bars" aria-hidden>
      <Bar value={row.tracked} max={max} />
      {compare && <Bar value={row.billable} max={max} />}
    </span>
  );
}

export function CurrencyPicker({
  codes,
  selected,
  change,
  label,
}: {
  codes: string[];
  selected: string;
  change: (code: string) => void;
  label: string;
}) {
  if (codes.length < 2) return null;
  return (
    <select
      className="report-currency"
      value={selected}
      onChange={(e) => change(e.target.value)}
      aria-label={label}
    >
      {codes.map((code) => (
        <option key={code}>{code}</option>
      ))}
    </select>
  );
}

export const metrics = {
  tracked: 'Tracked hours',
  billable: 'Billable hours',
  earnings: 'Estimated earnings',
};
// A single set of amounts and percentages drives both the ring and the
// expandable table. Missing prices are distinct from a zero charge.
export function projectMix(rows: ReportRow[], metric: Metric, currency: string) {
  const amount = (row: ReportRow) => (metric === 'earnings' ? row.earnings[currency] : row[metric]);
  const total = rows.reduce((sum, row) => sum + (amount(row) ?? 0), 0);
  const share = (row: ReportRow) => (total ? (100 * (amount(row) ?? 0)) / total : 0);
  const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const percent = (row: ReportRow) => {
    if (amount(row) === undefined || !total) return '—';
    const n = share(row);
    return n > 0 && n < 0.1 ? '<0.1%' : decimal.format(n) + '%';
  };
  return { metric, currency, total, share, amount, percent };
}
export type ProjectMix = ReturnType<typeof projectMix>;

export function MixRing({
  rows,
  mix,
  highlight,
  toggle,
}: {
  rows: ReportRow[];
  mix: ProjectMix;
  highlight?: number;
  toggle: (id: number) => void;
}) {
  const { metric, currency, total, amount, share, percent } = mix;
  const formatted = (value: number) => (metric === 'earnings' ? moneyValue(value, currency) : span(value));
  const selected = rows.find((r) => r.projectId === highlight);
  const shown = selected ? amount(selected) : total;
  let offset = 0;
  return (
    <div id="mix-chart" className="project-mix">
      {total > 0 ? (
        <div className="share-ring">
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <circle cx="50" cy="50" r="42" stroke="var(--line)" />
            {rows.map((row) => {
              const { id, color, name } = row.project;
              const size = share(row);
              if (!size) return null;
              const start = offset;
              offset += size;
              const gap = size === 100 ? 0 : Math.min(0.24, size * 0.08);
              return (
                <circle
                  key={id}
                  className="project"
                  style={style(color)}
                  cx="50"
                  cy="50"
                  r="42"
                  pathLength="100"
                  strokeDasharray={size - gap + ' 100'}
                  strokeDashoffset={-start}
                  opacity={!selected || highlight === id ? 1 : 0.22}
                  onClick={() => toggle(id)}
                >
                  <title>{name + ' · ' + formatted(amount(row)!) + ' · ' + percent(row)}</title>
                </circle>
              );
            })}
          </svg>
          <div className="share-center" aria-live="polite">
            <span className="cut" title={selected?.project.name}>
              {selected ? selected.project.name : metrics[metric]}
            </span>
            <strong>{shown === undefined ? '—' : formatted(shown)}</strong>
            <span>
              {selected
                ? shown === undefined
                  ? 'No estimate in ' + currency
                  : percent(selected) + ' of total'
                : metric === 'earnings'
                  ? currency
                  : rows.length + (rows.length === 1 ? ' project' : ' projects')}
            </span>
          </div>
        </div>
      ) : (
        <p className="chart-empty">
          {rows.length
            ? 'No ' +
              metrics[metric].toLowerCase() +
              (metric === 'earnings' ? ' in ' + currency : '') +
              ' to compare this month.'
            : 'No projects recorded time this month.'}
        </p>
      )}
    </div>
  );
}

type ChartPeriod = 'week' | 'month';
type Preferences = { graph: GraphStyle; hidden: boolean };
type Options = {
  view?: View;
  metric?: Measure;
  mixMetric?: Metric;
  mixAscending?: Metric;
  currency?: string;
  weekCurrency?: string;
  visibility?: Visibility;
  week: Preferences;
  month: Preferences;
};

function preferences(period: ChartPeriod): Preferences {
  const defaults: Preferences = { graph: period === 'week' ? 'bars' : 'lines', hidden: false };
  try {
    const key = 'reports.' + period;
    const graph = localStorage.getItem(key + '.graph');
    return {
      graph: graph === 'bars' || graph === 'lines' ? graph : defaults.graph,
      hidden: localStorage.getItem(key + '.hidden') === 'true',
    };
  } catch {
    return defaults;
  }
}

// Store only display preferences. Project selections, amounts and dates
// stay within the open Reports screen.
export function useReportCharts() {
  const [options, setOptions] = useState<Options>(() => ({
    week: preferences('week'),
    month: preferences('month'),
  }));
  const change = (updates: Partial<Options>) => setOptions((prev) => ({ ...prev, ...updates }));
  const remember = (period: ChartPeriod, updates: Partial<Preferences>) => {
    setOptions((prev) => ({ ...prev, [period]: { ...prev[period], ...updates } }));
    try {
      for (const [key, value] of Object.entries(updates))
        localStorage.setItem('reports.' + period + '.' + key, String(value));
    } catch {
      // Still remember the selection while the report is open.
    }
  };
  return { options, change, remember };
}

export type ChartState = ReturnType<typeof useReportCharts>;

function ChartControls({
  weekly,
  view,
  billable,
  earnings,
  active,
  charts,
}: {
  weekly: boolean;
  view: View;
  billable: boolean;
  earnings: boolean;
  active: Measure;
  charts: ChartState;
}) {
  const { options, change, remember } = charts;
  const period = weekly ? 'week' : 'month';
  const label = weekly ? 'Weekly metric' : view === 'trend' ? 'Trend metric' : 'Project share by';
  const measures: [Measure, string][] = [['tracked', 'Tracked']];
  if (billable) measures.push(['billable', 'Billable']);
  if (earnings) measures.push(['earnings', 'Earnings']);
  if (view === 'trend' && billable) measures.push(['compare', 'Compare hours']);
  return (
    <>
      {measures.length > 1 && (
        <div className="seg chart-controls" role="group" aria-label={label}>
          {measures.map(([key, name]) => (
            <button
              key={key}
              aria-pressed={active === key}
              className={active === key ? 'picked' : ''}
              onClick={() =>
                change(
                  view === 'mix' && key !== 'compare'
                    ? { mixMetric: key, mixAscending: undefined }
                    : { metric: key },
                )
              }
            >
              {name}
            </button>
          ))}
        </div>
      )}
      {view === 'trend' && (
        <>
          <div className="seg graph-style" role="group" aria-label="Graph style">
            {(
              [
                ['bars', 'Bars', ChartColumn],
                ['lines', 'Lines', ChartLine],
              ] as const
            ).map(([key, name, Icon]) => (
              <button
                key={key}
                className={options[period].graph === key ? 'picked' : ''}
                aria-pressed={options[period].graph === key}
                onClick={() => remember(period, { graph: key })}
              >
                <Icon aria-hidden />
                {name}
              </button>
            ))}
          </div>
          <select
            className="report-currency graph-style-select"
            aria-label="Graph style"
            value={options[period].graph}
            onChange={(e) => remember(period, { graph: e.target.value as GraphStyle })}
          >
            <option value="bars">Bars</option>
            <option value="lines">Lines</option>
          </select>
        </>
      )}
    </>
  );
}

type Props = {
  ui: UI;
  charts: ChartState;
  select: (date: number) => void;
  children: (trend?: ProjectTrend) => ReactNode;
  notices?: ReactNode;
} & ({ days: BillingReport['week'] } | { report: BillingReport; trend: BillingReport['trend'] });

const views = [
  ['trend', '6-month trend', ChartNoAxesCombined],
  ['mix', 'Project mix', ChartPie],
] as const;

function plotDates(props: Props): PlotPoint[] {
  const { today } = props.ui;
  if ('days' in props) {
    return props.days.map((p) => ({
      ...p,
      date: p.day,
      label: weekday(p.day) + ' ' + new Date(p.day).getDate(),
      weekday: weekday(p.day),
      description: dateLabel(p.day, true),
      disabled: p.day > today || p.day < 0,
      current: p.day === today,
    }));
  }
  return props.trend.map((p) => {
    const current = p.month === monthStart(today);
    return {
      ...p,
      date: p.month,
      label: monthName(p.month, true),
      description: monthName(p.month) + (current ? ' through day ' + new Date(today).getDate() : ''),
      disabled: p.month < 0,
      current,
    };
  });
}
export function ReportCharts(props: Props) {
  const { ui, charts, children, select, notices } = props;
  const { options, change } = charts;
  const { state } = ui;
  const [highlight, setHighlight] = useState<number>();
  const [preview, setPreview] = useState<number>();
  const projects = useMemo(() => new Map(state.projects.map((p) => [p.id, p])), [state.projects]);
  const weekly = 'days' in props;
  const period = weekly ? 'week' : 'month';
  const { graph, hidden } = options[period];
  const billable = ui.billingEnabled;
  const view = weekly ? 'trend' : (options.view ?? 'trend');
  const showChart = (hidden: boolean) => {
    setPreview(undefined);
    setHighlight(undefined);
    charts.remember(period, { hidden });
  };
  // Pointer and keyboard previews only change local chart state. Keep the
  // plotted data and the project directory intact until their inputs change.
  const points = useMemo(() => plotDates(props), [props]);
  const codes =
    !billable || state.billing?.hideAmounts
      ? []
      : !weekly && view === 'mix'
        ? Object.keys(props.report.totals.earnings).sort()
        : [...new Set(points.flatMap((p) => Object.keys(p.earnings)))].sort();
  const requested = weekly ? options.weekCurrency : options.currency;
  const currency =
    requested && codes.includes(requested)
      ? requested
      : ((!weekly && codes.length ? Object.keys(props.report.totals.earnings).sort()[0] : undefined) ??
        codes[0]);
  const metric = view === 'mix' ? (options.mixMetric ?? 'tracked') : (options.metric ?? 'earnings');
  const active = !billable || (metric === 'earnings' && !codes.length) ? 'tracked' : metric;
  const earnings = active === 'earnings';
  const compare = active === 'compare';
  const code = earnings ? currency : undefined;
  const selected = weekly ? -1 : points.findIndex((p) => p.date === props.report.from);
  const index = preview ?? (weekly ? undefined : selected);
  const inspected = index === undefined ? undefined : points[index];
  const range = useMemo(
    () => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }),
    [clockFormat],
  );
  const caption = inspected
    ? !weekly && inspected.current
      ? range.formatRange(inspected.date, ui.today)
      : inspected.label
    : range.formatRange(points[0].date, Math.min(points.at(-1)!.date, ui.today));
  const series = useMemo(
    () =>
      !hidden && view === 'trend' && !compare
        ? projectSeries(points, projects, active, currency, options.visibility)
        : [],
    [points, projects, active, currency, options.visibility, hidden, view, compare],
  );
  const partial = series.some((s) => s.visible) && series.some((s) => !s.visible);
  const trend = useMemo<ProjectTrend | undefined>(
    () =>
      !hidden && view === 'trend'
        ? {
            metric: active,
            graph,
            points,
            currency: code,
            select,
            lines: new Map(series.map((line) => [line.project.id, line])),
            highlight: setHighlight,
            choose: (selection) =>
              change({
                visibility: selection.projects
                  ? {
                      ...options.visibility,
                      projects: { ...options.visibility?.projects, ...selection.projects },
                    }
                  : selection,
              }),
          }
        : undefined,
    [hidden, view, active, graph, points, code, select, series, change, options.visibility],
  );
  const directory = useMemo(() => children(trend), [children, trend]);
  // Sum the full week, including projects hidden on the chart. An absent
  // price for an individual day or month is distinct from a zero charge.
  const totalFor = (metric: Metric) => {
    const value = (p: PlotPoint) => (metric === 'earnings' ? p.earnings[currency] : p[metric]);
    const total = inspected ? value(inspected) : points.reduce((sum, p) => sum + (value(p) ?? 0), 0);
    if (total === undefined) return '—';
    return metric === 'earnings' ? moneyValue(total, currency) : span(total);
  };
  const picker = earnings && (
    <CurrencyPicker
      codes={codes}
      selected={currency}
      label="Chart currency"
      change={(c) => change(weekly ? { weekCurrency: c } : { currency: c })}
    />
  );
  const legend = earnings
    ? codes.length === 1
      ? 'Total earnings · ' + currency
      : 'Total'
    : 'Total ' + active + ' hours';
  return (
    <section
      className={'report-charts' + (weekly ? ' week-chart' : '')}
      aria-label={weekly ? 'Compare days' : 'Monthly graphs'}
    >
      <div className={'chart-navigation' + (weekly ? ' week-heading' : ' monthly-heading')}>
        {weekly ? (
          <h2>By day</h2>
        ) : (
          <div className="chart-views" role="group" aria-label="Report graph">
            {views.map(([value, label, Icon]) => (
              <button
                key={value}
                aria-pressed={view === value}
                onClick={() => {
                  change({ view: value });
                  if (hidden) showChart(false);
                }}
              >
                <Icon aria-hidden />
                {label}
              </button>
            ))}
          </div>
        )}
        {!hidden && (
          <div className="chart-tools">
            {view === 'mix' && picker}
            <ChartControls
              weekly={weekly}
              view={view}
              billable={billable}
              earnings={!!codes.length}
              active={active}
              charts={charts}
            />
          </div>
        )}
        <button
          className="chart-disclosure"
          aria-controls={view === 'mix' && !hidden ? 'mix-chart' : 'report-graph'}
          aria-expanded={!hidden}
          onClick={() => showChart(!hidden)}
        >
          {hidden ? 'Show chart' : 'Hide chart'} <ChevronDown aria-hidden />
        </button>
      </div>
      <div className={trend ? 'chart-layout with-trend' : 'chart-layout'}>
        <div className="chart-side">
          <div id="report-graph" hidden={!trend}>
            {trend && (
              <section
                className={'trend-overview graph-' + graph + (earnings ? ' earnings-trend' : '')}
                aria-label={earnings ? 'Earnings trend' : 'Hours trend'}
              >
                <div className="trend-panel">
                  <div className="spread chart-caption">
                    {compare ? (
                      <HoursKey />
                    ) : (
                      <span className="chart-key">
                        <span>
                          {graph === 'lines' ? (
                            <i className="total-key" />
                          ) : (
                            !series.some((s) => s.visible) && <i className="total-bar" />
                          )}
                          {legend}
                          {picker}
                        </span>
                        {graph === 'bars' && partial && (
                          <span>
                            <i className="other-projects" />
                            Other projects
                          </span>
                        )}
                      </span>
                    )}
                    <span className="lines-total">
                      <small>{caption}</small>
                      <strong>
                        {compare ? totalFor('tracked') + ' / ' + totalFor('billable') : totalFor(active)}
                      </strong>
                    </span>
                  </div>
                  <TrendPlot
                    points={points}
                    selected={selected}
                    weekly={weekly}
                    graph={graph}
                    metric={active}
                    currency={code}
                    series={series}
                    highlight={highlight}
                    select={select}
                    preview={setPreview}
                  />
                </div>
              </section>
            )}
          </div>
          {notices}
        </div>
        <div className="chart-directory">
          {trend && <SeriesLegend trend={trend} />}
          {directory}
        </div>
      </div>
    </section>
  );
}

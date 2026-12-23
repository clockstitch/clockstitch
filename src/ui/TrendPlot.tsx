import { type CSSProperties } from 'react';
import type { ChartPoint } from '../billing-report';
import { budgetTime } from '../budget';
import { hour } from '../billing';
import { money, moneyValue } from './Billing';
import { span, style } from './shared';
import { chartScale, trendPath, type GraphStyle, type Measure, type Series } from '../report-graphs';

export type PlotPoint = ChartPoint & {
  date: number;
  label: string;
  weekday?: string;
  description: string;
  disabled: boolean;
  current?: boolean;
};

// A tiny circle with a thick stroke has a hole when the GPU isn't drawing. A round line cap doesn't.
function Point({ x, y, width }: { x: number; y: number; width: number }) {
  return (
    <line
      x1={x}
      x2={x}
      y1={y}
      y2={y}
      vectorEffect="non-scaling-stroke"
      strokeLinecap="round"
      strokeWidth={width}
    />
  );
}

function ProjectTraces({
  lines,
  totals,
  hours,
  top,
  selected,
  highlight,
}: {
  lines: Series[];
  totals: (number | undefined)[];
  hours: boolean;
  top: number;
  selected: number;
  highlight?: number;
}) {
  return lines.map(({ project, values, dash }) => {
    const active = project.id === highlight;
    // No hours contributed is zero. Missing prices and future dates are gaps.
    const path = hours ? values.map((n, i) => (totals[i] === undefined ? undefined : (n ?? 0))) : values;
    // Leave a rim in the project color when one project supplies the entire total.
    const width = (value: number, i: number) =>
      value > 0 && value === totals[i] ? (i === selected ? 18 : 14) : i === selected || active ? 7 : 4;
    return (
      <g
        key={project.id}
        className="project project-trace"
        style={style(project.color)}
        opacity={highlight === undefined || active ? 1 : 0.2}
      >
        <path
          d={trendPath(path, top)}
          vectorEffect="non-scaling-stroke"
          fill="none"
          strokeWidth={active ? 5 : 2}
          strokeDasharray={dash}
          strokeLinejoin="round"
        />
        {values.map((value, i) =>
          value === undefined ? null : (
            <Point key={i} x={50 + i * 100} y={180 - (180 * value) / top} width={width(value, i)} />
          ),
        )}
      </g>
    );
  });
}

function StackedBar({
  series,
  index,
  value,
  highlight,
}: {
  series: Series[];
  index: number;
  value: number;
  highlight?: number;
}) {
  const rest = value - series.reduce((sum, s) => sum + (s.values[index] ?? 0), 0);
  return (
    <span className="stacked-bar" aria-hidden>
      {series.map(({ project, values, dash }) => {
        const amount = values[index];
        if (!amount) return null;
        return (
          <i
            key={project.id}
            className={'project' + (dash ? ' patterned' : '')}
            style={{
              ...style(project.color),
              flexGrow: amount / value,
              opacity: highlight === undefined || highlight === project.id ? 1 : 0.22,
            }}
          />
        );
      })}
      {rest > 0 && (
        <i className={series.length ? 'other-projects' : 'total-bar'} style={{ flexGrow: rest / value }} />
      )}
    </span>
  );
}

function CompareLines({ points, top }: { points: PlotPoint[]; top: number }) {
  return (['tracked', 'billable'] as const).map((key) => {
    const values = points.map((p) => (p.disabled ? undefined : p[key]));
    return (
      <g className={'compare-trace ' + key} key={key}>
        <path
          d={trendPath(values, top)}
          vectorEffect="non-scaling-stroke"
          fill="none"
          strokeWidth={2.5}
          strokeLinejoin="round"
          strokeDasharray={key === 'billable' ? '6 3' : undefined}
        />
        {values.map((n, i) =>
          n === undefined ? null : (
            <Point key={i} x={50 + i * 100} y={180 - (180 * n) / top} width={key === 'tracked' ? 7 : 5} />
          ),
        )}
      </g>
    );
  });
}

export function TrendPlot({
  points,
  weekly,
  selected,
  graph,
  metric,
  currency,
  series,
  highlight,
  select,
  preview,
}: {
  points: PlotPoint[];
  weekly: boolean;
  selected: number;
  graph: GraphStyle;
  metric: Measure;
  currency?: string;
  series: Series[];
  highlight?: number;
  select: (date: number) => void;
  preview: (index?: number) => void;
}) {
  const compare = metric === 'compare';
  const lines = graph === 'lines';
  const values = points.map((p) =>
    p.disabled
      ? undefined
      : compare
        ? Math.max(p.tracked, p.billable)
        : metric === 'earnings'
          ? p.earnings[currency!]
          : p[metric],
  );
  const max = Math.max(0, ...values.map((n) => n ?? 0));
  const intervals = weekly ? 4 : 3;
  const { unit, step, top, pointLabel, axis } = chartScale(max, currency, intervals);
  const width = points.length * 100;
  const active = series.filter((s) => s.visible);
  const focus = active.some((s) => s.project.id === highlight) ? highlight : undefined;
  const height = (value: number) => (value ? 'max(2px,' + (100 * value) / top + '%)' : '0%');
  return (
    <div
      className={'trend' + (weekly ? ' week-plot' : '')}
      role="group"
      aria-label={weekly ? 'Open a day report' : 'Choose a month'}
    >
      <div className="trend-axis" aria-hidden>
        {Array.from({ length: intervals + 1 }, (_, i) => (
          <span key={i}>{axis((intervals - i) * step)}</span>
        ))}
      </div>
      <div className="trend-plot" onPointerLeave={() => preview()}>
        <svg aria-hidden viewBox={'0 0 ' + width + ' 180'} preserveAspectRatio="none">
          {Array.from({ length: intervals + 1 }, (_, i) => {
            const y = (i * 180) / intervals;
            return (
              <line
                key={i}
                x1="0"
                x2={width}
                y1={y}
                y2={y}
                stroke="var(--line)"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
          {lines &&
            (compare ? (
              <CompareLines points={points} top={top} />
            ) : (
              <>
                <ProjectTraces
                  lines={active}
                  totals={values}
                  hours={!currency}
                  top={top}
                  selected={selected}
                  highlight={focus}
                />
                <path
                  d={trendPath(values, top)}
                  fill="none"
                  stroke="var(--trend-color)"
                  strokeWidth={3}
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ))}
        </svg>
        {points.map((p, i) => {
          const { date, tracked, billable, disabled } = p;
          const value = values[i];
          const detail = compare
            ? span(tracked) + ' tracked, ' + span(billable) + ' billable'
            : value === undefined
              ? 'No priced work in ' + currency
              : currency
                ? money(value, currency) + ' estimated'
                : span(value) + ' ' + metric;
          const hint = p.description + (disabled ? '' : ' · ' + detail);
          const empty = value === undefined;
          const exact = empty
            ? '—'
            : currency
              ? moneyValue(value, currency).replace(currency, '').trim()
              : value
                ? budgetTime(value)
                : '0h';
          const short = empty
            ? '—'
            : currency
              ? value > 0 && value < unit
                ? exact
                : pointLabel.format(value / unit)
              : value >= hour && exact.length > 5
                ? exact.replace(' ', '')
                : exact.replace(' min', 'm');
          const rise = (Math.max(values[i - 1] ?? 0, values[i + 1] ?? 0) - (value ?? 0)) / top;
          const wide = weekly && exact.length <= 7 ? exact : currency ? short : exact;
          const clearance = (text: string) => rise * points.length * (text.length / 2 + 0.25) + 'ch';
          const label = (
            <span
              className="plot-value"
              aria-hidden
              style={
                lines
                  ? ({ '--lift': clearance(wide), '--short-lift': clearance(short) } as CSSProperties)
                  : undefined
              }
            >
              <b>{wide}</b>
              <b>{short}</b>
            </span>
          );
          return (
            <button
              key={date}
              aria-current={weekly && p.current ? 'date' : undefined}
              aria-pressed={weekly ? undefined : i === selected}
              title={hint}
              disabled={disabled}
              aria-description={hint + (weekly && !disabled ? ' · Open day report' : '')}
              onClick={() => select(date)}
              onPointerEnter={() => preview(disabled ? undefined : i)}
              onFocus={() => preview(i)}
              onBlur={() => preview()}
              style={{ '--size': height(value ?? 0) } as CSSProperties}
            >
              <span className="trend-label">
                {p.weekday ? (
                  <>
                    {p.weekday}
                    <span className="day-number"> {new Date(p.date).getDate()}</span>
                  </>
                ) : (
                  p.label
                )}
              </span>
              {!disabled &&
                (compare ? (
                  !lines && (
                    <span className="trend-bars" aria-hidden>
                      <i className="tracked-color" style={{ height: height(tracked) }} />
                      <i className="billable-color" style={{ height: height(billable) }} />
                    </span>
                  )
                ) : value === undefined ? (
                  <span className="trend-gap">—</span>
                ) : lines ? (
                  <span className="trend-point" style={{ bottom: (100 * value) / top + '%' }}>
                    {label}
                  </span>
                ) : (
                  <>
                    <StackedBar series={active} value={value} index={i} highlight={focus} />
                    {label}
                  </>
                ))}
            </button>
          );
        })}
      </div>
    </div>
  );
}

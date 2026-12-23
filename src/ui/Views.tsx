import { flushSync } from 'react-dom';
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { ArrowUpRight, Clock3, Search } from 'lucide-react';
import type { LiveMeter } from '../budget';
import type { Charge } from '../ledger';
import type { State } from '../model';
import type { BillingQuery } from '../billing-model';
import { billingDate, hasBillingIn, indexPolicies } from '../billing';
import { calendarFor } from '../billing-calendar';
import {
  type UI,
  pages,
  Appearance,
  Name,
  Running,
  NewProject,
  Picker,
  AddTime,
  TimerButton,
  live,
  dateFormatter,
  useRowAction,
  Stats,
  Strip,
  Heading,
  style,
  span,
  entryTime,
  duration,
  clock,
  clockFormat,
  preciseClock,
  dateLabel,
  Tile,
  icons,
  api,
} from './shared';
import { addDays, ordered, dayStart, summary, weekStart, type Project, type Entry } from '../model';
import { cycle } from './clock';
import { Dialog } from './Dialogs';
import { TrackingSettings } from './TrackingSettings';
import { BackupSettings, BackupDestination } from './Backups';
import { AlertDelivery, BillingSettings, ZoneSetting } from './BillingSettings';
import { defaultReminder, limitLabel, reminderLimits } from '../reminders';
import {
  BillingReportView,
  DailyBreakdown,
  DayEntries,
  MonthPicker,
  ReportExport,
  ReportProject,
} from './BillingReport';
import { RangePicker, ReportOptions, reportQuery, ReportScopeNote } from './ReportOptions';
import { trackedWeek } from '../report-graphs';
import { ReportCharts, useReportCharts } from './ReportCharts';
import { TrendAmount, type ProjectTrend } from './SeriesLegend';
import { ProjectFilter, useProjectFilter } from './ProjectFilter';
import { StartAgain } from './StartAgain';
import {
  ProjectBudget,
  ProjectRate,
  EntryCharge,
  DailyDetails,
  useReport,
  useProjectMeters,
} from './Billing';

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="blank">
      <Clock3 />
      {children}
    </div>
  );
}
function Segment({
  first,
  last,
  selected,
  set,
}: {
  first: string;
  last: string;
  selected: boolean;
  set: (value: boolean) => void;
}) {
  return (
    <div className="seg">
      {[first, last].map((v, i) => (
        <button
          key={v}
          className={selected === !!i ? 'picked' : ''}
          aria-pressed={selected === !!i}
          onClick={() => set(!!i)}
        >
          {v}
        </button>
      ))}
    </div>
  );
}
const ProjectRow = memo(function ProjectRow({
  p,
  open,
  toggle,
  act,
  setArchived,
  time,
  active,
  policies,
  hidden,
  billingEnabled,
  meters,
  loading,
  failed,
  now,
  date,
  columns,
  order,
  dragging,
}: Pick<UI, 'open' | 'toggle' | 'act' | 'billingEnabled'> & {
  p: Project;
  order?: Reorder;
  dragging?: boolean;
  setArchived: (value: boolean) => void;
  time: number;
  active: boolean;
  policies: ReturnType<typeof indexPolicies>;
  hidden?: boolean;
  meters?: LiveMeter[];
  loading: boolean;
  failed?: boolean;
  now: number;
  date: string;
  columns: string;
}) {
  const { archived } = p;
  const policy = policies.at(p.id, date);
  const edit = () => open({ kind: 'project', project: p });
  return (
    <div
      ref={order && ((el) => order.register(p.id, el))}
      className={'project entry ' + columns + (dragging ? ' dragging' : '')}
      style={style(p.color)}
    >
      {order && (
        <button
          type="button"
          className="drag-handle"
          title="Drag to reorder"
          aria-label={'Move ' + p.name}
          aria-keyshortcuts="ArrowUp ArrowDown"
          onPointerDown={(e) => order.grab(p.id, e)}
          onPointerMove={order.move}
          onPointerUp={order.drop}
          onPointerCancel={order.cancel}
          onLostPointerCapture={order.cancel}
          onKeyDown={(e) => order.key(p.id, e)}
        >
          {icons.grip}
        </button>
      )}
      <div className="project-identity">
        <Name p={p} onClick={edit} />
        <small>{archived ? 'Archived' : span(time) + ' today'}</small>
      </div>
      {billingEnabled && <ProjectRate p={p} policy={policy} hidden={hidden} open={open} />}
      <ProjectBudget
        p={p}
        open={open}
        now={now}
        meters={meters}
        billingEnabled={billingEnabled}
        manage={{ configured: policy.budget, loading, failed }}
      />
      <div className="row project-actions">
        {!archived && (
          <button
            className="iconbutton"
            title={'Archive ' + p.name}
            onClick={() => open({ kind: 'archive', project: p })}
          >
            {icons.archive}
          </button>
        )}
        <button className="iconbutton" onClick={edit} title={'Edit ' + p.name}>
          {icons.edit}
        </button>
        {archived ? (
          <button
            className="outline project-restore"
            onClick={() =>
              void act({ kind: 'archive', id: p.id, archived: false }).then((ok) => ok && setArchived(false))
            }
          >
            Restore
          </button>
        ) : (
          <TimerButton active={active} toggle={toggle} p={p} />
        )}
      </div>
    </div>
  );
});
type Reorder = {
  register: (id: number, el: HTMLDivElement | null) => void;
  grab: (id: number, e: PointerEvent<HTMLButtonElement>) => void;
  move: (e: PointerEvent<HTMLButtonElement>) => void;
  drop: () => void;
  cancel: () => void;
  key: (id: number, e: KeyboardEvent<HTMLButtonElement>) => void;
};
// Drag a handle, or use the arrow keys on it, to reorder active projects.
// The new order shows at once and is saved when the pointer is released.
function useReorder(projects: Project[], act: UI['act']) {
  const [preview, setPreview] = useState<number[]>();
  const [dragging, setDragging] = useState<number>();
  const rows = useRef(new Map<number, HTMLDivElement>());
  const drag = useRef<{ id: number; start: number[]; ids: number[] }>(undefined);
  // A committed or rejected order arrives as a new project list.
  useEffect(() => {
    if (!drag.current) setPreview(undefined);
  }, [projects]);
  const save = async (start: number[], ids: number[]) => {
    if (ids.join() === start.join()) return setPreview(undefined);
    setPreview(ids);
    if (!(await act({ kind: 'reorder', ids }))) setPreview(undefined);
  };
  const order: Reorder = {
    register(id, el) {
      if (el) rows.current.set(id, el);
      else rows.current.delete(id);
    },
    grab(id, e) {
      if (e.button !== 0 || drag.current) return;
      e.preventDefault();
      e.currentTarget.focus();
      e.currentTarget.setPointerCapture(e.pointerId);
      const start = projects.map((p) => p.id);
      drag.current = { id, start, ids: start };
      setDragging(id);
    },
    move(e) {
      const d = drag.current;
      if (!d) return;
      const rest = d.ids.filter((id) => id !== d.id);
      const at = rest.filter((id) => {
        const box = rows.current.get(id)?.getBoundingClientRect();
        return box && box.top + box.height / 2 < e.clientY;
      }).length;
      const ids = rest.toSpliced(at, 0, d.id);
      if (ids.join() === d.ids.join()) return;
      d.ids = ids;
      setPreview(ids);
      rows.current.get(d.id)?.scrollIntoView({ block: 'nearest' });
    },
    drop() {
      const d = drag.current;
      if (!d) return;
      drag.current = undefined;
      setDragging(undefined);
      void save(d.start, d.ids);
    },
    cancel() {
      if (!drag.current) return;
      drag.current = undefined;
      setDragging(undefined);
      setPreview(undefined);
    },
    key(id, e) {
      const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      if (!step || drag.current) return;
      e.preventDefault();
      const start = (preview ?? projects.map((p) => p.id)).slice();
      const from = start.indexOf(id);
      const to = from + step;
      if (from < 0 || to < 0 || to >= start.length) return;
      void save(start, start.toSpliced(from, 1).toSpliced(to, 0, id));
    },
  };
  const latest = useRef(order);
  useLayoutEffect(() => {
    latest.current = order;
  });
  // Stable callbacks keep memoized rows from re-rendering on every timer tick.
  const [stable] = useState<Reorder>(() => ({
    register: (id, el) => latest.current.register(id, el),
    grab: (id, e) => latest.current.grab(id, e),
    move: (e) => latest.current.move(e),
    drop: () => latest.current.drop(),
    cancel: () => latest.current.cancel(),
    key: (id, e) => latest.current.key(id, e),
  }));
  const shown = useMemo(() => {
    if (!preview || preview.length !== projects.length) return projects;
    const byId = new Map(projects.map((p) => [p.id, p]));
    const list = preview.map((id) => byId.get(id));
    return list.every(Boolean) ? (list as Project[]) : projects;
  }, [preview, projects]);
  return { order: stable, shown, dragging };
}
export function Projects({ ui }: { ui: UI }) {
  const { state, now, open, billingEnabled } = ui;
  const act = useRowAction(ui.act);
  const [archived, setArchived] = useState(
    () => !!state.projects.length && state.projects.every((p) => p.archived),
  );
  const all = useMemo(
    () => (archived ? state.projects.filter((p) => p.archived) : ordered(state.projects)),
    [archived, state.projects],
  );
  const { order, shown, dragging } = useReorder(all, act);
  const filter = useProjectFilter(shown);
  const projects = filter.matches;
  const columns = 'project-columns' + (billingEnabled ? '' : ' tracking-only');
  const meters = useProjectMeters(ui.budgets);
  const today = dayStart(now);
  const policies = useMemo(() => indexPolicies(state.billing), [state.billing]);
  const date = billingDate(state.billing, now);
  const data = summary(state.entries, today, now, now);
  return (
    <>
      <Heading title={pages.projects[0]}>
        <NewProject ui={ui} />
      </Heading>
      <div className="spread">
        <Segment first="Active" last="Archived" selected={archived} set={setArchived} />
        <small>
          {projects.length} {filter.active ? 'of ' + all.length + ' ' : ''}
          {all.length === 1 ? 'project' : 'projects'}
        </small>
      </div>
      <ProjectFilter filter={filter} />
      <div className={'groupname ' + columns}>
        <span>Project</span>
        {billingEnabled && <span className="billing-heading">Billing</span>}
        <span>Hour budget</span>
      </div>
      {projects.map((p) => (
        <ProjectRow
          key={p.id}
          p={p}
          open={open}
          toggle={ui.toggle}
          act={act}
          setArchived={setArchived}
          time={data.totals.get(p.id) ?? 0}
          columns={columns}
          policies={policies}
          hidden={state.billing?.hideAmounts}
          billingEnabled={billingEnabled}
          meters={meters.get(p.id)}
          now={live(state, p) ? now : today}
          date={date}
          loading={!ui.budgets}
          failed={ui.budgets?.failed}
          active={!!live(state, p)}
          // A partial list cannot be reordered.
          order={archived || filter.active || projects.length < 2 ? undefined : order}
          dragging={dragging === p.id}
        />
      ))}
      {!projects.length && (
        <Empty>
          {filter.active ? 'No matching projects' : archived ? 'No archived projects' : 'No active projects'}
        </Empty>
      )}
    </>
  );
}
function HistoryStatus({ ui }: { ui: UI }) {
  return (
    <p role="status" className="history-status">
      {ui.historyStatus === 'error'
        ? 'Could not load this week. Choose another date to try again.'
        : ui.historyStatus
          ? 'Loading entries…'
          : ''}
    </p>
  );
}
function UndoNotice({ restore, dismiss }: NonNullable<UI['undo']>) {
  const notice = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = notice.current!;
    const main = bar.closest('main')!;
    main.scrollTo(0, 0);
    return () => {
      if (bar.contains(document.activeElement)) main.querySelector('h1')?.focus();
    };
  }, []);
  return (
    <div className="row undo-notice" ref={notice}>
      <span>Time entry deleted</span>
      <button className="tlink" onClick={restore}>
        Undo
      </button>
      <button className="ghost" aria-label="Dismiss undo" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  );
}
export function EntriesHeader({ ui, children }: { ui: UI; children?: ReactNode }) {
  return (
    <>
      <Heading title={pages.history[0]}>
        <NewProject ui={ui} />
        <AddTime ui={ui} />
      </Heading>
      <div role="status" className="sr-only">
        {ui.undo &&
          (ui.undo.count === 1
            ? 'Time entry deleted. Undo is available.'
            : `${ui.undo.count} time entries deleted. Undo restores the last entry.`)}
      </div>
      {ui.undo && <UndoNotice {...ui.undo} />}
      {children ?? (
        <>
          <div className="spread entry-toolbar">
            <Picker ui={ui} />
            <div className="row">
              <button className="ghost open-search" onClick={() => ui.setSearch({ text: '', focus: 1 })}>
                <Search />
                Search
              </button>
              <Segment
                first="List"
                last="Timeline"
                selected={ui.page === 'day'}
                set={(timeline) => ui.go(timeline ? 'day' : 'history')}
              />
            </div>
          </div>
          <HistoryStatus ui={ui} />
        </>
      )}
    </>
  );
}
// Entry objects are replaced on edit. Reuse their localized labels across
// List and Timeline until the system clock format changes.
const times = new WeakMap<Entry, { format: (ms: number) => string; start: string; end: string }>();
function entryTimes(e: Entry, format: (ms: number) => string) {
  let labels = times.get(e);
  if (labels?.format !== format) {
    labels = { format, start: format(e.start), end: e.end === null ? 'Now' : format(e.end) };
    times.set(e, labels);
  }
  return labels;
}
const EntryRow = memo(function EntryRow({
  e,
  p,
  date,
  until,
  end,
  seconds,
  open,
  start,
  blocked,
  format,
  billing,
  row,
  daily,
  chargeUntil,
  elsewhere,
  loading,
  expanded,
  setExpanded,
}: Pick<UI, 'open'> & {
  e: Entry;
  p: Project;
  date: number;
  until: number;
  end: number;
  seconds: boolean;
  start: UI['act'];
  blocked: boolean;
  format: (ms: number) => string;
  billing: boolean;
  row?: Charge;
  daily?: Charge;
  chargeUntil: number;
  elsewhere?: string;
  loading: boolean;
  expanded?: State;
  setExpanded: (id?: string) => void;
}) {
  const detailId = 'rounding-' + date + '-' + e.id;
  const length = Math.min(until, end) - Math.max(e.start, date);
  const edit = () => open({ kind: 'session', date, entry: e });
  const labels = entryTimes(e, format);
  return (
    <div className={'project entry' + (billing ? ' ledger-row' : '')}>
      <Name p={p} sub={e.note || (billing ? undefined : 'Time entry')} onClick={edit} />
      <span className="range">
        {(e.start < date ? 'Earlier' : labels.start) + ' – ' + (end >= until ? 'Next day' : labels.end)}
      </span>
      <span className={'mono ' + (e.end === null ? 'on' : 'entry-time')} title={duration(length)}>
        {e.end === null ? duration(length, seconds) : entryTime(length, seconds)}
      </span>
      {billing && (
        <EntryCharge
          row={row}
          daily={
            daily && {
              charge: daily,
              // Only the last contributing interval carries the shared amount.
              primary: daily.end === Math.min(end, chargeUntil),
              name: p.name,
              detailId,
              open: !!expanded,
              toggle: () => setExpanded(expanded ? undefined : detailId),
            }
          }
          running={e.end === null}
          loading={loading}
          elsewhere={elsewhere}
        />
      )}
      <div className="entry-actions">
        <StartAgain e={e} p={p} blocked={blocked} start={start} />
        <button className="iconbutton" onClick={edit} title={'Edit ' + p.name + ' time entry'}>
          {icons.edit}
        </button>
      </div>
      {daily && expanded && <DailyDetails charge={daily} project={p} state={expanded} id={detailId} />}
    </div>
  );
});
function useDayEntries(entries: Entry[], date: number, until: number, now: number) {
  const started = now > date;
  return useMemo(
    () => entries.filter((e) => e.start < until && (e.end === null ? started : e.end > date)),
    [entries, date, until, started],
  );
}
export function History({ ui }: { ui: UI }) {
  const { date, state, now } = ui,
    until = addDays(date, 1);
  const es = useDayEntries(state.entries, date, until, now);
  const total = es.reduce(
    (ms, e) => ms + Math.max(0, Math.min(until, e.end ?? now) - Math.max(date, e.start)),
    0,
  );
  const billing = ui.billingEnabled;
  const ledgerClass = billing ? ' ledger-row' : '';
  const { report, failed, retry } = useReport(ui, { day: ui.date, period: 'day' }, billing);
  const [expanded, setExpanded] = useState<string>();
  const start = useRowAction(ui.act);
  const dailyCharges = useMemo(() => new Map(report?.projects.map((p) => [p.projectId, p.daily])), [report]);
  const byId = useMemo(() => new Map(state.projects.map((p) => [p.id, p])), [state.projects]);
  // A billing date in another time zone starts and ends during these entries.
  const zone = report?.zone;
  const calendar = calendarFor(state.billing?.zone);
  if (ui.historyStatus === 'loading' || ui.historyStatus === 'error') return <EntriesHeader ui={ui} />;
  return (
    <>
      <EntriesHeader ui={ui} />
      {billing && es.length > 0 ? (
        <>
          <div className="spread ledger-total">
            <small>
              {es.length} {es.length === 1 ? 'entry' : 'entries'}
            </small>
            <div className="row">
              <span>
                <b>{span(total)}</b> tracked
              </span>
              {report && !zone && (
                <span>
                  <b>{span(report.totals.billable)}</b> billable
                </span>
              )}
            </div>
          </div>
          <div className={'groupname' + ledgerClass}>
            <span>Project &amp; note</span>
            <span>Time</span>
            <span>Tracked</span>
            <span>Billable</span>
          </div>
        </>
      ) : (
        <div className="groupname">
          {es.length} {es.length === 1 ? 'entry' : 'entries'}
          <span>{span(total)} tracked</span>
        </div>
      )}
      {es.map((e) => {
        const p = byId.get(e.projectId)!;
        const row = report?.entries[e.id];
        const elsewhere =
          zone && ((e.end ?? now) <= zone.from || e.start >= zone.until)
            ? dateLabel(calendar.toLocal(calendar.dayStart(e.start)), true)
            : undefined;
        const daily =
          !row && !elsewhere && e.end !== null && e.end > e.start ? dailyCharges.get(e.projectId) : undefined;
        const length = Math.min(until, e.end ?? now) - Math.max(e.start, date);
        const short = e.end !== null && length < 60_000;
        return (
          <EntryRow
            key={e.id}
            e={e}
            p={p}
            date={date}
            until={until}
            end={e.end ?? now}
            seconds={state.settings.seconds}
            open={ui.open}
            start={start}
            blocked={!!live(state, p)}
            format={short ? preciseClock.format : clockFormat.format}
            billing={billing}
            row={row}
            daily={daily}
            chargeUntil={zone?.until ?? until}
            elsewhere={elsewhere}
            loading={!report}
            expanded={expanded === 'rounding-' + date + '-' + e.id ? state : undefined}
            setExpanded={setExpanded}
          />
        );
      })}
      {failed && (
        <p role="alert">
          Billing details unavailable.{' '}
          <button className="tlink" onClick={retry}>
            Try again
          </button>
        </p>
      )}
      {!es.length && (
        <Empty>
          {state.projects.length
            ? 'No entries this day'
            : 'Create a project to start tracking or add past time.'}
        </Empty>
      )}
    </>
  );
}
type TimelineScale = {
  date: number;
  until: number;
  today: boolean;
  axisWidth: number;
  position: (time: number) => number;
  format: (time: number) => string;
};
const TimelineRow = memo(function TimelineRow({
  p,
  entries = [],
  runningAt,
  time,
  scale,
  open,
  toggle,
  selectEntries,
}: Pick<UI, 'open' | 'toggle'> & {
  p: Project;
  entries?: Entry[];
  runningAt?: number;
  time: string;
  scale: TimelineScale;
  selectEntries: (ids: Set<number>) => void;
}) {
  const { date, until, today, axisWidth, position, format } = scale;
  // Only running projects receive a new timestamp on every tick.
  const end = (entry: Entry) => entry.end ?? runningAt!;
  // Group hit targets only when they would collide. Entries and their
  // timestamps stay separate and can still be opened individually.
  const groups: { left: number; right: number; items: Entry[] }[] = [];
  const min = Math.min(1, 26 / Math.max(1, axisWidth));
  for (const entry of entries) {
    const left = Math.min(position(entry.start), 1 - min);
    const right = Math.max(position(end(entry)), left + min);
    const previous = groups.at(-1);
    if (previous && left + 1e-9 < previous.right) {
      previous.items.push(entry);
      previous.right = Math.max(previous.right, right);
    } else groups.push({ left, right, items: [entry] });
  }
  return (
    <div className="project timeline-row" style={style(p.color)}>
      <div className="linetitle">
        <Name p={p} simple onClick={() => open({ kind: 'project', project: p })} sub={time} />
      </div>
      <div className="lane">
        {groups.map(({ left, right, items }) => {
          const e = items[0];
          const multiple = items.length > 1;
          const elapsed = span(Math.min(until, end(e)) - Math.max(date, e.start));
          const labels = multiple ? null : entryTimes(e, format);
          const title =
            p.name + ' · ' + (labels ? labels.start + ' – ' + labels.end : items.length + ' time entries');
          return (
            <button
              key={e.id}
              title={title}
              aria-label={multiple ? title : title + ' · ' + elapsed}
              className={
                'block ' + (items.some((e) => e.end === null) ? 'current ' : '') + (multiple ? 'grouped' : '')
              }
              style={{ left: left * 100 + '%', width: (right - left) * 100 + '%' }}
              onClick={() =>
                multiple
                  ? selectEntries(new Set(items.map((e) => e.id)))
                  : open({ kind: 'session', date, entry: e })
              }
            >
              {multiple ? <b>{items.length}</b> : <span>{elapsed}</span>}
            </button>
          );
        })}
      </div>
      <div className="linebutton">
        {!p.archived &&
          (today ? (
            <TimerButton active={runningAt !== undefined} toggle={toggle} p={p} />
          ) : (
            <button
              className="iconbutton"
              title={'Add time for ' + p.name}
              onClick={() => open({ kind: 'add', date, projectId: p.id })}
            >
              {icons.add}
            </button>
          ))}
      </div>
    </div>
  );
});
// A bare 24-hour number does not read as a time.
const hourLabel = (t: number) => (cycle === '24' ? clock(t) : hourName(t));
const hourName = dateFormatter({ hour: 'numeric' });
export function Day({ ui }: { ui: UI }) {
  const { date, now, state } = ui,
    today = date === dayStart(now),
    until = addDays(date, 1),
    hour = 3600000;
  const es = useDayEntries(state.entries, date, until, now);
  const data = summary(es, date, until, now);
  const { report } = useReport(ui, { day: ui.date, period: 'day' }, ui.billingEnabled);
  const projects = [
    ...ordered(state.projects),
    ...state.projects.filter((p) => p.archived && data.totals.has(p.id)),
  ];
  const [selection, selectEntries] = useState<Set<number>>();
  const axis = useRef<HTMLDivElement>(null);
  const [axisWidth, setAxisWidth] = useState(0);
  useLayoutEffect(() => {
    const el = axis.current;
    if (!el) return;
    const measure = () => setAxisWidth(el.clientWidth);
    measure();
    // The grid already has its new width. Commit the matching labels and
    // entry groups before paint so a narrow frame cannot show the old ticks.
    const observer = new ResizeObserver(() => flushSync(measure));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ui.historyStatus]);
  const ref = today ? now : date + 12 * hour;
  const first = es.reduce((t, e) => Math.min(t, e.start), ref - 3 * hour),
    last = es.reduce((t, e) => Math.max(t, e.end ?? now), ref + hour);
  const from = Math.max(date, date + Math.floor((first - date) / hour) * hour);
  const to = Math.min(until, Math.max(from + 6 * hour, date + Math.ceil((last - date) / hour) * hour));
  const format = clockFormat.format;
  const scale = useMemo(
    () => ({
      date,
      until,
      today,
      axisWidth,
      format,
      position: (t: number) => Math.max(0, Math.min(1, (t - from) / (to - from))),
    }),
    [date, until, today, axisWidth, format, from, to],
  );
  const { position } = scale;
  const lanes = useMemo(() => {
    const byProject = new Map<number, Entry[]>();
    for (const entry of es.toReversed()) {
      const entries = byProject.get(entry.projectId) ?? [];
      entries.push(entry);
      byProject.set(entry.projectId, entries);
    }
    return byProject;
  }, [es]);
  if (ui.historyStatus === 'loading' || ui.historyStatus === 'error') return <EntriesHeader ui={ui} />;
  const count = Math.max(1, Math.min(8, Math.floor(axisWidth / 64)));
  const step = Math.ceil((to - from) / hour / count) * hour;
  const choices = selection ? es.filter((e) => selection.has(e.id)) : [];
  const ticks = [];
  for (let t = from; t < to; t += step) {
    if (today && Math.abs(position(t) - position(now)) * axisWidth < 62) continue;
    const tick = hourLabel(t);
    ticks.push(
      <span key={t} style={{ left: position(t) * 100 + '%' }}>
        {tick}
      </span>,
    );
  }
  return (
    <>
      <EntriesHeader ui={ui} />
      {choices.length > 0 && (
        <Dialog title="Choose a time entry" close={() => selectEntries(undefined)}>
          {choices.map((e) => (
            <button
              className="outline entry-choice"
              key={e.id}
              onClick={() => {
                selectEntries(undefined);
                ui.open({ kind: 'session', date, entry: e });
              }}
            >
              <span className="cut">
                {dayStart(e.start) !== date && dateLabel(e.start, true) + ' '}
                {clock(e.start, state.settings.seconds)} · {e.note || 'Time entry'}
              </span>
              {e.end === null ? 'Running' : entryTime(e.end - e.start, state.settings.seconds)}
            </button>
          ))}
        </Dialog>
      )}
      <div className="day">
        <div className="gantt" style={{ '--unit': (100 * step) / (to - from) + '%' } as CSSProperties}>
          <div className="nowhead">Projects</div>
          <div className="axis" ref={axis}>
            {ticks}
          </div>
          <div />
          {/* Measure the axis in the layout effect before building the rows. */}
          {axisWidth > 0 &&
            projects.map((p) => (
              <TimelineRow
                key={p.id}
                p={p}
                entries={lanes.get(p.id)}
                runningAt={live(state, p) ? now : undefined}
                time={span(data.totals.get(p.id) ?? 0)}
                scale={scale}
                open={ui.open}
                toggle={ui.toggle}
                selectEntries={selectEntries}
              />
            ))}
          {!!projects.length && today && (
            <div className="needle" style={{ '--at': position(now) } as CSSProperties}>
              <span>{clock(now)}</span>
            </div>
          )}
        </div>
        {!projects.length && <Empty>Add a project to see your timeline</Empty>}
        <div className="footday">
          <Stats data={data} billable={report?.zone ? undefined : report?.totals.billable} />
          {today ? (
            <Running ui={ui} />
          ) : (
            <button className="tlink" onClick={() => ui.go('history')}>
              View time entries <ArrowUpRight />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
function ProjectDays({
  ui,
  days,
  id,
  openDay,
}: {
  ui: UI;
  days: ReturnType<typeof trackedWeek>;
  id: number;
  openDay: (day: number) => void;
}) {
  return (
    <DailyBreakdown
      days={days
        .filter((d) => d.byProject[id])
        .map((d) => ({ day: d.day, tracked: d.byProject[id].tracked, billable: 0 }))}
      ui={ui}
      openDay={openDay}
    />
  );
}
function TimeReport({
  ui,
  charts,
  openDay,
}: {
  ui: UI;
  charts: ReturnType<typeof useReportCharts>;
  openDay: (day: number) => void;
}) {
  const week = ui.period === 'week';
  const { now, state, date } = ui,
    from = week ? weekStart(date, state.settings.sundayStart) : date,
    until = addDays(from, week ? 7 : 1);
  const d = summary(state.entries, from, until, now);
  const projects = state.projects
    .filter((p) => d.totals.has(p.id))
    .sort((a, b) => d.totals.get(b.id)! - d.totals.get(a.id)!);
  const days = week ? trackedWeek(state.entries, from, now) : [];
  const list = (trend?: ProjectTrend) => (
    <>
      <div className={trend ? 'trend-columns groupname' : 'groupname'}>
        <span>{trend ? 'Week total' : 'Project'}</span>
        <span>Tracked time</span>
      </div>
      {projects.map((p) => (
        <ReportProject
          key={p.id}
          periodStart={from}
          project={p}
          trend={trend}
          className="time-project"
          heading={
            <summary className={trend ? 'trend-summary' : 'project entry'}>
              {trend ? (
                <>
                  <strong className="trend-name">{p.name}</strong>
                  <TrendAmount trend={trend} totals={{ tracked: d.totals.get(p.id)! }} />
                  {icons.next}
                </>
              ) : (
                <>
                  <Tile p={p} />
                  <span className="stack expand">
                    <strong className="cut">{p.name}</strong>
                    <small>{d.counts.get(p.id) === 1 ? '1 entry' : d.counts.get(p.id) + ' entries'}</small>
                  </span>
                  {icons.next}
                  <span className="mono entry-time" title={duration(d.totals.get(p.id)!)}>
                    {span(d.totals.get(p.id)!)}
                  </span>
                </>
              )}
            </summary>
          }
        >
          {week ? (
            <ProjectDays ui={ui} days={days} id={p.id} openDay={openDay} />
          ) : (
            <DayEntries ui={ui} projectId={p.id} />
          )}
        </ReportProject>
      ))}
      {!projects.length && <Empty>No time tracked in this period</Empty>}
    </>
  );

  return (
    <>
      <Stats data={d} report />
      {week ? (
        <ReportCharts ui={ui} days={days} charts={charts} select={openDay}>
          {list}
        </ReportCharts>
      ) : (
        <>
          <Strip data={d} ui={ui} />
          {list()}
        </>
      )}
    </>
  );
}
export function Reports({ ui: app }: { ui: UI }) {
  // The dates on screen decide whether billing shows, so past amounts stay
  // here after a project is archived or its billing ends.
  const { state } = app;
  const query = reportQuery(app);
  const scope = JSON.stringify(query);
  const billingEnabled = useMemo(
    () => hasBillingIn(state, JSON.parse(scope) as BillingQuery),
    [state, scope],
  );
  const [notes, setNotes] = useState(false);
  const ui = { ...app, billingEnabled };
  const dayTab = useRef<HTMLButtonElement>(null);
  const charts = useReportCharts();
  function openDay(day: number) {
    ui.setDate(day);
    ui.setPeriod('day');
    dayTab.current?.focus();
  }
  const week = ui.period === 'week';
  const monthly = ui.period === 'month';
  const hasBudgets = ui.state.billing?.policies.some((p) => p.terms.budget?.basis === 'tracked');
  const periods = (
    <div className="seg" role="group" aria-label="Report period">
      {(['day', 'week', 'month', 'custom'] as const).map((v) => (
        <button
          key={v}
          ref={v === 'day' ? dayTab : undefined}
          className={ui.period === v ? 'picked' : ''}
          aria-pressed={ui.period === v}
          onClick={() => ui.setPeriod(v)}
        >
          {v[0].toUpperCase() + v.slice(1)}
        </button>
      ))}
    </div>
  );
  const custom = ui.period === 'custom';
  const picker = custom ? (
    <RangePicker ui={ui} />
  ) : monthly ? (
    <MonthPicker ui={ui} />
  ) : (
    <Picker ui={ui} weekly={week} />
  );
  const detailed =
    monthly ||
    custom ||
    !!query.projects ||
    billingEnabled ||
    hasBudgets ||
    calendarFor(state.billing?.zone).zoned;
  return (
    <>
      <div className="report-toolbar">
        <h1 tabIndex={-1}>{pages.reports[0]}</h1>
        {picker}
        {periods}
        <ReportExport ui={ui} notes={notes}>
          <ReportOptions ui={ui} notes={notes} setNotes={setNotes} />
        </ReportExport>
      </div>
      <ReportScopeNote ui={ui} notes={notes} />
      <HistoryStatus ui={ui} />
      {ui.undo && <UndoNotice {...ui.undo} />}
      {detailed ? (
        <BillingReportView key={String(query.projects)} ui={ui} openDay={openDay} charts={charts} />
      ) : (
        ui.historyStatus !== 'loading' &&
        ui.historyStatus !== 'error' && <TimeReport ui={ui} charts={charts} openDay={openDay} />
      )}
    </>
  );
}
export function Setting({ label, sub, children }: { label: ReactNode; sub: string; children: ReactNode }) {
  return (
    <div className="setting">
      <div className="stack">
        <strong>{label}</strong>
        <p>{sub}</p>
      </div>
      {children}
    </div>
  );
}
function Switch({
  ui,
  k,
  label,
  disabled = false,
}: {
  ui: UI;
  k: keyof UI['state']['settings'];
  label: string;
  disabled?: boolean;
}) {
  return (
    <input
      type="checkbox"
      role="switch"
      className="toggle"
      aria-label={label}
      checked={ui.state.settings[k]}
      disabled={disabled}
      onChange={(e) => void ui.act({ kind: 'settings', key: k, value: e.target.checked })}
    />
  );
}
function LongTimerReminders({ ui }: { ui: UI }) {
  const { reminder } = ui.state;
  const save = (minutes: number) => ui.act({ kind: 'reminder', minutes });
  return (
    <>
      <Setting
        label="Long timer reminders"
        sub="Get a notification when a timer passes your limit. The timer keeps running until you stop it."
      >
        <div className="row">
          {reminder && (
            <select
              aria-label="Remind me after"
              value={reminder}
              onChange={(e) => void save(Number(e.target.value))}
            >
              {[...new Set([...reminderLimits, reminder])]
                .sort((a, b) => a - b)
                .map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {limitLabel(minutes)}
                  </option>
                ))}
            </select>
          )}
          <input
            type="checkbox"
            role="switch"
            className="toggle"
            aria-label="Long timer reminders"
            checked={!!reminder}
            onChange={(e) => void save(e.target.checked ? defaultReminder : 0)}
          />
        </div>
      </Setting>
      {reminder && (
        <div className="reminder-help">
          <p>
            Connected assistants also get the reminder with their next reply. Claude Code can wake up for it.{' '}
            <button className="tlink" onClick={() => ui.go('bot')}>
              Set up in Integrations
            </button>
          </p>
          <div className="row">
            <AlertDelivery check />
          </div>
        </div>
      )}
    </>
  );
}
const clocks = [
  ['system', 'System'],
  ['12', '12-hour'],
  ['24', '24-hour'],
] as const;
export function Settings({ ui }: { ui: UI }) {
  const {
    login,
    setLogin,
    csv: { busy, failed, message },
    setCsv,
  } = ui;
  const [loginError, setLoginError] = useState('');
  const [folderError, setFolderError] = useState(false);
  const [diagnostics, setDiagnostics] = useState<'copied' | 'failed'>();
  const [backups, setBackups] = useState(false);
  const manageBackups = useRef<HTMLButtonElement>(null);
  const wasInBackups = useRef(false);
  useLayoutEffect(() => {
    if (backups) {
      document.querySelector('main')?.scrollTo(0, 0);
      document.querySelector<HTMLElement>('main h1')?.focus();
    } else if (wasInBackups.current) {
      manageBackups.current?.focus();
    }
    wasInBackups.current = backups;
  }, [backups]);
  async function transfer(op: 'import' | 'export') {
    setCsv({ busy: true, failed: false, message: '' });
    let result = { busy: false, failed: false, message: '' };
    try {
      const { counts, error } = await api.transfer(op);
      if (error) {
        result = { ...result, failed: true, message: error };
      } else if (counts) {
        const { projects, sessions, skipped } = counts;
        const total =
          projects +
          ' ' +
          (projects === 1 ? 'project' : 'projects') +
          ' and ' +
          sessions +
          ' ' +
          (sessions === 1 ? 'entry' : 'entries');
        const summary =
          op === 'export'
            ? 'Exported ' + total + '.'
            : projects || sessions
              ? 'Imported ' + total + '.'
              : 'No new projects or entries.';
        result.message =
          summary +
          (skipped ? ' ' + skipped + ' ' + (skipped === 1 ? 'duplicate' : 'duplicates') + ' skipped.' : '');
      }
    } catch {
      result = { ...result, failed: true, message: 'Could not complete CSV transfer.' };
    } finally {
      setCsv(result);
    }
  }
  async function moveApp() {
    try {
      if (await api.moveToApplications()) return;
    } catch {
      /* Show manual fallback below. */
    }
    setLoginError('Quit Clockstitch and drag the app to Applications.');
  }
  async function openAtLogin(enabled: boolean) {
    setLoginError('');
    try {
      const saved = await api.setLogin(enabled);
      setLogin(saved);
      if (saved === enabled) return;
    } catch {
      /* Report the OS refusal. */
    }
    setLoginError('Could not change startup. Check your system login settings.');
  }
  if (backups) return <BackupSettings ui={ui} back={() => setBackups(false)} />;
  const billingSection = settingsBilling(ui);
  const weeklyBudgets = ui.state.billing?.policies.some((p) => p.terms.budget?.period === 'week');
  const update = ui.update;
  const downloading = update?.stage === 'downloading';
  return (
    <>
      <Heading title={pages.settings[0]}>
        <button
          className="outline"
          aria-description={ui.highlights.unread ? 'New release highlights' : undefined}
          onClick={() => ui.go('highlights')}
        >
          {icons.highlights}
          What’s new
          {ui.highlights.unread && <i className="news-dot" aria-hidden="true" />}
        </button>
      </Heading>
      <div className="preferences">
        <SettingsNavigation billing={billingSection} />
        <div className="settings-groups">
          <section aria-labelledby="general">
            <h2 tabIndex={-1} id="general">
              General
            </h2>
            {update && (
              <Setting
                label={
                  <>
                    Current version <span className="current-version">{update.current}</span>
                  </>
                }
                sub={
                  ui.updateBannerVisible
                    ? 'Updating keeps your projects, timers and backup settings in place.'
                    : (update.error ??
                      update.notice ??
                      (downloading
                        ? 'Downloading Clockstitch ' + update.latest + ' in the background.'
                        : update.stage === 'current'
                          ? 'You have the latest version.'
                          : 'Clockstitch checks for updates automatically every six hours.'))
                }
              >
                <div className="update-actions">
                  {update.manualDownload && (
                    <button className="outline" onClick={() => void api.updates('releases')}>
                      Open releases
                      <ArrowUpRight />
                    </button>
                  )}
                  {downloading ? (
                    <div className="update-progress">
                      {update.progress === undefined ? 'Downloading…' : update.progress + '%'}
                      <progress aria-label="Download progress" value={update.progress} max={100} />
                    </div>
                  ) : (
                    !ui.updateBannerVisible && (
                      <button
                        className="outline"
                        disabled={update.stage === 'checking'}
                        onClick={() => void api.updates('check')}
                      >
                        {update.stage === 'checking' ? 'Checking…' : 'Check for updates'}
                      </button>
                    )
                  )}
                </div>
              </Setting>
            )}
            {update && (
              <Setting
                label="Download updates automatically"
                sub="Turn this off to choose when each download starts. Clockstitch still checks for new versions."
              >
                <input
                  type="checkbox"
                  role="switch"
                  className="toggle"
                  aria-label="Download updates automatically"
                  checked={ui.device.autoDownload}
                  onChange={(e) => void ui.setDevice({ autoDownload: e.target.checked })}
                />
              </Setting>
            )}
            <Setting label="Appearance" sub="System follows your computer’s light or dark mode.">
              <Appearance ui={ui} />
            </Setting>
            {ui.setup.moveToApplications && (
              <Setting
                label="Install Clockstitch"
                sub="Move the app to Applications before copying your connector settings."
              >
                <button className="outline" onClick={() => void moveApp()}>
                  Move to Applications
                </button>
              </Setting>
            )}
            {ui.setup.installed && (
              <Setting
                label="Open at login"
                sub="Start in the menu bar or system tray with the main window hidden."
              >
                <input
                  className="toggle"
                  role="switch"
                  type="checkbox"
                  aria-label="Open at login"
                  checked={login}
                  onChange={(e) => void openAtLogin(e.target.checked)}
                />
              </Setting>
            )}
            <div role="alert">{loginError}</div>
          </section>
          {ui.billingEnabled && (
            <section aria-labelledby="billing">
              <h2 tabIndex={-1} id="billing">
                Billing
              </h2>
              <BillingSettings ui={ui} />
              <Setting
                label="Project rules"
                sub="Set hourly rates, rounding and hour budgets for each project."
              >
                <button className="outline" onClick={() => ui.go('projects')}>
                  Manage projects {icons.next}
                </button>
              </Setting>
            </section>
          )}
          {!ui.billingEnabled && billingSection && (
            <section aria-labelledby="billing">
              <h2 tabIndex={-1} id="billing">
                {billingSection}
              </h2>
              <ZoneSetting ui={ui} />
            </section>
          )}
          <section aria-labelledby="tracking">
            <h2 tabIndex={-1} id="tracking">
              Time tracking
            </h2>
            <Setting label="Show seconds" sub="Show seconds on timers and time entries.">
              <Switch ui={ui} k="seconds" label="Show seconds" />
            </Setting>
            <Setting
              label="Start weeks on Sunday"
              sub={
                'Reports and the local connector use Monday by default.' +
                (weeklyBudgets
                  ? ' Weekly budgets switch when the next new week starts, so the current one can end early.'
                  : '')
              }
            >
              <Switch ui={ui} k="sundayStart" label="Start weeks on Sunday" />
            </Setting>
            <Setting
              label="Clock"
              sub="For times shown in the app and time fields. System follows your computer’s setting."
            >
              <div role="group" aria-label="Clock" className="appearance">
                {clocks.map(([value, label]) => (
                  <button
                    key={value}
                    aria-pressed={ui.device.clock === value}
                    onClick={() => void ui.setDevice({ clock: value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </Setting>
            <Setting
              label="Number shortcuts"
              sub="Use 1–9 to toggle projects in list order while Timers, Timeline or the mini timer has focus."
            >
              <Switch ui={ui} k="shortcuts" label="Number shortcuts" />
            </Setting>
            <TrackingSettings ui={ui} />
            <LongTimerReminders ui={ui} />
            <Setting label="Keyboard shortcuts" sub="See the keys you can use in Clockstitch.">
              <button className="outline" onClick={() => ui.open({ kind: 'shortcuts' })}>
                View shortcuts
              </button>
            </Setting>
          </section>
          <section aria-labelledby="data">
            <h2 tabIndex={-1} id="data">
              Data &amp; backups
            </h2>
            <Setting
              label="Local backups"
              sub="Save a copy or restore a backup from this computer or a file."
            >
              <button ref={manageBackups} className="outline" onClick={() => setBackups(true)}>
                Manage backups
                {icons.next}
              </button>
            </Setting>
            <BackupDestination />
            <Setting
              label="Projects and time entries"
              sub="Export includes notes and time tracked so far. Import adds stopped entries and skips duplicates."
            >
              <div className="row">
                <button className="outline" disabled={busy} onClick={() => void transfer('import')}>
                  Import CSV
                </button>
                <button className="outline" disabled={busy} onClick={() => void transfer('export')}>
                  Export CSV
                </button>
              </div>
            </Setting>
            <div className="error" role="alert">
              {failed ? message : ''}
            </div>
            <div className="on" role="status">
              {failed ? '' : message}
            </div>
            <details className="csv-help">
              <summary>Which CSV format can I import?</summary>
              <p>
                Use a Project column for a list of names. To include time, add Start and End with a date, time
                and time zone. Note is optional. Export a CSV to get a template.
              </p>
              <code>
                Project,Start,End,Note
                <br />
                Planning,2026-01-08T15:00:00Z,2026-01-08T15:30:00Z,Review
              </code>
            </details>
            <Setting
              label="Local data"
              sub="Your projects and time entries are saved in SQLite on this computer."
            >
              <button
                className="outline"
                onClick={() =>
                  void api.openDataFolder().then(
                    (opened) => setFolderError(!opened),
                    () => setFolderError(true),
                  )
                }
              >
                Open data folder
              </button>
            </Setting>
            {folderError && (
              <div role="alert">Could not open the data folder. Check your folder permissions.</div>
            )}
            <Setting
              label="Diagnostics"
              sub="Copy the app version, system version and recent crash and storage errors for a bug report. The text has no projects, notes or time entries, and nothing is sent."
            >
              <button
                className="outline"
                onClick={() =>
                  void api.copyDiagnostics().then(
                    () => setDiagnostics('copied'),
                    () => setDiagnostics('failed'),
                  )
                }
              >
                Copy diagnostics
              </button>
            </Setting>
            <div className="error" role="alert">
              {diagnostics === 'failed' ? 'Could not copy diagnostics. Try again.' : ''}
            </div>
            <div className="on" role="status">
              {diagnostics === 'copied' ? 'Diagnostics copied. Read the text before you share it.' : ''}
            </div>
          </section>
          <section aria-labelledby="connections">
            <h2 tabIndex={-1} id="connections">
              Connections
            </h2>
            <Setting
              label="Assistants and local apps"
              sub="Connect assistants, manage permissions and review recent changes."
            >
              <button className="outline" onClick={() => ui.go('bot')}>
                Integrations
                {icons.next}
              </button>
            </Setting>
          </section>
          <div className="settings-footer">
            <Setting
              label="Close or quit"
              sub="Closing the window keeps Clockstitch in the tray or menu bar. Timers include sleep and time while the app is closed. Stop them to finish tracking."
            >
              <button onClick={() => api.quit()} className="outline">
                Quit Clockstitch
              </button>
            </Setting>
          </div>
        </div>
      </div>
    </>
  );
}

// Hour budgets use the billing time zone too, even if nothing is billable.
function settingsBilling({ billingEnabled, state, now }: UI) {
  if (billingEnabled) return 'Billing';
  const { zone } = state.billing ?? {};
  if (!zone) return;
  const policies = indexPolicies(state.billing);
  const date = billingDate(state.billing, now);
  const budgets = state.projects.some((p) => !p.archived && policies.at(p.id, date).budget);
  return budgets || calendarFor(zone).zoned ? 'Budgets & reports' : undefined;
}
function SettingsNavigation({ billing }: { billing?: string }) {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState<string>('general');
  useLayoutEffect(() => {
    const root = nav.current!.closest('main')!;
    const sections = [...root.querySelectorAll<HTMLElement>('.settings-groups h2[id]')];
    function markSection() {
      const top = root.getBoundingClientRect().top + parseFloat(getComputedStyle(root).scrollPaddingTop) + 6;
      const current = sections.findLast((s) => s.getBoundingClientRect().top <= top);
      const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 1;
      setActive((previous) => {
        if (atBottom && sections.some((s) => s.id === previous && s.getBoundingClientRect().top >= top - 7))
          return previous;
        return current?.id ?? 'general';
      });
    }
    // A newly mounted Settings view always starts at General. Observe
    // layout changes without forcing a synchronous layout on navigation.
    const observer = new ResizeObserver(markSection);
    observer.observe(root);
    root.addEventListener('scroll', markSection);
    return () => {
      root.removeEventListener('scroll', markSection);
      observer.disconnect();
    };
  }, [billing]);
  return (
    <nav ref={nav} className="settings-navigation" aria-label="Settings sections">
      {icons.settings
        .filter(([id]) => billing || id !== 'billing')
        .map(([id, title, symbol]) => (
          <button
            type="button"
            key={id}
            aria-current={active === id ? 'location' : undefined}
            onClick={() => {
              const target = document.getElementById(id)!;
              target.focus({ preventScroll: true });
              target.scrollIntoView({ block: 'start' });
              setActive(id);
            }}
          >
            {symbol}
            {id === 'billing' ? billing : title}
          </button>
        ))}
    </nav>
  );
}

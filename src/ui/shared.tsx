import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
} from 'react';
import { colors, type symbolNames } from '../project-style';
import { budgetTime, type BudgetUpdate } from '../budget';
import type { ReportPeriod } from '../billing';
import type { ReportScope } from './ReportOptions';
import type { BillingQuery, BillingReport } from '../billing-report';
import {
  type LucideIcon,
  Cog,
  CircuitBoard,
  DraftingCompass,
  GitBranch,
  BrainCircuit,
  Network,
  Database,
  Bot,
  UserSearch,
  Users,
  Microscope,
  HeartPulse,
  Utensils,
  Factory,
  ShoppingBag,
  Truck,
  Layers,
  Trophy,
  Blocks,
  Server,
  Inbox,
  Folder,
  CodeXml,
  BriefcaseBusiness,
  Play,
  Square,
  Plus,
  Pencil,
  SlidersHorizontal,
  Wallet,
  Clock3,
  HardDrive,
  Archive,
  GripVertical,
  ChevronLeft,
  ChevronRight,
  Timer,
  Sparkles,
  ListClock,
  ChartColumn,
  Settings,
  Plug,
  ChartGantt,
  Sun,
  Moon,
  Monitor,
} from 'lucide-react';
import {
  type Entry,
  type Project,
  type Bridge,
  type DeviceSettings,
  type State,
  type UpdateStatus,
  type Action,
  type Setup,
  type Theme,
  dayStart,
  weekStart,
  addDays,
  nextMinuteDelay,
  unpackWeek,
  summary,
} from '../model';
declare global {
  interface Window {
    clockstitch: Bridge;
  }
}
export const api = window.clockstitch;
export async function loadWeek(week: number, revision: number) {
  async function read(revision: number) {
    return { revision, entries: unpackWeek(await api.history(week, revision, 'blocks')) };
  }
  try {
    return await read(revision);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('History changed')) throw error;
    // A concurrent timer change won the race. Tag the retry with its own revision.
    const latest = await api.get();
    return read(latest.revision);
  }
}
export const compact = location.hash === '#tray';
export const pages = {
  timers: ['Timers', Timer],
  projects: ['Projects', Folder],
  history: ['Time entries', ListClock],
  day: ['Timeline', ChartGantt],
  reports: ['Reports', ChartColumn],
  bot: ['Integrations', Plug],
  settings: ['Settings', Settings],
  highlights: ['What’s new', Sparkles],
} as const;
export type Page = keyof typeof pages;
export const destinations = ['history', 'projects', 'reports', 'settings'] as const;
export type ProjectSection = 'details' | 'billing' | 'budget';
export type Editor =
  | { kind: 'project'; project?: Project; section?: ProjectSection }
  | { kind: 'add'; projectId?: number; date: number }
  | {
      kind: 'session';
      entry: Entry;
      externallyStopped?: boolean;
      // The same row after a change made elsewhere, or null after it was deleted.
      latest?: Entry | null;
      // Raised to start over with new values.
      version?: number;
      date: number;
    }
  | { kind: 'stopAll' }
  | { kind: 'delete'; id: number }
  | { kind: 'archive'; project: Project };
export type UI = {
  billingEnabled: boolean;
  loadReport: (query: BillingQuery) => Promise<BillingReport>;
  budgets?: BudgetUpdate;
  update?: UpdateStatus;
  updateBannerVisible: boolean;
  period: ReportPeriod;
  setPeriod: (value: ReportPeriod) => void;
  reportScope: ReportScope;
  highlights: { unread: boolean; since?: string };
  backupConfigured: boolean;
  state: State;
  now: number;
  // Midnight of the current date on this page. Reports use the billing date.
  today: number;
  setup: Setup;
  login: boolean;
  setLogin: (enabled: boolean) => void;
  csv: { busy: boolean; failed: boolean; message: string };
  setCsv: (result: UI['csv']) => void;
  undo?: { count: number; restore: () => void; dismiss: () => void };
  historyStatus?: 'error' | 'loading' | 'refreshing';
  theme: Theme;
  setTheme: (theme: Theme) => void;
  device: DeviceSettings;
  setDevice: (patch: Partial<DeviceSettings>) => Promise<boolean>;
  page: Page;
  date: number;
  setDate: (n: number) => void;
  go: (p: Page) => void;
  open: (m: Editor) => void;
  toggle: (p: Project) => void;
  act: (a: Action) => Promise<boolean>;
};
export const symbols = [
  Layers,
  Trophy,
  Blocks,
  Server,
  Inbox,
  Folder,
  CodeXml,
  BriefcaseBusiness,
  Cog,
  CircuitBoard,
  DraftingCompass,
  GitBranch,
  BrainCircuit,
  Network,
  Database,
  Bot,
  UserSearch,
  Users,
  Microscope,
  HeartPulse,
  Utensils,
  Factory,
  ShoppingBag,
  Truck,
] as const satisfies readonly (typeof Layers)[] & { length: typeof symbolNames.length };
const palette = colors.map(([, light, dark]) => ({ '--light': light, '--dark': dark }) as CSSProperties);
export const style = (color: number) => palette[color];
import { duration, span, local } from '../time-format';
export { duration, span, local } from '../time-format';
const clockOptions = { hour: 'numeric', minute: '2-digit' } as const;
export let clockFormat = new Intl.DateTimeFormat(undefined, clockOptions);
export let preciseClock = new Intl.DateTimeFormat(undefined, { ...clockOptions, second: '2-digit' });
function refreshClockFormats() {
  const next = new Intl.DateTimeFormat(undefined, clockOptions);
  const { timeZone, hourCycle, locale } = next.resolvedOptions();
  const old = clockFormat.resolvedOptions();
  if (timeZone === old.timeZone && hourCycle === old.hourCycle && locale === old.locale) return;
  clockFormat = next;
  preciseClock = new Intl.DateTimeFormat(undefined, { ...clockOptions, second: '2-digit' });
}
export const clock = (ms: number, seconds = false) => (seconds ? preciseClock : clockFormat).format(ms);
// Date formatting is on the live clock path. Reuse each format until focus
// detects a change to the system locale or time zone.
export function dateFormatter(options: Intl.DateTimeFormatOptions) {
  let base: Intl.DateTimeFormat;
  let format: Intl.DateTimeFormat;
  return (time: number) => {
    if (base !== clockFormat) {
      base = clockFormat;
      format = new Intl.DateTimeFormat(undefined, options);
    }
    return format.format(time);
  };
}
export const monthLabel = dateFormatter({ month: 'long', year: 'numeric' });
const label = (length: 'short' | 'long', year?: 'numeric') =>
  dateFormatter({
    weekday: length,
    month: length,
    day: 'numeric',
    year,
  });
const shortLabel = label('short'),
  fullLabel = label('long');
const shortYear = label('short', 'numeric'),
  fullYear = label('long', 'numeric');
export function dateLabel(t: number, short = false) {
  const current = new Date().getFullYear() === new Date(t).getFullYear();
  return (short ? (current ? shortLabel : shortYear) : current ? fullLabel : fullYear)(t);
}

// A memoized row can stay unchanged across commits. Its button must always
// dispatch against the latest committed revision and overlap state.
export function useRowAction<T, R>(action: (value: T) => R) {
  const latest = useRef(action);
  useLayoutEffect(() => {
    latest.current = action;
  });
  return useCallback((value: T) => latest.current(value), []);
}
const indexes = new WeakMap<
  Entry[],
  { running: Entry[]; active: Map<number, Entry>; stopped: Map<number, Entry> }
>();
function index({ entries }: State) {
  let cached = indexes.get(entries);
  if (!cached) {
    const active = new Map<number, Entry>(),
      stopped = new Map<number, Entry>();
    for (const e of entries) {
      if (e.end === null) active.set(e.projectId, e);
      else if (!stopped.has(e.projectId)) stopped.set(e.projectId, e);
    }
    cached = { running: [...active.values()], active, stopped };
    indexes.set(entries, cached);
  }
  return cached;
}
export const live = (state: State, p: Project) => index(state).active.get(p.id);
export const running = (state: State) => index(state).running;
export const lastStop = (state: State, id: number) => index(state).stopped.get(id)?.end;
// Render each Lucide shape once. A long list only repeats the colored
// surface, still sized by the existing SVG rules. Definitions stay inside
// this window and require no additional assets or protocol permissions.
function createIcons() {
  const masks: ReactNode[] = [];
  function icon(Icon: LucideIcon, strokeWidth = 1.85) {
    const id = 'row-icon-' + masks.length;
    masks.push(
      <mask id={id} key={id} maskContentUnits="objectBoundingBox" style={{ maskType: 'alpha' }}>
        <Icon width={1} height={1} strokeWidth={strokeWidth} />
      </mask>,
    );
    return <svg aria-hidden className="row-icon" style={{ maskImage: 'url(#' + id + ')' }} />;
  }
  return {
    tiles: symbols.map((Icon) => {
      const shape = icon(Icon, 2);
      return palette.map((color) => (
        <span className="tile" style={color}>
          {shape}
        </span>
      ));
    }),
    start: <Play />,
    stop: <Square />,
    add: icon(Plus),
    edit: icon(Pencil),
    archive: icon(Archive),
    grip: icon(GripVertical, 2.2),
    next: icon(ChevronRight, 2),
    highlights: icon(Sparkles),
    appearance: [
      ['light', 'Light', icon(Sun)],
      ['dark', 'Dark', icon(Moon)],
      ['system', 'System', icon(Monitor)],
    ] as const,
    settings: [
      ['general', 'General', icon(SlidersHorizontal)],
      ['billing', 'Billing', icon(Wallet)],
      ['tracking', 'Time tracking', icon(Clock3)],
      ['data', 'Data & backups', icon(HardDrive)],
      ['connections', 'Connections', icon(Plug)],
    ] as const,
    definitions: (
      <svg aria-hidden width="0" height="0" style={{ position: 'absolute' }}>
        <defs>{masks}</defs>
      </svg>
    ),
  };
}
export const icons = createIcons();
export function Appearance({ ui }: { ui: UI }) {
  return (
    <div role="group" aria-label="Appearance" className="appearance">
      {icons.appearance.map(([mode, label, symbol]) => (
        <button
          key={mode}
          aria-pressed={ui.theme === mode}
          title={mode === 'system' ? 'Follow system appearance' : label + ' mode'}
          onClick={() => ui.setTheme(mode)}
        >
          {symbol}
          {label}
        </button>
      ))}
    </div>
  );
}
export function Brand() {
  return (
    <div className="brand">
      <img className="mark" src="./mark.svg" alt="" draggable={false} />
      <b>Clockstitch</b>
    </div>
  );
}
export function Tile({ p }: { p: Project }) {
  return icons.tiles[p.icon][p.color];
}
export function Name({
  p,
  sub,
  active,
  onClick,
  simple = false,
}: {
  p: Project;
  sub?: string;
  active?: boolean;
  onClick: () => void;
  simple?: boolean;
}) {
  const label = <span className="cut">{p.name}</span>;
  return (
    <button
      title={'Edit ' + p.name}
      aria-label={sub ? p.name + ' ' + sub : p.name}
      className="name"
      onClick={onClick}
    >
      {simple ? <span className="dot" /> : <Tile p={p} />}
      {sub ? (
        <span className="stack">
          {label} <small className={active ? 'cut on' : 'cut'}>{sub}</small>
        </span>
      ) : (
        label
      )}
    </button>
  );
}
export function Heading({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <div className="heading">
      <div className="stack">
        <h1 tabIndex={-1}>{title}</h1>
        {sub && <span className="sub">{sub}</span>}
      </div>
      <div className="right">{children}</div>
    </div>
  );
}
const plus = <Plus />;
export function NewProject({ ui }: { ui: UI }) {
  return (
    <button className="outline" onClick={() => ui.open({ kind: 'project' })}>
      {plus}
      New project
    </button>
  );
}
export function AddTime({ ui }: { ui: UI }) {
  if (!ui.state.projects.some((p) => !p.archived)) return null;
  return (
    <button className="primary" onClick={() => ui.open({ kind: 'add', date: ui.date })}>
      {plus}
      Add time
    </button>
  );
}

const rangeTitle = (start: number) => dateLabel(start, true) + ' – ' + dateLabel(addDays(start, 6), true);
// Keep the contents until a popover has closed. The browser returns focus to its
// button only while the focused control inside still exists.
export function usePopover() {
  const [open, setOpen] = useState(false);
  const popover: HTMLAttributes<HTMLElement> = {
    onBeforeToggle: (event) => event.newState === 'open' && setOpen(true),
    onToggle: (event) => event.newState === 'closed' && setOpen(false),
  };
  return { open, popover };
}
function WeekRange({ ui, first, today }: { ui: UI; first: number; today: number }) {
  const { open, popover } = usePopover();
  const last = addDays(first, 6);
  const year = new Date(today).getFullYear();
  const showYear = new Date(first).getFullYear() !== year || new Date(last).getFullYear() !== year;
  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: showYear ? 'numeric' : undefined,
      }),
    [showYear, clockFormat],
  );
  const range = useMemo(() => formatter.formatRange(first, last), [formatter, first, last]);
  return (
    <>
      <button
        className="weekrange"
        popoverTarget="report-weeks"
        title="Choose week"
        aria-description={rangeTitle(first)}
      >
        <span aria-live="polite">{range}</span>
      </button>
      <div
        popover="auto"
        {...popover}
        id="report-weeks"
        className="weekmenu"
        role="group"
        aria-label="Choose week"
      >
        {open && <WeekCalendar ui={ui} first={first} today={today} />}
      </div>
    </>
  );
}
function WeekCalendar({ ui, first, today }: { ui: UI; first: number; today: number }) {
  const { sundayStart } = ui.state.settings;
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  if (sundayStart) weekdays.unshift(weekdays.pop()!);
  // Open on the month containing the middle of the selected week.
  const [month, setMonth] = useState(() => addDays(first, 3));
  const anchor = new Date(month);
  const at = (offset: number) => new Date(anchor.getFullYear(), anchor.getMonth() + offset, 1).getTime();
  const rows = [];
  for (let start = weekStart(at(0), sundayStart); start < at(1); start = addDays(start, 7)) {
    rows.push(
      <button
        key={start}
        aria-description={
          rangeTitle(start) +
          (start === weekStart(today, sundayStart) ? ', today is ' + dateLabel(today, true) : '')
        }
        aria-pressed={start === first}
        disabled={start > today}
        className="weekrow"
        onClick={(event) => {
          event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover();
          ui.setDate(start === weekStart(today, sundayStart) ? today : start);
        }}
      >
        {Array.from({ length: 7 }, (_, offset) => {
          const date = new Date(addDays(start, offset));
          return (
            <span
              key={offset}
              className={date.getMonth() !== anchor.getMonth() ? 'outside' : ''}
              aria-current={date.getTime() === today ? 'date' : undefined}
            >
              {date.getDate()}
            </span>
          );
        })}
      </button>,
    );
  }
  return (
    <>
      <div className="spread">
        <button className="iconbutton" title="Previous month" onClick={() => setMonth(at(-1))}>
          <ChevronLeft />
        </button>
        <label className="datelabel">
          <span>{monthLabel(month)}</span>
          <input
            type="month"
            aria-label="Jump to month"
            value={local(month).slice(0, 7)}
            max={local(Math.max(today, addDays(weekStart(today, sundayStart), 3))).slice(0, 7)}
            onChange={(e) => {
              const t = Date.parse(e.target.value + '-01T00:00');
              if (Number.isFinite(t) && weekStart(t, sundayStart) <= today) setMonth(t);
            }}
          />
        </label>
        <button
          className="iconbutton"
          title="Next month"
          disabled={weekStart(at(1), sundayStart) > today}
          onClick={() => setMonth(at(1))}
        >
          <ChevronRight />
        </button>
      </div>
      <div className="weekdays" aria-hidden="true">
        {weekdays.map((day) => (
          <span key={day}>{day}</span>
        ))}
      </div>
      {rows}
    </>
  );
}
export function Picker({ ui, weekly = false }: { ui: UI; weekly?: boolean }) {
  const { today } = ui;
  const { sundayStart } = ui.state.settings;
  const first = weekly ? weekStart(ui.date, sundayStart) : ui.date;
  const current = first === (weekly ? weekStart(today, sundayStart) : today);
  const days = weekly ? 7 : 1;
  const period = weekly ? 'week' : 'day';
  return (
    <div className="row picker">
      <button
        className="iconbutton"
        title={'Previous ' + period}
        onClick={() => ui.setDate(addDays(ui.date, -days))}
      >
        <ChevronLeft />
      </button>
      {weekly ? (
        <WeekRange ui={ui} first={first} today={today} />
      ) : (
        <label className="datelabel">
          <span aria-live="polite">{dateLabel(ui.date, true)}</span>
          <input
            aria-label="Choose day"
            type="date"
            value={local(ui.date).slice(0, 10)}
            max={local(today).slice(0, 10)}
            onChange={(e) => {
              const t = Date.parse(e.target.value + 'T00:00');
              if (Number.isFinite(t) && t <= today) ui.setDate(dayStart(t));
            }}
          />
        </label>
      )}
      <button
        className="iconbutton"
        disabled={current}
        title={'Next ' + period}
        onClick={() => ui.setDate(Math.min(today, addDays(ui.date, days)))}
      >
        <ChevronRight />
      </button>
      {!current && (
        <button className="ghost" onClick={() => ui.setDate(today)}>
          {weekly ? 'This week' : 'Today'}
        </button>
      )}
    </div>
  );
}
export function TimerButton({ active, toggle, p }: { active: boolean; toggle: UI['toggle']; p: Project }) {
  return (
    <button
      aria-label={(active ? 'Stop ' : 'Start ') + p.name}
      className={'action ' + (active ? 'stop' : 'start')}
      onClick={() => toggle(p)}
    >
      {active ? (
        <>
          {icons.stop}
          Stop
        </>
      ) : (
        <>
          {icons.start}
          Start
        </>
      )}
    </button>
  );
}
export function Running({ ui }: { ui: UI }) {
  const n = running(ui.state).length;
  return (
    <div className="row">
      <span className={'runinfo ' + (!n ? 'idle' : '')} tabIndex={compact ? -1 : undefined}>
        {n ? (
          <>
            <span className="dot" />
            {n} running
          </>
        ) : (
          'No timers running'
        )}
      </span>
      {n > 0 && (
        <>
          <span className="tinyline" />
          <button className="allstop" onClick={() => ui.open({ kind: 'stopAll' })}>
            {icons.stop}
            Stop all
          </button>
        </>
      )}
    </div>
  );
}
// Short completed entries must stay distinguishable from zero. Timers and
// editable timestamps still use the precise clock format.
export function entryTime(ms: number, seconds: boolean) {
  if (ms < 60_000) return budgetTime(ms);
  const remainder = Math.floor(ms / 1000) % 60;
  return span(ms) + (seconds && remainder ? ' ' + remainder + 's' : '');
}

export function Stats({
  data: { total, elapsed },
  billable,
  report = false,
  children,
}: {
  data: Pick<ReturnType<typeof summary>, 'total' | 'elapsed'>;
  billable?: number;
  report?: boolean;
  children?: ReactNode;
}) {
  const extra = total - elapsed;
  return (
    <div className={report ? 'report-summary' : 'time-totals'}>
      <div className={report ? 'reporthead billing-totals' : 'row'}>
        <div className="stat">
          <strong title={duration(total)}>{span(total)}</strong>
          <small>Tracked hours</small>
        </div>
        {billable !== undefined && (
          <div className="stat timeline-billing">
            <strong>{span(billable)}</strong>
            <small>Billable hours</small>
          </div>
        )}
        {children}
      </div>
      {extra > 0 && (
        <small className="overlap-note" title={duration(elapsed) + ' elapsed'}>
          {span(total) !== span(elapsed) && <>{span(elapsed)} elapsed · </>}
          {budgetTime(extra)} added by overlapping timers
        </small>
      )}
    </div>
  );
}
const Slice = memo(function Slice({ p, amount, seconds }: { p: Project; amount: number; seconds: boolean }) {
  return (
    <div
      title={p.name + ' · ' + duration(amount, seconds)}
      className="project slice"
      style={{ ...style(p.color), flex: amount }}
    />
  );
});
export function Strip({ ui, data }: { ui: UI; data: ReturnType<typeof summary> }) {
  const slices = [];
  for (const p of ui.state.projects) {
    const amount = data.totals.get(p.id);
    if (amount) slices.push(<Slice key={p.id} p={p} amount={amount} seconds={ui.state.settings.seconds} />);
  }
  return <div className="strip split">{slices}</div>;
}
export function useClock(state: State, visible: boolean, weekly: boolean) {
  const [, redraw] = useState(0);
  const active = visible && running(state).length > 0;
  const seconds = !!state.pending || (active && state.settings.seconds);
  const entries = active && !seconds ? state.entries : null;
  const { sundayStart } = state.settings;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      clearTimeout(timer);
      if (document.hidden) return;
      const now = Date.now();
      const period = seconds ? 1000 : 60000;
      const delay = entries
        ? nextMinuteDelay(entries, weekly ? weekStart(now, sundayStart) : dayStart(now), now)
        : period - (now % period);
      timer = setTimeout(tick, delay);
    }
    function tick() {
      // The local zone can change while the wall clock stays at the same instant.
      if (!document.hidden) redraw((version) => version + 1);
      schedule();
    }
    function focus() {
      refreshClockFormats();
      tick();
    }
    schedule();
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', focus);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', focus);
    };
  }, [entries, seconds, weekly, sundayStart]);
  return Date.now();
}

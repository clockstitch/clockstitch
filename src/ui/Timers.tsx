import { memo, useMemo } from 'react';
import { ArrowUpRight, Maximize2, ChevronDown, Plus, Timer, PictureInPicture2 } from 'lucide-react';
import { dayStart, ordered, summary, type Entry, type Project } from '../model';
import { BudgetWarning, MiniWarning, ProjectBudget, useProjectMeters } from './Billing';
import type { LiveMeter } from '../budget';
import { TimerNote, useNoteDraft } from './TimerNote';
import {
  type UI,
  api,
  compact,
  Running,
  NewProject,
  Heading,
  AddTime,
  Stats,
  Strip,
  Name,
  icons,
  TimerButton,
  Brand,
  live,
  lastEntry,
  style,
  span,
  clockFormat,
  dateLabel,
  useRowAction,
  duration,
  pages,
  destinations,
} from './shared';
type TimerOptions = Pick<UI, 'open' | 'toggle' | 'act' | 'billingEnabled'> & {
  shortcuts: boolean;
  withBudgets: boolean;
  format: (t: number) => string;
  start: number;
  seconds: boolean;
};
const TimerRow = memo(function TimerRow({
  p,
  meters,
  now,
  current,
  last,
  total,
  position,
  options,
}: {
  p: Project;
  position: number;
  meters?: LiveMeter[];
  now: number;
  current?: Entry;
  last?: Entry;
  total: number;
  options: TimerOptions;
}) {
  const { withBudgets, billingEnabled, format, start, seconds, open, toggle, act, shortcuts } = options;
  const draft = useNoteDraft(current, last, act);
  const shortcut = shortcuts && position < 9 ? position + 1 : undefined;
  const sub = compact
    ? undefined
    : current
      ? 'Running since ' +
        (current.start < start ? dateLabel(current.start, true) + ' · ' : '') +
        format(current.start)
      : last?.end && last.end > start
        ? 'Stopped at ' + format(last.end)
        : undefined;
  return (
    <>
      <div
        className={
          'project ' +
          (compact ? 'fastrow' : withBudgets ? 'timerow timed' : 'timerow') +
          (draft.target ? ' noting' : '')
        }
        style={withBudgets ? style(p.color) : undefined}
      >
        <div className={'timer-identity' + (current || draft.target ? ' noted' : '')}>
          <Name
            p={p}
            sub={sub}
            active={!!current}
            onClick={() => (compact ? api.show('edit:' + p.id) : open({ kind: 'project', project: p }))}
          />
          {!compact && shortcut && (
            <kbd className="shortcut-hint" aria-hidden="true">
              {shortcut}
            </kbd>
          )}
          <TimerNote p={p} current={current} draft={draft} />
        </div>
        {withBudgets && (
          <ProjectBudget p={p} meters={meters} now={now} open={open} billingEnabled={billingEnabled} />
        )}
        <div className="row">
          {compact && <MiniWarning p={p} meters={meters} now={now} />}
          {current && !compact && (
            <button
              className="iconbutton edit-live"
              title={'Edit ' + p.name + ' time entry'}
              onClick={() => open({ kind: 'session', entry: current, date: start })}
            >
              {icons.edit}
            </button>
          )}
          {current && (
            <span className="wave" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </span>
          )}
          <span
            className={
              (compact ? 'mono' : 'clock') + (!current ? ' off muted' : '') + (!total ? ' empty' : '')
            }
          >
            {duration(total, seconds)}
          </span>
        </div>
        <TimerButton
          p={p}
          active={!!current}
          // Stop keeps a note that is still being typed.
          toggle={current && draft.changed && !draft.finished ? () => void draft.save(true) : toggle}
          shortcut={shortcut}
        />
      </div>
      {!compact && current && <BudgetWarning current={current} meters={meters} now={now} />}
    </>
  );
});
// Keep fixed controls out of the per-second timer updates in both windows.
const miniHeader = compact && (
  <header className="pophead">
    <Brand />
    <div className="right">
      <button className="iconbutton" title="Open Clockstitch" onClick={() => api.show('timers')}>
        <Maximize2 />
      </button>
      <button className="iconbutton" title="Hide mini timer" onClick={() => api.hide()}>
        <ChevronDown />
      </button>
    </div>
  </header>
);
const miniLinks = compact && (
  <nav className="appnav" aria-label="Open in Clockstitch">
    {destinations.map((k) => {
      const [label, I] = pages[k];
      return (
        <button className="navitem" key={k} onClick={() => api.show(k)}>
          <I />
          {label}
        </button>
      );
    })}
  </nav>
);
const miniAdd = compact && (
  <button className="tlink" onClick={() => api.show('new')}>
    <Plus />
    New project
  </button>
);
const reportArrow = <ArrowUpRight />;
export function Timers({ ui }: { ui: UI }) {
  const { state, now, open } = ui;
  const start = dayStart(now),
    data = summary(state.entries, start, now, now),
    projects = useMemo(() => ordered(state.projects), [state.projects]);
  const meters = useProjectMeters(ui.budgets);
  // Keep columns stable between a timer action and the worker's next usage update.
  const withBudgets =
    !compact &&
    (ui.budgets ? !!ui.budgets.meters.length : !!state.billing?.policies.some((row) => row.terms.budget));
  const { billingEnabled, toggle } = ui;
  const { seconds, shortcuts } = state.settings;
  const act = useRowAction(ui.act);
  // Rebuilt after a change to the clock setting, locale or time zone.
  const { format } = clockFormat;
  const options = useMemo(
    () => ({
      withBudgets,
      billingEnabled,
      format,
      start,
      seconds,
      shortcuts,
      open,
      toggle,
      act,
    }),
    [withBudgets, billingEnabled, format, start, seconds, shortcuts, open, toggle, act],
  );
  // Yesterday's stops aren't shown on a timer row. Reuse the idle rows
  // while other projects tick or a new session arrives in either window.
  const idle = useMemo(
    () =>
      projects.map((p, i) => (
        <TimerRow key={p.id} p={p} position={i} options={options} now={options.start} total={0} />
      )),
    [projects, options],
  );
  const rows = projects.map((p, i) => {
    const current = live(state, p),
      last = lastEntry(state, p.id),
      usage = meters.get(p.id),
      total = data.totals.get(p.id) ?? 0;
    if (!current && !total && !usage && !(last?.end && last.end > start)) return idle[i];
    return (
      <TimerRow
        key={p.id}
        p={p}
        position={i}
        meters={usage}
        options={options}
        now={current ? now : start}
        current={current}
        last={last}
        total={total}
      />
    );
  });
  if (compact)
    return (
      <div className="popup">
        {miniHeader}
        <main className="quick">
          <h1 className="sr-only">Mini timer</h1>
          <div className="spread">
            <Running ui={ui} />
            <small>Today</small>
          </div>
          <div className="quickrows">
            {rows.length ? rows : <p>Add your first project to start tracking.</p>}
          </div>
          <div className="quickbottom">
            {miniAdd}
            <div className="loc">
              Tracked today <b>{span(data.total)}</b>
            </div>
          </div>
        </main>
        {miniLinks}
      </div>
    );
  if (!rows.length)
    return (
      <>
        <Heading title={pages.timers[0]} sub={dateLabel(start)} />
        <div className="welcome">
          <div className="illustration" aria-hidden>
            <div />
            <div />
            <div />
            <span>
              <Timer />
            </span>
          </div>
          <h2>{state.projects.length ? 'All projects archived' : 'What are you working on?'}</h2>
          <p>
            {state.projects.length
              ? 'Restore a project or create a new one to track time.'
              : 'Name a project and its timer starts right away. You can run several at once.'}
          </p>
          <button className="primary" onClick={() => open({ kind: 'project' })}>
            <Plus />
            {state.projects.length ? 'New project' : 'Create your first project'}
          </button>
          {state.projects.length > 0 ? (
            <button className="tlink" onClick={() => ui.go('projects')}>
              Manage projects
            </button>
          ) : (
            <button className="tlink" onClick={() => ui.go('settings')}>
              Import CSV or restore a backup
            </button>
          )}
        </div>
        <div className="welcomefoot">
          <PictureInPicture2 />
          Clockstitch stays in your {navigator.platform.startsWith('Mac') ? 'menu bar' : 'system tray'} when
          you close this window.
        </div>
      </>
    );
  return (
    <>
      <Heading title={pages.timers[0]} sub={dateLabel(start)}>
        <NewProject ui={ui} />
        <AddTime ui={ui} />
      </Heading>
      {ui.budgets?.failed && (
        <p role="alert">Budget usage is temporarily unavailable. Timers are still tracking.</p>
      )}
      {ui.budgets?.desktopUnavailable && ui.budgets.meters.some((m) => m.budget.desktop) && (
        <p role="status" className="delivery-warning">
          Desktop alerts couldn’t be delivered. Check system notification settings, then use Test alert in the
          project’s Budget settings. In-app alerts still work.
        </p>
      )}
      <div className={withBudgets ? 'toc timed' : 'toc'}>
        <Running ui={ui} />
        {withBudgets && <small className="budget-heading">Hour budget</small>}
        <small className="total-label">Time today</small>
      </div>
      <div>{rows}</div>
      <div className="daily">
        <div className="sumbar">
          <Stats data={data} />
          <button
            className="tlink"
            onClick={() => {
              ui.setPeriod('day');
              ui.go('reports');
            }}
          >
            View today’s report
            {reportArrow}
          </button>
        </div>
        <Strip data={data} ui={ui} />
      </div>
    </>
  );
}

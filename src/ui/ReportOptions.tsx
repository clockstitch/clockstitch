import { useMemo, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react';
import { dateKey, monthStart } from '../billing';
import { rangeProblem, type BillingQuery } from '../billing-model';
import { addDays, type Project } from '../model';
import { useReport } from './Billing';
import { clockFormat, style, Tile, usePopover, type UI } from './shared';

type Dates = { from: string; to: string };
export type ReportScope = {
  // Billing dates for the custom period, both included.
  custom: Dates;
  setCustom: (dates: Dates) => void;
  // Leaving out the projects means all of them.
  projects?: number[];
  setProjects: (ids: number[]) => void;
};

const midnight = (date: string) => Date.parse(date + 'T00:00');
const dates = (from: number, until: number) => ({ from: dateKey(from), to: dateKey(addDays(until, -1)) });
const months = (first: number, count: number) => dates(first, monthStart(first, count));

// Keep the dates and projects while other pages are open.
export function useReportScope(all: Project[], today: number): ReportScope {
  const [custom, setCustom] = useState<Dates>();
  const [chosen, setProjects] = useState<number[]>([]);
  const projects = useMemo(() => {
    const ids = all.filter((p) => chosen.includes(p.id)).map((p) => p.id);
    return ids.length ? ids : undefined;
  }, [all, chosen]);
  return { custom: custom ?? months(monthStart(today, -1), 1), setCustom, projects, setProjects };
}

export function reportQuery({ period, date: day, reportScope: { custom, projects } }: UI): BillingQuery {
  const filter = projects && { projects };
  return period === 'custom' ? { period, ...custom, ...filter } : { period, day, ...filter };
}

function presets(today: number) {
  const month = monthStart(today);
  const quarter = monthStart(month, -(new Date(month).getMonth() % 3));
  const year = monthStart(month, -new Date(month).getMonth());
  return [
    ['Last 14 days', dates(addDays(today, -13), addDays(today, 1))],
    ['Last month', months(monthStart(month, -1), 1)],
    ['This quarter', months(quarter, 3)],
    ['Last quarter', months(monthStart(quarter, -3), 3)],
    ['This year', months(year, 12)],
    ['Last year', months(monthStart(year, -12), 12)],
  ] as const;
}
// Whole months move by months, so the month after February is all of March.
export function shiftDates({ from, to }: Dates, direction: 1 | -1): Dates {
  const first = midnight(from),
    until = addDays(midnight(to), 1);
  if (monthStart(first) === first && monthStart(until) === until) {
    const [a, b] = [new Date(first), new Date(until)];
    const count = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth();
    return months(monthStart(first, direction * count), count);
  }
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  return dates(addDays(first, direction * days), addDays(until, direction * days));
}

export function RangePicker({ ui }: { ui: UI }) {
  const { custom, setCustom } = ui.reportScope;
  const { open, popover } = usePopover();
  const from = midnight(custom.from),
    to = midnight(custom.to);
  const year = new Date(ui.today).getFullYear();
  const showYear = new Date(from).getFullYear() !== year || new Date(to).getFullYear() !== year;
  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: showYear ? 'numeric' : undefined,
      }),
    [showYear, clockFormat],
  );
  const step = (direction: 1 | -1) => {
    const next = shiftDates(custom, direction);
    return {
      disabled: next.from < '1970-01-01' || next.from > dateKey(ui.today),
      onClick: () => setCustom(next),
    };
  };
  return (
    <div className="row picker">
      <button className="iconbutton" title="Previous dates" {...step(-1)}>
        <ChevronLeft />
      </button>
      <button className="weekrange" popoverTarget="report-dates" title="Choose dates">
        <span aria-live="polite">{formatter.formatRange(from, to)}</span>
      </button>
      <div
        popover="auto"
        {...popover}
        id="report-dates"
        className="weekmenu report-dates"
        role="group"
        aria-label="Choose dates"
      >
        {open && <DateRange ui={ui} />}
      </div>
      <button className="iconbutton" title="Next dates" {...step(1)}>
        <ChevronRight />
      </button>
    </div>
  );
}
function DateRange({ ui }: { ui: UI }) {
  const { custom, setCustom } = ui.reportScope;
  const [draft, setDraft] = useState(custom);
  const [problem, setProblem] = useState('');
  const form = useRef<HTMLFormElement>(null);
  function show(next: Dates) {
    // Return focus to the button before the dates change.
    form.current!.closest<HTMLElement>('[popover]')!.hidePopover();
    setCustom(next);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const found = rangeProblem(draft.from, draft.to, dateKey(ui.today));
    if (found) {
      setProblem(found);
      form.current!.querySelector('input')!.focus();
    } else show(draft);
  }
  const field = (name: keyof Dates, label: string) => (
    <label>
      {label}
      <input
        type="date"
        min="1970-01-01"
        max="9999-12-31"
        value={draft[name]}
        aria-invalid={!!problem}
        aria-describedby={problem ? 'report-dates-problem' : undefined}
        onChange={(e) => {
          setDraft({ ...draft, [name]: e.target.value });
          setProblem('');
        }}
      />
    </label>
  );
  return (
    <form ref={form} onSubmit={submit} noValidate>
      <div className="date-presets">
        {presets(ui.today).map(([label, preset]) => (
          <button
            key={label}
            type="button"
            className="outline"
            aria-pressed={preset.from === custom.from && preset.to === custom.to}
            onClick={() => show(preset)}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="error" role="alert" id="report-dates-problem">
        {problem}
      </p>
      <div className="date-pair">
        {field('from', 'From')}
        {field('to', 'To')}
      </div>
      <button className="primary">Show dates</button>
    </form>
  );
}

type Notes = { notes: boolean; setNotes: (value: boolean) => void };
export function ReportOptions({ ui, notes, setNotes }: { ui: UI } & Notes) {
  const { open, popover } = usePopover();
  const { projects } = ui.reportScope;
  const active = [projects && 'Projects filtered', notes && 'Notes included in the CSV'].filter(Boolean);
  return (
    <>
      <button
        className="iconbutton report-options-button"
        popoverTarget="report-options"
        title="Report options"
        aria-label="Report options"
        aria-description={active.join('. ') || undefined}
      >
        <SlidersHorizontal />
        {active.length > 0 && <i className="news-dot" aria-hidden="true" />}
      </button>
      <div
        popover="auto"
        {...popover}
        id="report-options"
        className="weekmenu report-options"
        role="group"
        aria-label="Report options"
      >
        {open && (
          <>
            <label className="option-line">
              <input
                type="checkbox"
                checked={notes}
                aria-describedby="report-notes-help"
                onChange={(e) => setNotes(e.target.checked)}
              />
              Include notes in the CSV
            </label>
            <small id="report-notes-help">
              {notes
                ? 'Notes will be in the file. Check them before you share it.'
                : 'Notes are left out of the file.'}
            </small>
            <ProjectFilter ui={ui} />
          </>
        )}
      </div>
    </>
  );
}
function ProjectFilter({ ui }: { ui: UI }) {
  const { projects: chosen = [], setProjects } = ui.reportScope;
  // List archived projects only when they have work in these dates.
  const { report } = useReport(ui, { ...reportQuery(ui), projects: undefined });
  const worked = new Set(report?.projects.map((p) => p.projectId));
  const listed = ui.state.projects.filter((p) => !p.archived || worked.has(p.id) || chosen.includes(p.id));
  return (
    <fieldset aria-describedby="report-projects-help">
      <legend className="groupname">Projects</legend>
      <small id="report-projects-help">
        {chosen.length ? chosen.length + ' selected' : 'All projects are included until you select some.'}
      </small>
      <div>
        {listed.map((p) => (
          <label key={p.id} className="option-line project" style={style(p.color)}>
            <input
              type="checkbox"
              checked={chosen.includes(p.id)}
              onChange={(e) =>
                setProjects(e.target.checked ? [...chosen, p.id] : chosen.filter((id) => id !== p.id))
              }
            />
            <Tile p={p} />
            <span className="cut">{p.name}</span>
            {p.archived && <small>Archived</small>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// Say what the report and its file leave out or add while the options are closed.
export function ReportScopeNote({ ui, notes }: { ui: UI; notes: boolean }) {
  const { projects, setProjects } = ui.reportScope;
  if (!projects && !notes) return null;
  const names = ui.state.projects.filter((p) => projects?.includes(p.id)).map((p) => p.name);
  const more = names.length - 3;
  return (
    <div className="report-scope">
      {projects && (
        <p>
          Showing only <strong>{names.slice(0, 3).join(', ')}</strong>
          {more > 0 && ' and ' + more + ' more'}.{' '}
          <button
            className="tlink"
            onClick={() => {
              document.querySelector<HTMLElement>('.report-options-button')?.focus();
              setProjects([]);
            }}
          >
            Show all projects
          </button>
        </p>
      )}
      {notes && <p>Notes will be in the CSV file.</p>}
    </div>
  );
}

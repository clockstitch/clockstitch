import { colors, symbolNames, projectDefaults } from '../project-style';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Clock3,
  ClockCheck,
  CalendarDays,
  NotebookPen,
  TriangleAlert,
  ArrowRightLeft,
  Play,
} from 'lucide-react';
import { type Choice, type Entry, type Project, dayStart, weekStart, ordered, routineLimits } from '../model';
import {
  minute,
  splitDuration,
  durationMs,
  endAfter,
  suggestRange,
  editBounds,
  planDurationEdit,
  type EditBounds,
  type TimeRange,
} from '../duration';
import { readLocal } from '../time-format';
import { BillingFields } from './BillingSettings';
import { Dialog, ErrorLine, useUnsaved } from './Dialog';
import { EntryChanged, type EntryPart } from './EntryChanged';
import { LiveEditor } from './LiveEditor';
import { BillableField, invalidMinutes } from './Billing';
import { billedDuring } from '../billing';
import type { BillingChange } from '../billing-model';
import {
  type UI,
  type Editor,
  api,
  style,
  symbols,
  local,
  loadWeek,
  running,
  clock,
  dateLabel,
  dateTime,
  span,
} from './shared';
import { DeleteProject } from './DeleteProject';
import { ProjectFilter, useProjectFilter } from './ProjectFilter';
import { ShortcutsDialog } from './Shortcuts';
import { DateTimeInput, TimeInput } from './TimeInput';
export { Dialog } from './Dialog';

// One request can replace another at any moment. Ignore a click that was meant for
// whatever was here before. Denying always works at once.
function useSettled() {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), 800);
    return () => clearTimeout(timer);
  }, []);
  return settled;
}
export function ConfirmStart({
  ui,
  name,
  source,
  note,
  choose,
  cancel,
  disconnect,
}: {
  ui: UI;
  name: string;
  source?: string;
  note?: string;
  choose: (choice: Choice, remember: boolean) => void;
  cancel: () => void;
  disconnect?: () => void;
}) {
  const [remember, setRemember] = useState(false);
  const settled = useSettled();
  const waiting = !!source && !settled;
  const active = running(ui.state);
  const names = useMemo(() => new Map(ui.state.projects.map((p) => [p.id, p.name])), [ui.state.projects]);
  return (
    <Dialog title="Time is still running" close={cancel} warning>
      <div className="warninglist">
        <TriangleAlert />
        <div className="stack">
          {active.map((e) => (
            <div key={e.id} className="spread">
              <b className="cut" title={names.get(e.projectId)}>
                <bdi>{names.get(e.projectId)}</bdi>
              </b>
              <small>
                Since {e.start < dayStart(ui.now) ? dateLabel(e.start, true) + ' · ' : ''}
                {clock(e.start)}
              </small>
            </div>
          ))}
        </div>
      </div>
      <p className="dialogcopy">
        {source ? source + ' wants to start ' : 'Start '}
        <b>
          <bdi>{name}</bdi>
        </b>
        {source ? '.' : '?'}{' '}
        {active.length > 1 ? 'Switching stops all running timers.' : 'Switching stops the current timer.'}
      </p>
      {note && <ProposedNote text={note} />}
      {!source && (
        <label className="check remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>
            Remember my choice
            <small>Change it anytime in Settings → Time tracking.</small>
          </span>
        </label>
      )}
      <div className="choices">
        <button className="primary" disabled={waiting} onClick={() => choose('parallel', remember)}>
          <Play />
          {active.length > 1 ? 'Run all together' : 'Run both'}
        </button>
        <button className="outline" disabled={waiting} onClick={() => choose('switch', remember)}>
          <ArrowRightLeft />
          {active.length > 1 ? 'Stop all & switch' : 'Switch projects'}
        </button>
        <button className="ghost" data-initial onClick={cancel}>
          {source ? 'Deny' : 'Cancel'}
        </button>
        {source && disconnect && (
          <button className="ghost danger" onClick={disconnect}>
            Deny &amp; disconnect
          </button>
        )}
      </div>
    </Dialog>
  );
}
function ProposedNote({ text }: { text: string }) {
  return (
    <div className="request-note">
      <small>Note</small>
      <p>
        <bdi>{text}</bdi>
      </p>
    </div>
  );
}
function remaining(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
}
export function RequestDialog({ ui }: { ui: UI }) {
  const r = ui.state.pending!;
  const settled = useSettled();
  const name = 'projectId' in r ? ui.state.projects.find((x) => x.id === r.projectId)!.name : '';
  const time = dateTime;
  const answer = (decision: Choice | 'allow' | 'deny' | 'disconnect') =>
    void ui.act({ kind: 'answer', request: r.id, decision });
  if (r.op === 'start' && running(ui.state).length)
    return (
      <ConfirmStart
        ui={ui}
        name={name}
        source={r.source}
        note={r.note}
        choose={answer}
        cancel={() => answer('deny')}
        disconnect={() => answer('disconnect')}
      />
    );
  const note = 'note' in r ? r.note : undefined;
  const addsNote =
    r.op === 'stop' &&
    !!note &&
    !!ui.state.entries.find((e) => e.end === null && e.projectId === r.projectId)?.note;
  const billed =
    r.op === 'add' || r.op === 'delete' || (r.op === 'edit' && r.end !== r.previousEnd)
      ? billedDuring(
          ui.state.billing,
          r.projectId,
          r.start,
          r.op === 'add' ? r.end : Math.max(r.end, r.previousEnd),
        )
      : undefined;
  return (
    <Dialog
      title={
        r.op === 'add'
          ? 'Add time?'
          : r.op === 'edit'
            ? 'Edit time entry?'
            : r.op === 'delete'
              ? 'Delete time entry?'
              : r.op === 'create'
                ? 'Create project?'
                : name
                  ? 'Timer request'
                  : 'File request'
      }
      close={() => answer('deny')}
    >
      <p className="dialogcopy">
        {r.source} wants to {r.op}{' '}
        {r.op === 'create' ? (
          <>
            the project{' '}
            <b>
              <bdi>{r.name}</bdi>
            </b>
            . Its timer will stay stopped.
          </>
        ) : r.op === 'add' || r.op === 'edit' || r.op === 'delete' ? (
          <>
            a time entry for{' '}
            <b>
              <bdi>{name}</bdi>
            </b>
            .<br />
            {time(r.start)} – {time(r.end)} ({span(r.end - r.start)}).
            {r.op !== 'delete' && r.overlap && (
              <>
                <br />
                This overlaps another project. Both projects will count the shared time.
              </>
            )}
            {r.op === 'edit' && (
              <>
                <br />
                {r.end === r.previousEnd
                  ? 'The time stays unchanged.'
                  : `Current end time is ${time(r.previousEnd)}.`}{' '}
                {note === undefined
                  ? 'The note stays unchanged.'
                  : r.replacesNote
                    ? note
                      ? 'The note below replaces the current note.'
                      : 'This removes the current note.'
                    : note
                      ? 'The note is set to the text below.'
                      : 'There is no note to remove.'}
              </>
            )}
            {r.op === 'delete' && (
              <>
                <br />
                This also deletes the note. This action cannot be undone here.
              </>
            )}
          </>
        ) : name ? (
          <>
            <b>
              <bdi>{name}</bdi>
            </b>
            .
          </>
        ) : (
          <>
            projects and time entries as CSV. You choose the file.{' '}
            {r.op === 'export'
              ? 'Notes will be included in the file.'
              : 'You can review the changes before importing.'}{' '}
            The helper only receives a summary.
          </>
        )}
        {addsNote && (
          <>
            <br />
            The note below is added to the current note.
          </>
        )}
      </p>
      {note && <ProposedNote text={note} />}
      {billed && (
        <p className="dialogcopy">
          {billed === 'time'
            ? 'You already marked this period as billed. The billed charges stay the same, and Reports will show that its entries changed.'
            : 'You already marked another part of this day as billed. The billed charges stay the same.'}
        </p>
      )}
      {r.limited && (
        <p className="dialogcopy">
          This assistant reached its limit of {routineLimits.hour} automatic changes an hour or{' '}
          {routineLimits.day} a day, so Clockstitch is asking you.
        </p>
      )}
      <div className="toolbar">
        <small>Expires in {remaining(r.expires - ui.now)}</small>
        <div className="right">
          <button className="ghost danger" onClick={() => answer('disconnect')}>
            Deny &amp; disconnect
          </button>
          <button className="ghost" data-initial onClick={() => answer('deny')}>
            Deny
          </button>
          <button className="primary" disabled={!settled} onClick={() => answer('allow')}>
            {r.op === 'delete' ? 'Delete entry' : 'Allow once'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
type Props = { ui: UI; close: () => void; error: string };
function ProjectEditor({
  ui,
  close,
  error,
  project: p,
  section: initial = 'details',
}: Props & Extract<Editor, { kind: 'project' }>) {
  const [section, setSection] = useState(initial);
  const [archiving, confirmArchive] = useState(false);
  const [deleting, confirmDelete] = useState(false);
  const [name, setName] = useState(p?.name ?? '');
  const nameInput = useRef<HTMLInputElement>(null);
  const [billing, setBilling] = useState<BillingChange | null>();
  const [initialStyle] = useState(
    () => p ?? projectDefaults(ui.state.projects).next(ui.state.projects.length),
  );
  // A first project is almost always work about to start.
  const [startFirst] = useState(!p && !ui.state.projects.length);
  const [color, setColor] = useState(initialStyle.color);
  const [icon, setIcon] = useState(initialStyle.icon);
  const Preview = symbols[icon];
  const form = useRef<HTMLFormElement>(null);
  const unsaved = useUnsaved(
    close,
    () =>
      name !== (p?.name ?? '') ||
      color !== initialStyle.color ||
      icon !== initialStyle.icon ||
      billing !== undefined ||
      new FormData(form.current!).has('start') !== startFirst,
  );
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (billing === null) return;
    if (!name.trim()) {
      setSection('details');
      requestAnimationFrame(() => nameInput.current?.reportValidity());
      return;
    }
    const data = new FormData(e.currentTarget);
    const details = {
      color,
      icon,
      name: name.trim(),
      ...(billing && { billing }),
    };
    void ui.act(
      p ? { kind: 'update', id: p.id, ...details } : { kind: 'create', start: data.has('start'), ...details },
    );
  }
  return (
    <Dialog
      title={section !== 'details' && name.trim() ? name.trim() : p ? 'Edit project' : 'New project'}
      close={unsaved.close}
    >
      <form ref={form} className="project-editor" onSubmit={save}>
        <BillingFields ui={ui} project={p} section={section} setSection={setSection} onChange={setBilling}>
          <div className="project project-preview" style={style(color)}>
            <span className="tile" aria-hidden="true">
              <Preview />
            </span>
            <label>
              Project name
              <input
                ref={nameInput}
                data-initial={section === 'details' || undefined}
                disabled={section !== 'details'}
                name="name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                pattern=".*\S.*"
                maxLength={64}
                autoComplete="off"
                placeholder="e.g. Website redesign"
              />
            </label>
          </div>
          {!p && (
            <label className="check">
              <input type="checkbox" name="start" defaultChecked={startFirst} />
              Start timer now
            </label>
          )}
          <details className="customize" open={!!p}>
            <summary>Color and icon</summary>
            <fieldset>
              <legend>Color</legend>
              <div className="row project-colors">
                {colors.map(([label], i) => (
                  <label className="swatch" key={i}>
                    <input
                      title={label}
                      aria-label={label}
                      type="radio"
                      name="color"
                      className="project"
                      style={style(i)}
                      checked={color === i}
                      onChange={() => setColor(i)}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>Icon</legend>
              <div className="row project iconpicker" style={style(color)}>
                {symbols.map((I, i) => (
                  <button
                    key={i}
                    type="button"
                    title={symbolNames[i]}
                    aria-label={symbolNames[i]}
                    className="iconbutton"
                    aria-pressed={icon === i}
                    onClick={() => setIcon(i)}
                  >
                    <I />
                  </button>
                ))}
              </div>
            </fieldset>
          </details>
        </BillingFields>
        <ErrorLine error={error} />
        <div className="toolbar">
          {p && (
            <>
              <button
                type="button"
                className="ghost danger"
                // Neither saves the other edits, so ask about them first.
                onClick={() =>
                  unsaved.leave(() =>
                    p.archived
                      ? void ui.act({ kind: 'archive', id: p.id, archived: false })
                      : confirmArchive(true),
                  )
                }
              >
                {p.archived ? 'Restore' : 'Archive'}
              </button>
              <button type="button" className="ghost danger" onClick={() => confirmDelete(true)}>
                Delete
              </button>
            </>
          )}
          <div className="right">
            <button type="button" className="ghost" onClick={unsaved.close}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={billing === null}>
              {p ? 'Save' : 'Create project'}
            </button>
          </div>
        </div>
      </form>
      {unsaved.confirm}
      {archiving && p && (
        <EditorDialog
          editor={{ kind: 'archive', project: p }}
          ui={ui}
          close={() => confirmArchive(false)}
          error={error}
        />
      )}
      {deleting && p && (
        <DeleteProject
          project={p}
          ui={ui}
          close={() => confirmDelete(false)}
          archive={() => {
            confirmDelete(false);
            unsaved.leave(() => confirmArchive(true));
          }}
          error={error}
        />
      )}
    </Dialog>
  );
}
function DurationInputs({
  hours,
  minutes,
  change,
  input,
}: {
  hours: string;
  minutes: string;
  change: (field: 'hours' | 'minutes', value: string) => void;
  input?: React.Ref<HTMLInputElement>;
}) {
  return (
    <div className="duration-inputs">
      <label>
        Hours
        <input
          data-initial
          ref={input}
          name="hours"
          inputMode="decimal"
          placeholder="0"
          maxLength={8}
          value={hours}
          onFocus={(ev) => ev.target.select()}
          onChange={(ev) => change('hours', ev.target.value)}
        />
      </label>
      <label>
        Minutes
        <input
          name="minutes"
          inputMode="numeric"
          placeholder="0"
          maxLength={2}
          value={minutes}
          onFocus={(ev) => ev.target.select()}
          onChange={(ev) => change('minutes', ev.target.value)}
        />
      </label>
    </div>
  );
}

// Reuse the option elements while typing. Project edits replace the project list.
function projectOptions(projects: Project[]) {
  return projects.map((p) => (
    <option key={p.id} value={p.id}>
      {p.name}
    </option>
  ));
}

function AddEntry({ ui, projectId, date, close, error }: Props & Extract<Editor, { kind: 'add' }>) {
  const projects = useMemo(() => ordered(ui.state.projects), [ui.state.projects]);
  const [picked, select] = useState(projectId ?? projects[0]?.id);
  const filter = useProjectFilter(projects);
  const { matches } = filter;
  // Typing a name chooses the first match. With no match the choice stays put.
  const project =
    !filter.active || matches.some((p) => p.id === picked) ? picked : (matches[0]?.id ?? picked);
  const options = useMemo(
    () => projectOptions(matches.length ? matches : projects.filter((p) => p.id === picked)),
    [matches, projects, picked],
  );
  const hoursInput = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState({ hours: '', minutes: '' });
  const [billable, setBillable] = useState<string | null>(null);
  const [openedAt] = useState(ui.now);
  const [day, setDay] = useState(date);
  // The text in the Day field while it isn't a day that can be used.
  const [badDay, setBadDay] = useState<string>();
  const [typedStart, setStart] = useState<string | null>(null);
  const [typedEnd, setEnd] = useState('');
  // Two of these are typed and decide the third. Work it out while rendering, so
  // that half-typed times never change the values that someone chose.
  const [derived, derive] = useState<'start' | 'end' | 'duration'>('end');
  const [focusEnd, setFocusEnd] = useState(false);
  const [changeDay, setChangeDay] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const { sundayStart } = ui.state.settings;
  const week = weekStart(day, sundayStart);
  const past =
    week < (ui.state.since ?? -Infinity) && (week !== weekStart(ui.date, sundayStart) || !!ui.historyStatus);
  const [older, setOlder] = useState<{ week: number; revision: number; entries?: Entry[] }>();
  const revision = ui.state.revision;
  useEffect(() => {
    if (!past) return;
    let current = true;
    void loadWeek(week, revision).then(
      (loaded) => {
        if (current) setOlder({ week, ...loaded });
      },
      () => {
        if (current) setOlder({ week, revision });
      },
    );
    return () => {
      current = false;
    };
  }, [week, revision, past]);
  const prior = older?.week === week && older.revision === revision ? older : undefined;
  const entries = past ? [...ui.state.entries, ...(prior?.entries ?? [])] : ui.state.entries;
  const readTime = (time: string) => readLocal(local(day).slice(0, 10) + 'T' + time);
  const timeOf = (t: number) => (Number.isFinite(t) ? local(t).slice(11, 16) : '');
  // An end before the start is on the next day.
  function between(from: string | null, until: string) {
    const start = from && until ? readTime(from) : NaN;
    const end = endAfter(start, until);
    return end > start ? splitDuration(end - start) : { hours: '', minutes: '' };
  }
  const { hours, minutes } = derived === 'duration' ? between(typedStart, typedEnd) : typed;
  const parts = /^(\d+):([0-5]\d)$/.exec(hours.trim());
  const amount = durationMs({ hours: parts?.[1] ?? hours, minutes: parts?.[2] ?? minutes });
  const startTime =
    derived === 'start' ? (amount && typedEnd ? timeOf(readTime(typedEnd) - amount) : '') : typedStart;
  const start = startTime ? readTime(startTime) : undefined;
  const endTime = derived !== 'end' ? typedEnd : start !== undefined && amount ? timeOf(start + amount) : '';
  // The field being typed is never the derived one. The other typed values stay.
  function changeDuration(field: 'hours' | 'minutes', value: string) {
    if (derived === 'duration') derive(typedStart || !typedEnd ? 'end' : 'start');
    setTyped({
      hours,
      minutes,
      ...(field === 'hours' && /[.,:]/.test(value) && { minutes: '' }),
      [field]: value,
    });
  }
  function changeStart(time: string) {
    if (derived === 'start') derive('duration');
    setStart(time);
  }
  function changeEnd(time: string) {
    if (derived === 'end') derive(typedStart || !amount ? 'duration' : 'start');
    setEnd(time);
  }
  function openTimes(end: boolean) {
    setFocusEnd(end);
    const free = range && !issue ? range : undefined;
    // The suggested start was not typed. A new end moves it and keeps the duration.
    if (end && free) {
      setEnd(timeOf(free.end));
      derive('start');
    }
    setStart(free ? timeOf(free.start) : '');
  }
  function closeTimes() {
    setTyped({ hours, minutes });
    setStart(null);
    setEnd('');
    derive('end');
  }
  const range =
    amount && start !== undefined
      ? { start, end: start + amount }
      : amount
        ? suggestRange(entries, project, day, openedAt, amount)
        : undefined;
  const dayText = day === dayStart(openedAt) ? 'Today' : dateLabel(day, true);
  const issue = !projects.some((p) => p.id === project)
    ? 'Choose an active project.'
    : badDay !== undefined
      ? 'Choose a day from 1970 through today.'
      : parts && Number(minutes)
        ? 'Use hours and minutes or a single duration like 1:30.'
        : past && !prior?.entries
          ? prior
            ? 'Could not load that week. Choose another day or reopen Add time.'
            : 'Checking this week…'
          : !amount
            ? startTime && endTime
              ? 'The end time must be after the start time.'
              : startTime === null
                ? 'Enter hours like 1.5 or 1:30, or fill in minutes.'
                : endTime
                  ? 'Enter a start time or a duration.'
                  : 'Enter hours, minutes or an end time.'
            : start !== undefined && !Number.isFinite(start)
              ? 'Choose a valid start time.'
              : !range
                ? 'No free time fits. Try fewer hours or change the day.'
                : range.end > Date.now()
                  ? 'This would end in the future. Choose an earlier start or change the day.'
                  : entries.some(
                        (e) =>
                          e.projectId === project && e.start < range.end && (e.end ?? Infinity) > range.start,
                      )
                    ? 'This overlaps another entry for the same project.'
                    : '';
  const unsaved = useUnsaved(
    close,
    () =>
      !!(hours || minutes || startTime || endTime || note) ||
      billable !== null ||
      day !== date ||
      badDay !== undefined ||
      project !== (projectId ?? projects[0]?.id),
  );
  function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (!issue && range && !invalidMinutes(billable))
      void ui.act({
        kind: 'save',
        projectId: project,
        ...range,
        note: note ?? '',
        ...(billable !== null && { billableMinutes: Number(billable) }),
      });
  }
  return (
    <Dialog title="Add time" close={unsaved.close}>
      <form className="time-editor" onSubmit={submit}>
        <ProjectFilter filter={filter} onEnter={() => hoursInput.current?.focus()} />
        <label>
          Project
          <select
            name="project"
            value={project}
            onChange={(e) => {
              select(Number(e.target.value));
              setBillable(null);
            }}
          >
            {options}
          </select>
        </label>
        <DurationInputs input={hoursInput} hours={hours} minutes={minutes} change={changeDuration} />
        <div className="time-summary" aria-live="polite">
          <b>{dayText}</b>
          {range && !issue
            ? ' · ' +
              span(range.end - range.start) +
              ' · ' +
              clock(range.start) +
              ' – ' +
              (dayStart(range.end) !== day ? dateLabel(range.end, true) + ' ' : '') +
              clock(range.end)
            : ''}
        </div>
        <div className="entry-options">
          <button
            className="tlink"
            type="button"
            aria-expanded={startTime !== null}
            onClick={() => (startTime === null ? openTimes(false) : closeTimes())}
          >
            <Clock3 />
            {startTime === null ? 'Set start time' : 'Auto start time'}
          </button>
          {startTime === null && (
            <button className="tlink" type="button" onClick={() => openTimes(true)}>
              <ClockCheck />
              Set end time
            </button>
          )}
          <button
            className="tlink"
            type="button"
            aria-expanded={changeDay}
            onClick={() => setChangeDay(!changeDay)}
          >
            <CalendarDays />
            {changeDay ? 'Done' : 'Change day'}
          </button>
          {note === null && (
            <button className="tlink" type="button" onClick={() => setNote('')}>
              <NotebookPen />
              Add note
            </button>
          )}
        </div>
        {changeDay && (
          <label>
            Day
            <input
              type="date"
              name="day"
              value={badDay ?? local(day).slice(0, 10)}
              min="1970-01-01"
              max={local(openedAt).slice(0, 10)}
              onChange={(e) => {
                const value = Date.parse(e.target.value + 'T00:00');
                const valid = value >= 0 && value <= openedAt;
                setBadDay(valid ? undefined : e.target.value);
                if (valid) setDay(dayStart(value));
              }}
              onBlur={() => badDay === '' && setBadDay(undefined)}
            />
          </label>
        )}
        {startTime !== null && (
          <div className="time-pair">
            <TimeInput label="Start time" name="start" value={startTime} change={changeStart} />
            <TimeInput label="End time" name="end" value={endTime} change={changeEnd} autoFocus={focusEnd} />
          </div>
        )}
        <BillableField
          ui={ui}
          day={day}
          project={project}
          draft={billable}
          setDraft={setBillable}
          range={issue ? undefined : range}
        />
        {note !== null && (
          <label>
            Note (optional)
            <textarea
              autoFocus
              name="note"
              rows={2}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
        )}
        <div aria-live="polite" className="error" hidden={!issue || !(submitted || hours || minutes)}>
          {issue}
        </div>
        <ErrorLine error={error} />
        <div className="right">
          <button type="button" className="ghost" onClick={unsaved.close}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={invalidMinutes(billable)}>
            Add time
          </button>
        </div>
      </form>
      {unsaved.confirm}
    </Dialog>
  );
}
// A displayed week omits neighbors outside it. Ask for both limits once
// per pair of anchors, and never reuse a reply for another project or revision.
function useSessionBounds(ui: UI, project: number, id: number, fixed?: TimeRange, amount?: number) {
  const { since, revision, entries } = ui.state;
  const active = amount ? fixed : undefined;
  const past =
    fixed && amount && since !== undefined && Math.min(fixed.start, fixed.end - amount) < since
      ? fixed
      : undefined;
  const [retry, setRetry] = useState(0);
  const query = useMemo(() => ({ project, id, past, revision, retry }), [project, id, past, revision, retry]);
  const [reply, setReply] = useState<{ query: typeof query; bounds?: EditBounds }>();
  useEffect(() => {
    if (!query.past) return;
    let current = true;
    const { project, id, past, revision } = query;
    void api.editBounds(project, id, past.start, past.end, revision).then(
      (bounds) => {
        if (current) setReply({ query, bounds });
      },
      () => {
        if (current) setReply({ query });
      },
    );
    return () => {
      current = false;
    };
  }, [query]);
  const local = useMemo(
    () => (active && !past ? editBounds(entries, project, id, active) : undefined),
    [entries, project, id, active, past],
  );
  return {
    bounds: past ? (reply?.query === query ? reply.bounds : undefined) : local,
    checking: !!past && reply?.query !== query,
    retry: past && reply?.query === query && !reply.bounds ? () => setRetry(retry + 1) : undefined,
  };
}

function SessionEditor({
  ui,
  entry: e,
  latest,
  date,
  version,
  close,
  error,
}: Props & Extract<Editor, { kind: 'session' }>) {
  const [draft, setDraft] = useState(e.note);
  const [deleteRevision, confirmDelete] = useState<number>();
  const [project, setProject] = useState(e.projectId);
  const options = useMemo(
    () => projectOptions(ui.state.projects.filter((p) => !p.archived || p.id === e.projectId)),
    [ui.state.projects, e.projectId],
  );
  const [billable, setBillable] = useState<string | null>(e.billableMinutes?.toString() ?? null);
  const [explicit, setExplicit] = useState<TimeRange | null>();
  const invalidBillable = invalidMinutes(billable);
  const [exact, setExact] = useState(false);
  const [fixed, setFixed] = useState<TimeRange | undefined>(() =>
    e.end !== null ? { start: e.start, end: e.end } : undefined,
  );
  const [fields, setFields] = useState(() =>
    fixed ? splitDuration(fixed.end - fixed.start) : { hours: '', minutes: '' },
  );
  const [localError, setError] = useState('');
  const hoursInput = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const startInput = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // A clock tick must not change the range between preview and Save.
  const [editedAt, setEditedAt] = useState<number>();
  const edited = editedAt !== undefined;
  const amount = durationMs(fields);
  const overflow = fixed && amount && fixed.start + amount > 8640000000000000;
  const { bounds, checking, retry } = useSessionBounds(
    ui,
    project,
    e.id,
    fixed,
    edited && !overflow ? amount : undefined,
  );
  const plan =
    edited && fixed && amount && bounds && !overflow
      ? planDurationEdit(fixed, amount, editedAt, bounds)
      : undefined;
  const validRange = edited ? plan?.range : fixed;
  const maximum = plan?.maximum ?? 0;
  const unavailable = !!ui.historyStatus || checking || !!retry;
  const short = validRange && validRange.end - validRange.start < minute;
  // Timer endpoints can include fractions of a second. Preserve them when
  // the hour and minute fields are both zero.
  const shortDuration = short && ((validRange.end - validRange.start) / 1000).toLocaleString() + 's';
  const displayTime = (t: number) =>
    (dayStart(t) === date ? '' : dateLabel(t, true) + ' ') + clock(t, short || (edited && t % minute !== 0));
  const preview = validRange
    ? (dayStart(validRange.start) === date ? dateLabel(date, true) + ' · ' : '') +
      displayTime(validRange.start) +
      ' – ' +
      displayTime(validRange.end)
    : dateLabel(date, true);
  const mixed = !Number.isInteger(Number(fields.hours.replace(',', '.'))) && Number(fields.minutes) > 0;
  const warning = durationWarning();
  // Unsaved edits, compared with the entry they started from.
  const range = exact && explicit !== undefined ? explicit : fixed;
  const original = splitDuration((e.end ?? e.start) - e.start);
  const edits: EntryPart[] = [];
  if (project !== e.projectId) edits.push('project');
  if (
    range?.start !== e.start ||
    range.end !== e.end ||
    (!exact && (fields.hours !== original.hours || fields.minutes !== original.minutes))
  )
    edits.push('time');
  if (draft !== e.note) edits.push('note');
  if (billable !== (e.billableMinutes?.toString() ?? null)) edits.push('billable time');
  const unsaved = useUnsaved(close, () => edits.length > 0);
  // Keep every edited part and take the new values for the rest.
  function keep(next: Entry) {
    if (!edits.includes('project')) setProject(next.projectId);
    if (!edits.includes('note')) setDraft(next.note);
    if (!edits.includes('billable time')) setBillable(next.billableMinutes?.toString() ?? null);
    if (!edits.includes('time')) {
      setFixed({ start: next.start, end: next.end! });
      setFields(splitDuration(next.end! - next.start));
      setExplicit(undefined);
      setEditedAt(undefined);
    }
    setError('');
    ui.open({ kind: 'session', entry: next, date, version });
  }
  function durationWarning() {
    if (mixed) return 'Use decimal hours or whole hours and minutes, not both.';
    if (overflow) return 'No open time fits. Shorten the entry or adjust the times.';
    if (!plan || validRange) return '';
    const reason =
      plan.blockedBy === 'future'
        ? 'The requested duration would end in the future.'
        : 'The requested duration overlaps another entry for this project.';
    if (maximum && fixed && bounds && edited) {
      const fit = planDurationEdit(fixed, maximum, editedAt, bounds).range!;
      const anchor =
        fit.start === fixed.start ? 'from ' + displayTime(fit.start) : 'before ' + displayTime(fit.end);
      const length = maximum === minute ? '1 minute fits' : maximum / minute + ' minutes fit';
      return 'Only ' + length + ' ' + anchor + '. ' + reason;
    }
    return reason + ' Adjust the times to find an open interval.';
  }
  function validate({ start, end }: TimeRange) {
    const now = Date.now();
    if (start > now || end > now) return 'Times cannot be in the future.';
    if (
      ui.state.entries.some(
        (row) =>
          row.id !== e.id && row.projectId === project && row.start < end && (row.end ?? Infinity) > start,
      )
    )
      return 'This overlaps another entry for this project. Adjust the times.';
    return '';
  }
  function read(form: HTMLFormElement, key: string, original: number) {
    return readLocal(String(new FormData(form).get(key)), original);
  }
  function changeExact() {
    setError('');
    const form = formRef.current!;
    const start = read(form, 'start', fixed!.start);
    const end = read(form, 'end', fixed!.end);
    setExplicit(start >= 0 && end > start ? { start, end } : null);
  }
  function readExact(form: HTMLFormElement) {
    const start = read(form, 'start', fixed!.start);
    const end = read(form, 'end', fixed!.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0) {
      setError('Choose a valid local time.');
      return;
    }
    if (end <= start && !(e.end === end && e.start === start && end === start)) {
      setError('The end must be after the start.');
      return;
    }
    const issue = validate({ start, end });
    if (issue) {
      setError(issue);
      return;
    }
    return { start, end };
  }
  function changeMode() {
    if (exact) {
      const form = formRef.current!;
      if (!form.reportValidity()) return;
      const next = readExact(form);
      if (!next) return;
      setFixed(next);
      setFields(splitDuration(next.end - next.start));
    } else if (validRange) setFixed(validRange);
    setExplicit(undefined);
    setEditedAt(undefined);
    setError('');
    setExact(!exact);
    requestAnimationFrame(() => (exact ? hoursInput : startInput).current?.focus());
  }
  function save(form: HTMLFormElement) {
    if (latest || unavailable || invalidBillable || !form.reportValidity()) return;
    const times = exact ? readExact(form) : validRange;
    if (!times) {
      if (!exact && !warning) setError('Enter a duration, like 1.5 hours or 45 minutes.');
      return;
    }
    if (!exact) {
      const issue = validate(times);
      if (issue) {
        setError(issue);
        return;
      }
    }
    setError('');
    void ui.act({
      kind: 'save',
      // A deleted entry has no row to update. Saving adds it again.
      ...(latest === undefined && { id: e.id }),
      projectId: project,
      note: String(new FormData(form).get('note')),
      start: times.start,
      end: times.end,
      ...((billable !== null || e.billableMinutes !== undefined) && {
        billableMinutes: billable === null ? null : Number(billable),
      }),
    });
  }
  function change(field: 'hours' | 'minutes', value: string) {
    setEditedAt(Date.now());
    setError('');
    setFields((prev) => ({
      ...prev,
      [field]: value,
      ...(field === 'hours' && /[.,]/.test(value) ? { minutes: '' } : {}),
    }));
  }
  return (
    <Dialog title="Edit time entry" close={unsaved.close}>
      <form
        className="time-editor"
        ref={formRef}
        onSubmit={(ev) => {
          ev.preventDefault();
          save(ev.currentTarget);
        }}
      >
        {latest && (
          <EntryChanged
            ui={ui}
            before={e}
            after={latest}
            // A timer that runs again needs its own editor.
            edited={latest.end === null ? [] : edits}
            keep={() => keep(latest)}
            load={() => ui.open({ kind: 'session', entry: latest, date, version: (version ?? 0) + 1 })}
          />
        )}
        {latest === null && (
          <p role="alert" className="entry-changed">
            This time entry was deleted while you were editing. Save it as a new entry, or cancel to leave it
            deleted.
          </p>
        )}
        <label>
          Project
          <select
            name="project"
            required
            value={project}
            onChange={(ev) => {
              setProject(Number(ev.target.value));
              if (edited) setEditedAt(Date.now());
              setError('');
            }}
          >
            {options}
          </select>
        </label>
        {exact ? (
          <>
            <DateTimeInput
              label="Start"
              name="start"
              initial
              input={startInput}
              key={'start' + fixed!.start}
              defaultValue={local(fixed!.start)}
              change={changeExact}
            />
            <DateTimeInput
              label="End"
              name="end"
              key={'end' + fixed!.end}
              defaultValue={local(fixed!.end)}
              change={changeExact}
            />
            <button type="button" className="tlink time-mode" onClick={changeMode}>
              Use hours and minutes
            </button>
          </>
        ) : (
          <div className="duration-editor">
            <DurationInputs
              input={hoursInput}
              hours={fields.hours}
              minutes={fields.minutes}
              change={change}
            />
            <div className="spread time-preview">
              <small aria-live="polite">
                {preview}
                {short && (
                  <>
                    <br />
                    {shortDuration}
                    {validRange.start === e.start && validRange.end === e.end && ' recorded'}
                  </>
                )}
                {validRange && plan?.blockedBy && (
                  <>
                    <br />
                    Moved the start earlier
                    {fixed && (fixed.start - validRange.start) % minute === 0
                      ? ' by ' + (fixed.start - validRange.start) / minute + ' min'
                      : ''}
                    {plan.blockedBy === 'future'
                      ? ' to avoid a future end time.'
                      : ' to avoid another entry on this project.'}
                  </>
                )}
              </small>
              <button type="button" className="tlink" disabled={checking} onClick={changeMode}>
                Adjust times
              </button>
            </div>
            {maximum > 0 && !unavailable ? (
              <div className="duration-offer">
                <small role="alert">{warning}</small>
                <button
                  type="button"
                  className="outline"
                  onClick={() => {
                    setFields(splitDuration(maximum));
                    setError('');
                    requestAnimationFrame(() => saveButton.current?.focus());
                  }}
                >
                  Use {maximum / minute} min (maximum)
                </button>
              </div>
            ) : (
              warning && <ErrorLine error={warning} />
            )}
          </div>
        )}

        <BillableField
          ui={ui}
          day={e.start}
          project={project}
          draft={billable}
          setDraft={setBillable}
          range={exact && explicit !== undefined ? (explicit ?? undefined) : validRange}
        />
        <label>
          Note (optional)
          <textarea
            name="note"
            rows={2}
            maxLength={500}
            value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
          />
        </label>
        {unavailable && (
          <small role="status">
            {ui.historyStatus === 'error'
              ? 'Could not refresh this entry. Reopen it to try again.'
              : retry
                ? 'Could not check nearby entries. '
                : 'Checking nearby entries…'}
            {retry && !ui.historyStatus && (
              <button type="button" className="tlink" onClick={retry}>
                Try again
              </button>
            )}
          </small>
        )}
        <ErrorLine error={localError || error} />
        <div className="toolbar">
          {latest === undefined && (
            <button type="button" className="ghost danger" onClick={() => confirmDelete(ui.state.revision)}>
              Delete
            </button>
          )}
          <div className="right">
            <button type="button" className="ghost" onClick={unsaved.close}>
              Cancel
            </button>
            <button
              ref={saveButton}
              type="submit"
              className="primary"
              disabled={!!latest || unavailable || invalidBillable || (!exact && !!warning)}
            >
              {latest === null ? 'Save as new entry' : 'Save'}
            </button>
          </div>
        </div>
      </form>
      {unsaved.confirm}
      {deleteRevision === ui.state.revision && (
        <EditorDialog
          editor={{ kind: 'delete', id: e.id }}
          ui={ui}
          close={() => confirmDelete(undefined)}
          error={error}
        />
      )}
    </Dialog>
  );
}
export function EditorDialog(props: Props & { editor: Editor }) {
  const { editor, close, ui, error } = props;
  if (editor.kind === 'project') return <ProjectEditor {...props} {...editor} />;
  if (editor.kind === 'add') return <AddEntry {...props} {...editor} />;
  if (editor.kind === 'session') {
    const Editor = editor.entry.end === null || editor.externallyStopped ? LiveEditor : SessionEditor;
    return <Editor key={editor.version} {...props} {...editor} />;
  }
  if (editor.kind === 'archive') {
    const { project } = editor;
    return (
      <Dialog title={'Archive ' + project.name + '?'} close={close}>
        <p className="dialogcopy">
          It moves to Archived and leaves Timers and the mini timer. Its time entries stay in reports and
          exports. You can restore it at any time.
        </p>
        <ErrorLine error={error} />
        <div className="right">
          <button className="ghost" data-initial onClick={close}>
            Cancel
          </button>
          <button
            className="primary"
            onClick={() => void ui.act({ kind: 'archive', id: project.id, archived: true })}
          >
            Archive
          </button>
        </div>
      </Dialog>
    );
  }
  if (editor.kind === 'shortcuts') return <ShortcutsDialog ui={ui} close={close} />;
  if (editor.kind === 'deleteProject')
    return (
      <DeleteProject
        project={editor.project}
        ui={ui}
        close={close}
        archive={() => ui.open({ kind: 'archive', project: editor.project })}
        error={error}
      />
    );
  const stop = editor.kind === 'stopAll';
  return (
    <Dialog title={stop ? 'Stop all timers?' : 'Delete time entry?'} close={close}>
      <p className="dialogcopy">
        {stop
          ? `Finish and save ${running(ui.state).length === 1 ? 'the running timer' : running(ui.state).length + ' running timers'}.`
          : 'This removes this time entry from your list and reports.'}
      </p>
      <ErrorLine error={error} />
      <div className="right">
        <button className="ghost" data-initial onClick={close}>
          Cancel
        </button>
        <button className={stop ? 'primary' : 'primary destructive'} onClick={() => void ui.act(editor)}>
          {stop ? 'Stop all' : 'Delete'}
        </button>
      </div>
    </Dialog>
  );
}

import { useMemo, useState, type FormEvent } from 'react';
import { Clock3 } from 'lucide-react';
import type { TimeRange } from '../duration';
import { readLocal } from '../time-format';
import { dayStart } from '../model';
import { Dialog, ErrorLine, useUnsaved } from './Dialog';
import { DateTimeInput } from './TimeInput';
import { EntryChanged, type EntryPart } from './EntryChanged';
import { type Editor, type UI, clock, dateLabel, live, local, span } from './shared';

type Props = { ui: UI; close: () => void; error: string } & Extract<Editor, { kind: 'session' }>;

// Edits a timer while it runs, including one that kept running too long.
export function LiveEditor({ ui, entry: e, externallyStopped, latest, date, version, close, error }: Props) {
  const [openedAt] = useState(ui.now);
  const [project, setProject] = useState(e.projectId);
  const [start, setStart] = useState(() => local(e.start));
  const [stopAt, setStopAt] = useState<string | null>(null);
  const [note, setNote] = useState(e.note);
  const [knownNote, setKnownNote] = useState(e.note);
  const [discarding, setDiscarding] = useState(false);
  const [localError, setError] = useState('');
  const { projects, entries } = ui.state;
  const options = useMemo(
    () =>
      projects
        .filter((p) => !p.archived || p.id === e.projectId)
        .map((p) => {
          const taken = p.id !== e.projectId && !!live(ui.state, p);
          return (
            <option key={p.id} value={p.id} disabled={taken}>
              {p.name + (taken ? ' (already running)' : '')}
            </option>
          );
        }),
    [ui.state, projects, e.projectId],
  );
  const edited: EntryPart[] = [
    ...(project !== e.projectId ? ['project' as const] : []),
    ...(readLocal(start, e.start) !== e.start || (stopAt !== null && stopAt !== local(openedAt))
      ? ['time' as const]
      : []),
    ...(note !== e.note ? ['note' as const] : []),
  ];
  const unsaved = useUnsaved(close, () => edited.length > 0);
  if (externallyStopped && latest === null)
    return (
      <Dialog key="deleted" title="Time entry deleted" close={close}>
        <p role="alert">
          Your timer stopped and its time entry was deleted while you were editing.
          {note !== e.note && ' Your note can’t be saved to it. Copy it first if you still need it.'}
        </p>
        {note !== e.note && (
          <label>
            Unsaved note
            <textarea data-initial readOnly value={note} />
          </label>
        )}
        <div className="right">
          <button className="primary" onClick={close}>
            Close
          </button>
        </div>
      </Dialog>
    );
  if (externallyStopped)
    return (
      <Dialog key="stopped" title="Timer stopped" close={unsaved.close}>
        <p role="alert">
          Your timer stopped while you were editing. Save your note to the finished entry? Its recorded times
          will stay unchanged.
          {e.note !== knownNote && e.note !== note && (
            <>
              {' '}
              Saving replaces the note it has now:{' '}
              <b>
                <bdi>{e.note || 'No note'}</bdi>
              </b>
            </>
          )}
        </p>
        <label>
          Note (optional)
          <textarea data-initial value={note} maxLength={500} onChange={(ev) => setNote(ev.target.value)} />
        </label>
        <ErrorLine error={error} />
        <div className="right">
          <button className="ghost" onClick={close}>
            Discard
          </button>
          <button className="primary" onClick={() => void ui.act({ kind: 'save', ...e, note })}>
            Save note
          </button>
        </div>
        {unsaved.confirm}
      </Dialog>
    );

  const from = readLocal(start, e.start);
  const until = stopAt === null ? undefined : readLocal(stopAt, openedAt);
  function problem({ start, end }: TimeRange) {
    const now = Date.now();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) return 'Choose a valid local time.';
    if (start > now || (until !== undefined && end > now)) return 'Times cannot be in the future.';
    if (until !== undefined && end <= start) return 'The end must be after the start.';
    const last = until === undefined ? Infinity : end;
    if (
      entries.some(
        (row) =>
          row.id !== e.id && row.projectId === project && row.start < last && (row.end ?? Infinity) > start,
      )
    )
      return 'This overlaps another entry for this project. Adjust the times.';
    return '';
  }
  function save(form: HTMLFormElement, stopNow = false) {
    if (latest !== undefined || !form.reportValidity()) return;
    const issue = problem({ start: from, end: until ?? openedAt });
    setError(issue);
    if (issue) return;
    void ui.act({
      kind: 'save',
      id: e.id,
      projectId: project,
      note,
      start: from,
      end: until ?? (stopNow ? 'now' : null),
    });
  }
  function keep(next: typeof e) {
    if (!edited.includes('project')) setProject(next.projectId);
    if (readLocal(start, e.start) === e.start) setStart(local(next.start));
    if (!edited.includes('note')) setNote(next.note);
    setKnownNote(next.note);
    ui.open({ kind: 'session', entry: next, date, version });
  }
  const name = projects.find((p) => p.id === e.projectId)?.name;
  const since =
    (dayStart(e.start) === dayStart(ui.now) ? '' : dateLabel(e.start, true) + ', ') + clock(e.start);
  const tracked =
    Number.isFinite(from) && (until === undefined || until > from) ? (until ?? ui.now) - from : 0;
  return (
    <Dialog title="Edit running timer" close={unsaved.close}>
      <form
        className="time-editor"
        onSubmit={(ev: FormEvent<HTMLFormElement>) => {
          ev.preventDefault();
          save(ev.currentTarget);
        }}
      >
        {latest && (
          <EntryChanged
            ui={ui}
            before={e}
            after={latest}
            edited={edited}
            keep={() => keep(latest)}
            load={() => ui.open({ kind: 'session', entry: latest, date, version: (version ?? 0) + 1 })}
          />
        )}
        {latest === null && (
          <p role="alert" className="entry-changed">
            This timer was discarded while you were editing. Your edits can’t be saved to it.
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
              setError('');
            }}
          >
            {options}
          </select>
        </label>
        <DateTimeInput
          key={e.start}
          label="Start"
          name="start"
          initial
          defaultValue={start}
          change={(value) => {
            setStart(value);
            setError('');
          }}
        />
        {stopAt !== null && (
          <DateTimeInput
            label="Stopped at"
            name="end"
            autoFocus
            defaultValue={stopAt}
            change={(value) => {
              setStopAt(value);
              setError('');
            }}
          />
        )}
        <div className="spread live-state">
          <span className={stopAt === null ? 'on' : undefined} aria-live={stopAt === null ? 'off' : 'polite'}>
            {stopAt === null ? 'Timer running · ' : 'Saves '}
            {span(tracked)}
          </span>
          <button
            type="button"
            className="tlink"
            aria-expanded={stopAt !== null}
            onClick={() => {
              setStopAt(stopAt === null ? local(openedAt) : null);
              setError('');
            }}
          >
            <Clock3 />
            {stopAt === null ? 'Stopped at…' : 'Keep running'}
          </button>
        </div>
        <label>
          Note (optional)
          <textarea
            name="note"
            rows={2}
            maxLength={500}
            value={note}
            onChange={(ev) => setNote(ev.target.value)}
          />
        </label>
        <ErrorLine error={localError || error} />
        <div className="toolbar">
          <button
            type="button"
            className="ghost danger"
            disabled={latest === null}
            onClick={() => setDiscarding(true)}
          >
            Discard timer
          </button>
          <div className="right">
            {stopAt === null && (
              <button
                type="button"
                className="outline"
                disabled={latest !== undefined}
                onClick={(ev) => save(ev.currentTarget.form!, true)}
              >
                Save & stop
              </button>
            )}
            <button type="button" className="ghost" onClick={unsaved.close}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={latest !== undefined}>
              {stopAt === null ? 'Save' : 'Save & stop'}
            </button>
          </div>
        </div>
      </form>
      {unsaved.confirm}
      {discarding && latest !== null && (
        <Dialog title="Discard this timer?" close={() => setDiscarding(false)}>
          <p className="dialogcopy">
            This deletes <b>{span(ui.now - e.start)}</b> tracked on{' '}
            <b>
              <bdi>{name}</bdi>
            </b>{' '}
            since {since}. The time won’t appear in your entries or reports.
          </p>
          <ErrorLine error={error} />
          <div className="right">
            <button className="ghost" data-initial onClick={() => setDiscarding(false)}>
              Cancel
            </button>
            <button
              className="primary destructive"
              onClick={() => void ui.act({ kind: 'discard', id: e.id })}
            >
              Discard timer
            </button>
          </div>
        </Dialog>
      )}
    </Dialog>
  );
}

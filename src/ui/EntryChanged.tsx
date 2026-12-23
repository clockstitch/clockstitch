import { useLayoutEffect, useRef } from 'react';
import { dayStart, type Entry } from '../model';
import { type UI, clock, dateLabel } from './shared';

export type EntryPart = 'project' | 'time' | 'note' | 'billable time';

function times(e: Entry) {
  const day = dateLabel(e.start, true);
  if (e.end === null) return `Running since ${day}, ${clock(e.start)}`;
  const until = dayStart(e.end) === dayStart(e.start) ? '' : dateLabel(e.end, true) + ', ';
  return `${day}, ${clock(e.start, true)} – ${until}${clock(e.end, true)}`;
}

function differences(ui: UI, before: Entry, after: Entry) {
  const parts: { part: EntryPart; value: string }[] = [];
  if (before.projectId !== after.projectId)
    parts.push({
      part: 'project',
      value: ui.state.projects.find((p) => p.id === after.projectId)?.name ?? 'Another project',
    });
  if (before.start !== after.start || before.end !== after.end)
    parts.push({ part: 'time', value: times(after) });
  if (before.note !== after.note) parts.push({ part: 'note', value: after.note || 'No note' });
  if (before.billableMinutes !== after.billableMinutes)
    parts.push({
      part: 'billable time',
      value: after.billableMinutes === undefined ? 'Automatic' : after.billableMinutes + ' min',
    });
  return parts;
}

const list = new Intl.ListFormat('en', { type: 'conjunction' });
const labels = { project: 'Project', time: 'Time', note: 'Note', 'billable time': 'Billable time' };

// Explains a change made elsewhere to the entry in an open editor. Saving waits
// until the user has chosen, so nothing is replaced without saying so.
export function EntryChanged({
  ui,
  before,
  after,
  edited,
  keep,
  load,
}: {
  ui: UI;
  before: Entry;
  after: Entry;
  edited: EntryPart[];
  keep: () => void;
  load: () => void;
}) {
  const changes = differences(ui, before, after);
  const notice = useRef<HTMLDivElement>(null);
  // Saving waits for an answer, so don't leave the reason scrolled out of view.
  useLayoutEffect(() => {
    notice.current!.scrollIntoView({ block: 'nearest' });
  }, []);
  const replaced = changes.filter(({ part }) => edited.includes(part)).map(({ part }) => part);
  return (
    <div className="entry-changed" ref={notice}>
      <div role="alert">
        <strong>This time entry changed while you were editing.</strong>
        <dl>
          {changes.map(({ part, value }) => (
            <div key={part}>
              <dt>{labels[part]}</dt>
              <dd>
                <bdi>{value}</bdi>
              </dd>
            </div>
          ))}
        </dl>
        {before.end !== null && after.end === null && (
          <p>
            The timer is running again. Load it to continue. Unsaved edits to the finished entry are lost.
          </p>
        )}
        {replaced.length > 0 && (
          <p>If you keep your edits, saving replaces the new {list.format(replaced)} with yours.</p>
        )}
      </div>
      <div className="row">
        {edited.length > 0 && (
          <button type="button" className="outline" onClick={keep}>
            Keep my edits
          </button>
        )}
        <button type="button" className="outline" onClick={load}>
          Load new values
        </button>
      </div>
    </div>
  );
}

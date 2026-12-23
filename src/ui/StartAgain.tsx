import type { Entry, Project } from '../model';
import { icons, type UI } from './shared';

// Blocked while the project already has a running timer. Archived projects
// cannot start one, so they have no button.
export function StartAgain({
  e,
  p,
  blocked,
  start,
}: {
  e: Entry;
  p: Project;
  blocked: boolean;
  start: UI['act'];
}) {
  if (e.end === null || p.archived) return null;
  return (
    <button
      className="iconbutton start-again"
      disabled={blocked}
      aria-label={'Start again, ' + p.name}
      title={blocked ? 'Start again when ' + p.name + ' stops' : 'Start again with the same project and note'}
      onClick={() => void start({ kind: 'start', id: p.id, note: e.note })}
    >
      {icons.start}
      <span>Start again</span>
    </button>
  );
}

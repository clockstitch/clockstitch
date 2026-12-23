import { RotateCcw } from 'lucide-react';
import type { Entry, Project } from '../model';
import type { UI } from './shared';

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
      className="iconbutton"
      disabled={blocked}
      title={blocked ? p.name + ' is already running' : 'Start ' + p.name + ' again'}
      onClick={() => void start({ kind: 'start', id: p.id, note: e.note })}
    >
      <RotateCcw />
    </button>
  );
}

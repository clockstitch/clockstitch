import type { Action, Entry } from './model';

// One time entry before and after a user's change. Null means it did not exist.
export type RowChange = { before: Entry | null; after: Entry | null };

export type UserChange = { at: number; rows: RowChange[] };

// Describes the last change the user can take back. The rows stay in the main
// process, so notes never travel with the offer.
export type UndoOffer = {
  id: number;
  kind:
    | 'start'
    | 'switch'
    | 'stop'
    | 'stopAll'
    | 'add'
    | 'edit'
    | 'delete'
    | 'discard'
    | 'removeAway'
    | 'stopAway';
  projectId: number;
  // How many entries the user changed. Restarted timers count once.
  count: number;
  // Start times of the stopped timers that undo would run again. A discarded
  // timer isn't one of them, because it never stopped.
  resumes: number[];
};

const sameRow = (a: Entry, b: Entry) =>
  a.id === b.id &&
  a.projectId === b.projectId &&
  a.start === b.start &&
  a.end === b.end &&
  a.note === b.note &&
  a.billableMinutes === b.billableMinutes;

export function unchanged(row: RowChange, current: Entry | undefined) {
  return row.after === null ? !current : !!current && sameRow(row.after, current);
}

function kindOf(action: Action, rows: RowChange[], resumed: boolean): UndoOffer['kind'] | undefined {
  switch (action.kind) {
    case 'start':
      return resumed ? 'switch' : 'start';
    case 'save':
      return rows[0].before === null ? 'add' : resumed ? 'stop' : 'edit';
    case 'away':
      return action.choice === 'stop' ? 'stopAway' : 'removeAway';
    case 'stop':
    case 'stopAll':
    case 'delete':
    case 'discard':
      return action.kind;
  }
}

export function describeUndo(id: number, action: Action, rows: RowChange[]): UndoOffer | undefined {
  const resumes = rows.flatMap(({ before, after }) =>
    before?.end === null && after && after.end !== null ? [before.start] : [],
  );
  const kind = kindOf(action, rows, resumes.length > 0);
  // A switch names the project it started, which is the last row.
  const row = kind === 'switch' ? rows.at(-1) : rows[0];
  if (!kind || !row) return;
  return {
    id,
    kind,
    projectId: (row.after ?? row.before)!.projectId,
    count: rows.filter(({ before }) => before).length || 1,
    resumes,
  };
}

import { randomBytes, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Action, Activity, Client, Entry } from './model';

export type Change = {
  op: Activity['op'];
  source: string;
  automatic: boolean;
  request?: string;
  // How much text a stop added to the entry’s note, so undo can take it back.
  noteLength?: number;
};

const shown = 30;
const retainedPerSource = 60;
const retainedTotal = 300;
export const requestDigest = (key: string) => createHash('sha256').update(key).digest();

export function pruneActivity(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('activity') WHERE name='source'").get()) {
    db.prepare(
      'DELETE FROM activity WHERE id <= (SELECT id FROM activity ORDER BY id DESC LIMIT 1 OFFSET ?)',
    ).run(retainedTotal);
    return;
  }
  db.prepare(
    `DELETE FROM activity WHERE id NOT IN (
       SELECT id FROM (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY source ORDER BY id DESC) AS rn FROM activity
       ) WHERE rn <= ?
       ORDER BY id DESC LIMIT ?
     )`,
  ).run(retainedPerSource, retainedTotal);
}

export class Connections {
  constructor(
    private db: DatabaseSync,
    private stmt = (sql: string) => db.prepare(sql),
  ) {}
  list() {
    return this.stmt('SELECT id,name,access,assistant FROM clients ORDER BY id').all() as unknown as Client[];
  }
  manage(action: Extract<Action, { kind: 'connect' | 'disconnect' | 'permission' }>) {
    if (action.kind === 'connect') {
      if (this.stmt('SELECT 1 FROM clients WHERE name=?').get(action.name))
        throw Error('Choose a different name for this connection.');
      this.stmt('INSERT INTO clients(name,code,access,assistant) VALUES(?,?,?,?)').run(
        action.name,
        randomBytes(32).toString('hex'),
        action.access ?? 'ask',
        action.assistant ?? 'other',
      );
      return;
    }
    const result =
      action.kind === 'disconnect'
        ? this.stmt('DELETE FROM clients WHERE id=?').run(action.id)
        : this.stmt('UPDATE clients SET access=? WHERE id=?').run(action.access, action.id);
    if (!result.changes) throw Error('This connection no longer exists.');
  }
  code(id: number) {
    const row = this.stmt('SELECT code FROM clients WHERE id=?').get(id);
    if (!row) throw Error('This connection no longer exists.');
    return String(row.code);
  }
  identify(code: unknown): Client {
    const client =
      typeof code === 'string' &&
      /^[0-9a-f]{64}$/.test(code) &&
      this.stmt('SELECT id,name,access,assistant FROM clients WHERE code=?').get(code);
    if (!client) throw Error('Unknown or revoked connection. Copy fresh setup instructions in Clockstitch.');
    return client as unknown as Client;
  }

  // Include the whole row in the comparison so undo never erases a subsequent
  // edit, including a private note. No copy of that note enters the log.
  private fingerprint(projectId: number, entryId: number | null) {
    const project = this.stmt('SELECT * FROM projects WHERE id=?').get(projectId);
    const entry = entryId ? this.stmt('SELECT * FROM sessions WHERE id=?').get(entryId) : null;
    return createHash('sha256')
      .update(JSON.stringify([project, entry]))
      .digest('hex');
  }
  record(change: Change, at: number, projectId: number, entry?: Entry) {
    const name = this.stmt('SELECT name FROM projects WHERE id=?').get(projectId)!.name;
    const entryId = entry?.id ?? null;
    // The receipt and time entry commit together. Undo keeps the receipt so a
    // delayed retry cannot silently re-create an entry the user removed.
    if (change.request)
      this.stmt('INSERT INTO time_requests(digest) VALUES(?)').run(requestDigest(change.request));
    this.stmt(
      `INSERT INTO activity(at,source,op,projectId,project,entryId,start,end,automatic,fingerprint)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      at,
      change.source,
      change.op,
      projectId,
      name,
      entryId,
      entry?.start ?? null,
      entry?.end ?? null,
      +change.automatic,
      // Keep the length beside the hash. The note itself never enters the log.
      change.automatic
        ? this.fingerprint(projectId, entryId) + (change.noteLength ? ':' + change.noteLength : '')
        : null,
    );
    pruneActivity(this.db);
  }
  checkRequest(request: string) {
    if (this.stmt('SELECT 1 FROM time_requests WHERE digest=?').get(requestDigest(request)))
      throw Error('This request already added time. No additional time was recorded.');
  }
  private available(row: ActivityRow, fingerprints?: Map<string, string>) {
    if (!row.automatic || row.undone) return false;
    // A start and stop can reference the same entry. Only share their current
    // fingerprint within one refresh. Undo reads it again in its transaction.
    const key = row.projectId + ':' + row.entryId;
    let current = fingerprints?.get(key);
    if (current === undefined) {
      current = this.fingerprint(row.projectId, row.entryId);
      fingerprints?.set(key, current);
    }
    if (current !== row.fingerprint?.split(':')[0]) return false;
    // The original fingerprints predate billing. Undo must never discard billing
    // work added later or reopen a stopped timer with a manual override.
    if (row.op === 'create')
      return !this.stmt(
        `SELECT 1 FROM sessions WHERE projectId=?
        UNION ALL SELECT 1 FROM billing_policies WHERE projectId=?
        UNION ALL SELECT 1 FROM billing_reviews WHERE projectId=? LIMIT 1`,
      ).get(row.projectId, row.projectId, row.projectId);
    if (this.stmt('SELECT 1 FROM billing_overrides WHERE entryId=?').get(row.entryId)) return false;
    // Reopening a timer must not overlap later time on its project, or run beside
    // a timer started since the stop: the user never chose to run those together.
    // Separate seeks let SQLite bound each lookup by end time instead of
    // scanning all closed sessions for the project on every timer click.
    if (row.op === 'stop')
      return !this.stmt(
        `SELECT 1 FROM sessions WHERE end IS NULL AND projectId=:project AND id<>:id
           UNION ALL
           SELECT 1 FROM sessions WHERE end IS NULL AND start>=:stop AND id<>:id
           UNION ALL
           SELECT 1 FROM sessions WHERE projectId=:project AND end>:start AND id<>:id LIMIT 1`,
      ).get({ project: row.projectId, id: row.entryId, stop: row.end, start: row.start });
    return row.op === 'add' || row.op === 'start';
  }
  // Resuming retroactively fills the entire gap since the original stop.
  // Check stored history too, including timers reopened by another undo.
  private overlap(row: ActivityRow): Activity['overlap'] {
    if (row.op !== 'stop') return;
    if (this.stmt('SELECT 1 FROM sessions WHERE projectId<>? AND end IS NULL LIMIT 1').get(row.projectId))
      return 'running';
    if (
      this.stmt('SELECT 1 FROM sessions WHERE end>? AND end>start AND projectId<>? LIMIT 1').get(
        row.end,
        row.projectId,
      )
    )
      return 'recorded';
  }
  recent(): Activity[] {
    const rows = this.stmt('SELECT * FROM activity ORDER BY id DESC LIMIT ?').all(
      shown,
    ) as unknown as ActivityRow[];
    const fingerprints = new Map<string, string>();
    return rows.map((row) => {
      const canUndo = this.available(row, fingerprints);
      const overlap = canUndo && this.overlap(row);
      return {
        ...(overlap ? { overlap } : {}),
        id: row.id,
        at: row.at,
        source: row.source,
        op: row.op,
        project: row.project,
        start: row.start,
        end: row.end,
        automatic: !!row.automatic,
        undone: !!row.undone,
        canUndo,
      };
    });
  }
  // Called inside the same write transaction as the checks above.
  undo(id: number, overlap?: Activity['overlap']) {
    const row = this.stmt('SELECT * FROM activity WHERE id=?').get(id) as unknown as ActivityRow | undefined;
    if (!row || !this.available(row)) throw Error('This change can no longer be undone.');
    if (this.overlap(row) !== overlap) throw Error('Review the time overlap before resuming this timer.');
    if (row.op === 'create') this.stmt('DELETE FROM projects WHERE id=?').run(row.projectId);
    else if (row.op === 'stop') {
      // The fingerprint matched, so the added text is still at the end of the note.
      const added = Number(row.fingerprint!.split(':')[1] ?? 0);
      const note = String(this.stmt('SELECT note FROM sessions WHERE id=?').get(row.entryId)!.note);
      this.stmt('UPDATE sessions SET end=NULL,note=? WHERE id=?').run(
        note.slice(0, note.length - added),
        row.entryId,
      );
    } else this.stmt('DELETE FROM sessions WHERE id=?').run(row.entryId);
    this.stmt('UPDATE activity SET undone=1 WHERE id=?').run(id);
  }
}
type ActivityRow = Omit<Activity, 'canUndo' | 'automatic' | 'undone'> & {
  projectId: number;
  entryId: number | null;
  fingerprint: string | null;
  automatic: number;
  undone: number;
};

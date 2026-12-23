import { schema } from './validation';
import { migrate } from './migrations';
import {
  readData,
  readEntries,
  readProfile,
  readProjectList,
  readTimes,
  selectEntries,
  selectTimes,
  sessionFields,
  snapshotRows,
  streamEntries,
} from './rows';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { Connections, requestDigest, type Change } from './connections';
import { EntrySearch, type SearchQuery } from './entry-search';
import {
  changeWeekStart,
  checkBilling,
  checkCurrency,
  readCharges,
  removeLocks,
  restoreBilling,
  saveDefault,
  saveLocks,
  savePolicy,
  saveReview,
  saveZone,
  updatePolicy,
  writesBilling,
  workDigest,
  type ChargeRow,
} from './billing-store';
import { zoneName } from './billing-calendar';
import { planLocks } from './billing-locks';
import { billableHoursMs } from './ledger';
import type { BillingLock } from './billing-model';
import { loadDates } from './billing-report';
import type { ImportPlan } from './transfers';
import { unchanged, type RowChange, type UserChange } from './history-undo';
import {
  type Action,
  type Choice,
  type Data,
  type DataPatch,
  type Entry,
  type ProjectUse,
  type UndoScope,
  addDays,
  appendNote,
  weekStart,
} from './model';
import { RunningTime } from './running-time';
import { span } from './time-format';
import { preview, read, write } from './transaction';

// A project cannot overlap itself. Check its last start before the cutoff
// in the by_time index, preferring a positive duration to a tied instant
// stop. Fetch the session itself only if it crosses the cutoff.
const crossing = `WHERE id IN (
  SELECT (SELECT CASE WHEN end>:until THEN id END FROM sessions
    WHERE projectId=p.id AND start<:until ORDER BY start DESC, end DESC LIMIT 1)
    FROM projects p WHERE EXISTS (SELECT 1 FROM sessions WHERE end>:until)
)`;

const moved = 'Your computer’s clock moved back ';

export class Tracker {
  private db: DatabaseSync;
  readonly connections: Connections;
  private finder?: EntrySearch;
  private statements = new Map<string, StatementSync>();
  private readonly running: RunningTime;
  // Set when the last commit had to work around a clock that was set back.
  clockNotice?: string;
  constructor(
    file: string,
    private clock: () => number = Date.now,
    steady: () => number = clock === Date.now ? () => performance.now() : clock,
  ) {
    this.running = new RunningTime(steady);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout=2000');
      // A plain fsync on a Mac leaves recent commits in the drive's own cache,
      // where a power cut can lose or reorder them.
      if (process.platform === 'darwin') this.db.exec('PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON;');
      migrate(this.db, file);
      this.connections = new Connections(this.db, (sql) => this.stmt(sql));
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private stmt(sql: string) {
    let cached = this.statements.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.statements.set(sql, cached);
    }
    return cached;
  }
  close() {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }
  projects() {
    return readProjectList(this.db);
  }
  snapshot(): Data {
    return Tracker.readData(this.db);
  }
  // Read metadata, session rows and any opening balances at a single revision.
  readTransaction<T>(work: () => T) {
    return read(this.db, work);
  }
  readSnapshot<T>(consume: (rows: ReturnType<typeof snapshotRows>) => T) {
    return this.readTransaction(() => consume(snapshotRows(this.db)));
  }
  readExport(consume: (rows: { projects: Data['projects']; entries: Iterable<Entry> }) => void) {
    this.readTransaction(() => {
      const projects = this.projects();
      const entries = streamEntries(
        this.stmt(`SELECT ${sessionFields} FROM sessions ORDER BY start DESC,id DESC`),
      );
      consume({ projects, entries });
    });
  }
  current(): Data {
    const data = Tracker.readData(this.db, this.currentSince());
    this.running.observe(
      data.entries.filter((e) => e.end === null),
      this.clock(),
    );
    return data;
  }
  // Reports and budget meters need times and overrides, never notes.
  // Automatic backup checks read their checksum from the full snapshot.
  reportData(since: number): Data {
    const { data } = readProfile(this.db);
    // The ledger sorts charges itself. Read the two disjoint end-time ranges directly.
    const entries = readTimes(
      this.stmt(`${selectTimes} WHERE end IS NULL UNION ALL ${selectTimes} WHERE end>=:since`),
      { since },
    );
    return { ...data, entries, since };
  }
  currentSince() {
    return addDays(weekStart(this.clock()), -7);
  }
  version() {
    return this.stmt('PRAGMA data_version').get()!.data_version;
  }
  // Recent and still-running sessions are already in the live state. Only
  // fetch the remaining sessions intersecting the requested local week.
  // Reports in another billing time zone reach into the days around a week.
  history(day: number, since: number, sundayStart = false, margin = 0): Entry[] {
    if (!Number.isSafeInteger(day) || Math.abs(day) > 8.63e15) throw Error('Invalid date');
    const start = weekStart(day, sundayStart);
    const first = addDays(start, -margin),
      until = addDays(start, 7 + margin);
    return readEntries(
      this.stmt(
        `${selectEntries} WHERE end>=:first AND end<=:until AND end<:since AND start<:until
       UNION ALL
       ${selectEntries} ${crossing} AND end<:since
       ORDER BY start DESC,id DESC`,
      ),
      { first, until, since },
    );
  }
  static readData = readData;
  writeSnapshot(file: string) {
    // Include committed WAL pages without copying the live database or its sidecars.
    this.db.prepare('VACUUM INTO ?').run(file);
  }
  append(plan: ImportPlan) {
    write(this.db, () => {
      const project = this.db.prepare(
        'INSERT INTO projects(name,color,icon,pinned,archived,position) VALUES(?,?,?,?,?,(SELECT COALESCE(MAX(position)+1,0) FROM projects))',
      );
      for (const p of plan.projects) project.run(p.name, p.color, p.icon, +p.pinned, +p.archived);
      const entry = this.db.prepare(
        'INSERT INTO sessions(projectId,start,end,note) VALUES((SELECT id FROM projects WHERE name=?),?,?,?)',
      );
      for (const e of plan.entries) entry.run(e.project, e.start, e.end, e.note);
    });
  }
  replace(
    data: Omit<Data, 'entries'> & { entries: Iterable<Entry>; charges?: Iterable<ChargeRow> },
    at: number,
    resume: boolean,
  ) {
    // Rebuild rows under our own schema. Never install schema, triggers or access grants from a backup.
    write(this.db, () => {
      this.db.exec(
        "DELETE FROM sessions; DELETE FROM projects; DELETE FROM preferences WHERE key<>'reminder'; DELETE FROM clients; DELETE FROM activity; DELETE FROM time_requests;",
      );
      const project = this.db.prepare(
        'INSERT INTO projects(id,name,color,icon,pinned,archived,position) VALUES(?,?,?,?,?,?,?)',
      );
      // Older backups have no order. Keep the order they showed: pinned first, then by ID.
      const fallback = new Map(
        [...data.projects]
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.id - b.id)
          .map((p, i) => [p.id, i]),
      );
      for (const p of data.projects)
        project.run(p.id, p.name, p.color, p.icon, +p.pinned, +p.archived, p.position ?? fallback.get(p.id)!);
      const session = this.db.prepare('INSERT INTO sessions(id,projectId,start,end,note) VALUES(?,?,?,?,?)');
      const override = this.db.prepare('INSERT INTO billing_overrides(entryId,minutes) VALUES(?,?)');
      for (const e of data.entries) {
        session.run(e.id, e.projectId, e.start, e.end ?? (resume ? null : Math.max(at, e.start)), e.note);
        if (e.billableMinutes !== undefined) override.run(e.id, e.billableMinutes);
      }
      const pref = this.db.prepare('INSERT INTO preferences(key,value) VALUES(?,?)');
      pref.run('seconds', +data.settings.seconds);
      pref.run('shortcuts', +data.settings.shortcuts);
      pref.run('sundayStart', +data.settings.sundayStart);
      restoreBilling(this.db, data);
      // Confirm that the replacement can be loaded before committing. The
      // main process reloads this same live window after the worker replies.
      this.current();
    });
  }
  apply(input: Action) {
    this.commit(input);
    return this.snapshot();
  }
  search(query: SearchQuery) {
    this.finder ??= new EntrySearch(this.db, (sql) => this.stmt(sql));
    return this.finder.find(query, this.projects());
  }
  // What deleting a project would remove, beyond its settings.
  projectUse(projectId: number): ProjectUse {
    const locks = this.stmt('SELECT id FROM billing_locks WHERE projectId=?').all(projectId);
    const charges = this.billedCharges(locks.map(({ id }) => Number(id)));
    return {
      entries: this.hasEntries(projectId),
      billed: locks.length,
      billedMs: charges.reduce((ms, charge) => ms + billableHoursMs(charge), 0),
    };
  }
  private hasEntries(projectId: number) {
    return !!this.stmt('SELECT 1 FROM sessions WHERE projectId=? LIMIT 1').get(projectId);
  }
  entry(id: number) {
    return readEntries(this.stmt(selectEntries + ' WHERE id=:id'), { id }).at(0);
  }
  entriesBetween(
    from: number,
    until: number,
    options?: {
      omitNotes: boolean;
      prior?: { through: number; starts: ReadonlyMap<number, number>; visibleOnly: boolean };
    },
  ) {
    const select = options?.omitNotes ? selectTimes : selectEntries;
    const read = options?.omitNotes ? readTimes : readEntries;
    const prior = options?.omitNotes ? options.prior : undefined;
    // Read the whole chart, plus one indexed range for each project whose
    // budget extends further back. A single statement sees one SQLite snapshot.
    // Open timers and sessions crossing the boundary already belong to the chart.
    const window = `${select} WHERE end IS NULL AND start<:until
       UNION ALL
       ${select} WHERE end>:from AND end<=:until AND start<:until
       UNION ALL
       ${select} ${crossing}`;
    // Week and month charts include unused allowances. A day or a CSV
    // only needs balances for projects with sessions in that view.
    const chart = prior?.visibleOnly ? `WITH chart AS MATERIALIZED (${window}) SELECT * FROM chart` : window;
    const earlier = prior
      ? `
       UNION ALL
       SELECT s.id, s.projectId, s.start, s.end, '' AS note, o.minutes AS billableMinutes
       FROM json_each(:starts) ranges CROSS JOIN sessions s
       LEFT JOIN billing_overrides o ON o.entryId=s.id
       WHERE s.projectId=CAST(ranges.key AS INTEGER) AND s.end>ranges.value AND s.end<=:from
       ${prior.visibleOnly ? 'AND CAST(ranges.key AS INTEGER) IN (SELECT projectId FROM chart)' : ''}`
      : '';
    return read(
      this.stmt(chart + earlier),
      prior
        ? { from: prior.through, until, starts: JSON.stringify(Object.fromEntries(prior.starts)) }
        : { from, until },
    );
  }
  // Tracked allowances only need elapsed time. Sum the intersecting
  // completed intervals without returning individual rows to the worker.
  // At most one earlier start can overlap the left boundary, so start the
  // covering index scan at the preceding timestamp (including tied starts).
  trackedUsage(starts: ReadonlyMap<number, number>, until: number) {
    // Decode each range once. Reading json_each.value inside the sum
    // repeats the conversion for every session in the project's history.
    const rows = this.stmt(
      `
      WITH ranges(id, since) AS MATERIALIZED (
        SELECT CAST(key AS INTEGER), value FROM json_each(:starts)
      )
      SELECT r.id AS projectId,
        (SELECT COALESCE(SUM(MIN(end, :until)-MAX(start, r.since)), 0) FROM sessions
         WHERE projectId=r.id AND end>r.since AND start<:until
           AND start>=COALESCE((SELECT start FROM sessions WHERE projectId=r.id
             AND start<r.since ORDER BY start DESC LIMIT 1), r.since)) AS used
      FROM ranges r
    `,
    ).all({ starts: JSON.stringify(Object.fromEntries(starts)), until });
    return new Map(rows.map((r) => [Number(r.projectId), Number(r.used)]));
  }
  // Times and manual minutes of one project, for checking billed work.
  projectTimes(projectId: number, from: number, until: number) {
    return readTimes(
      this.stmt(`${selectTimes} WHERE projectId=:projectId AND start<:until AND (end IS NULL OR end>:from)`),
      { projectId, from, until },
    );
  }
  workDigest({ projectId, from, until }: Pick<BillingLock, 'projectId' | 'from' | 'until'>) {
    return workDigest(this.projectTimes(projectId, from, until), from, until);
  }
  billedCharges(ids: number[]) {
    return readCharges((sql) => this.stmt(sql), ids);
  }
  editBounds(projectId: number, entryId: number, start: number, end: number) {
    // Check an open timer separately so by_time supplies the ordering
    // of closed sessions, including instant stops at the same start.
    // Only the last start before the lower bound can cross it. Include
    // all ties there, then seek forward to the first matching session.
    const row = this.stmt(
      `
      SELECT CASE WHEN EXISTS(
        SELECT 1 FROM sessions INDEXED BY one_running
        WHERE projectId=:projectId AND id<>:entryId AND end IS NULL AND start<:end
      ) THEN :max ELSE COALESCE((
        SELECT end FROM sessions
        WHERE projectId=:projectId AND id<>:entryId AND start<:end
        ORDER BY start DESC, end DESC LIMIT 1
      ),0) END AS earliest,
      COALESCE((
        SELECT start FROM sessions
        WHERE projectId=:projectId AND id<>:entryId AND (end>:start OR end IS NULL)
          AND start>=COALESCE((SELECT MAX(start) FROM sessions
            WHERE projectId=:projectId AND start<:start),:start)
        ORDER BY start LIMIT 1
      ),:max) AS latest
    `,
    ).get({ projectId, entryId, start, end, max: 8640000000000000 })!;
    return { earliest: Number(row.earliest), latest: Number(row.latest) };
  }
  claimBudgetAlerts(keys: string[]): string[] {
    if (!keys.length) return [];
    const claim = this.stmt('INSERT OR IGNORE INTO budget_alerts(digest) VALUES(?)');
    return write(this.db, () => keys.filter((key) => claim.run(requestDigest(key)).changes));
  }
  // Unlike report windows this range includes both endpoints, so reimporting
  // an instant stop still finds it. Only the predecessor can cross its start.
  importEntries(project: number, first: number, last: number) {
    return streamEntries(
      this.stmt(
        `SELECT ${sessionFields} FROM sessions WHERE id=COALESCE(
          (SELECT id FROM sessions INDEXED BY one_running WHERE projectId=:project AND end IS NULL AND start<:first),
          (SELECT id FROM sessions WHERE projectId=:project AND start<:first ORDER BY start DESC, end DESC LIMIT 1)
       ) AND (end IS NULL OR end>=:first)
       UNION ALL
       SELECT ${sessionFields} FROM sessions WHERE projectId=:project AND start BETWEEN :first AND :last
       ORDER BY start, end`,
      ),
      { project, first, last },
    );
  }
  // Check the latest candidate in this project. A running timer takes
  // precedence over an instant stop with the same start, even on edits.
  overlaps(project: number, from: number, until: number, id = 0) {
    return !!this.stmt(
      `SELECT 1 FROM (
         SELECT end FROM sessions WHERE projectId=:project AND id<>:id AND start<:until
         ORDER BY start DESC, end DESC NULLS FIRST LIMIT 1
       ) WHERE end IS NULL OR end>:from`,
    ).get({ project, from, until, id });
  }
  // Does the same work as the action and rolls it back, so the counts shown for
  // confirmation cannot disagree with what the confirmed action will do.
  previewUndo(scope: UndoScope) {
    return preview(this.db, () => this.connections.undoSince(scope));
  }
  overlapsOthers(project: number, from: number, until: number) {
    return this.entriesBetween(from, until, { omitNotes: true }).some(
      (e) => e.projectId !== project && e.start < until && (e.end ?? Infinity) > from,
    );
  }
  // Which of these entries have a note. The notes stay in the database.
  noted(ids: number[]) {
    const rows = this.stmt(
      "SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND note<>''",
    ).all(JSON.stringify(ids));
    return new Set(rows.map((row) => Number(row.id)));
  }
  notes(ids: number[]) {
    const rows = this.stmt(
      "SELECT id, note FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND note<>''",
    ).all(JSON.stringify(ids));
    return new Map(rows.map((row) => [Number(row.id), String(row.note)]));
  }
  // Collects each changed time entry in rows when the caller wants to undo it.
  commit(input: Action, change?: Change, rows: RowChange[] = []): DataPatch | undefined {
    let projectId: number | undefined, entry: Entry | undefined;
    const a = schema.parse(input),
      t = this.clock();
    const changed: Entry[] = [];
    let patch: DataPatch | undefined;
    // A new week start can add to the dated history that weekly budgets use.
    let weeksChanged = false;
    const run = (sql: string, ...args: (number | string | null)[]) => this.stmt(sql).run(...args);
    const get = (sql: string, ...args: (number | string | null)[]) => this.stmt(sql).get(...args);
    const project = (id: number) => {
      const p = get('SELECT * FROM projects WHERE id=?', id);
      if (!p) throw Error('This project no longer exists.');
      return p;
    };
    const validateName = (name: string, id: number = 0) => {
      if (get('SELECT id FROM projects WHERE name=? AND id<>?', name, id))
        throw Error('This project name is already in use. Check archived projects too.');
    };
    const end = (id?: number) => {
      const notes = new Map('notes' in a ? a.notes?.map((row) => [row.id, row.note]) : []);
      const where = 'WHERE end IS NULL' + (id === undefined ? '' : ' AND projectId=:id');
      const open = readEntries(
        this.stmt(`SELECT ${sessionFields} FROM sessions ${where}`),
        id === undefined ? {} : { id },
      );
      for (const before of open) {
        const [after] = readEntries(
          this.stmt(
            `UPDATE sessions SET start=:start,end=:t,note=:note WHERE id=:id RETURNING ${sessionFields}`,
          ),
          { start: this.stopStart(before, t), t, note: notes.get(before.id) ?? before.note, id: before.id },
        );
        changed.push(after);
        // Keep the recorded start, which may differ if the clock was set back.
        rows.push({ before, after });
      }
    };
    const start = (id: number, mode?: Choice, note?: string) => {
      if (project(id).archived) throw Error('Restore this project before starting a timer.');
      if (get('SELECT id FROM sessions WHERE projectId=? AND end IS NULL', id)) {
        if (note !== undefined) throw Error('This project already has a running timer.');
        return;
      }
      if (get('SELECT id FROM sessions WHERE end IS NULL')) {
        if (!mode) throw Error('Another project is still running. Choose whether to switch or run both.');
        if (mode === 'switch') end();
      }
      if (get('SELECT id FROM sessions WHERE projectId=? AND end>?', id, t))
        throw Error('Check the system clock before starting this timer.');
      const [started] = readEntries(
        this.stmt(
          `INSERT INTO sessions(projectId,start,note) VALUES(:id,:t,:note) RETURNING ${sessionFields}`,
        ),
        { id, t, note: note ?? '' },
      );
      changed.push(started);
      rows.push({ before: null, after: started });
    };
    this.clockNotice = undefined;
    write(this.db, () => {
      switch (a.kind) {
        case 'create': {
          validateName(a.name);
          const row = run(
            'INSERT INTO projects(name,color,icon,pinned,position) VALUES(?,?,?,?,(SELECT COALESCE(MAX(position)+1,0) FROM projects))',
            a.name,
            a.color,
            a.icon,
            +!!a.pinned,
          );
          projectId = Number(row.lastInsertRowid);
          if (a.billing) {
            checkCurrency(this.db, a.billing);
            savePolicy(this.db, projectId, a.billing);
          }
          if (a.start) start(projectId, a.mode);
          break;
        }
        case 'update': {
          // Appearance changes leave the unique name index untouched. Without a pin
          // value, keep the stored one for older backups and CSV exports.
          const old = project(a.id);
          const pinned = a.pinned === undefined ? Number(old.pinned) : +a.pinned;
          if (old.name === a.name) {
            run('UPDATE projects SET color=?,icon=?,pinned=? WHERE id=?', a.color, a.icon, pinned, a.id);
          } else {
            validateName(a.name, a.id);
            run(
              'UPDATE projects SET name=?,color=?,icon=?,pinned=? WHERE id=?',
              a.name,
              a.color,
              a.icon,
              pinned,
              a.id,
            );
          }
          if (a.billing) {
            checkCurrency(this.db, a.billing, a.id);
            updatePolicy(this.db, a.id, a.billing, t);
          }
          break;
        }
        case 'archive':
          project(a.id);
          if (a.archived && get('SELECT id FROM sessions WHERE projectId=? AND end IS NULL', a.id))
            throw Error('Stop this timer before archiving the project.');
          if (a.archived) run('UPDATE projects SET archived=1 WHERE id=?', a.id);
          // A restored project returns at the bottom of the list.
          else
            run(
              'UPDATE projects SET archived=0, position=(SELECT MAX(position)+1 FROM projects) WHERE id=?',
              a.id,
            );
          break;
        case 'deleteProject':
          project(a.id);
          if (this.hasEntries(a.id))
            throw Error('This project has time entries. Archive it instead to keep its history.');
          // Billing rules, reviews and billed work go with the project. Assistant activity keeps the name it recorded.
          run('DELETE FROM projects WHERE id=?', a.id);
          break;
        case 'reorder': {
          // Accept only the complete active list, so a stale window cannot hide a project.
          const active = this.db
            .prepare('SELECT id FROM projects WHERE archived=0')
            .all()
            .map((row) => Number(row.id));
          const ids = new Set(a.ids);
          if (ids.size !== a.ids.length || ids.size !== active.length || active.some((id) => !ids.has(id)))
            throw Error('Your projects changed. Try moving the project again.');
          const move = this.stmt('UPDATE projects SET position=? WHERE id=?');
          a.ids.forEach((id, i) => move.run(i, id));
          break;
        }
        case 'start':
          start(a.id, a.mode, a.note);
          break;
        case 'stop':
          project(a.id);
          if (a.note) {
            const open = get('SELECT id,note FROM sessions WHERE projectId=? AND end IS NULL', a.id);
            if (!open) throw Error('This timer is no longer running.');
            const current = String(open.note);
            const next = appendNote(current, a.note);
            run('UPDATE sessions SET note=? WHERE id=?', next, open.id as number);
            if (change) change = { ...change, noteLength: next.length - current.length };
          }
          end(a.id);
          break;
        case 'stopAll':
          end();
          break;
        case 'delete': {
          entry = this.entry(a.id);
          if (!run('DELETE FROM sessions WHERE id=? AND end IS NOT NULL', a.id).changes)
            throw Error('Stop the timer before deleting this time entry.');
          rows.push({ before: entry!, after: null });
          break;
        }
        case 'discard': {
          const before = this.entry(a.id);
          if (!run('DELETE FROM sessions WHERE id=? AND end IS NULL', a.id).changes)
            throw Error('This timer is no longer running.');
          rows.push({ before: before!, after: null });
          break;
        }
        case 'away':
          this.away(a, t, rows);
          for (const { after } of rows) changed.push(after!);
          break;
        case 'save': {
          const old = a.id ? this.entry(a.id) : undefined;
          if (a.id && !old) throw Error('Time entry no longer exists.');
          // Save & stop and ordinary Stop both take time from the store.
          // The renderer's clock can be slightly ahead of this process.
          if (a.end === 'now' && old?.end !== null) throw Error('This timer is no longer running.');
          const finish = a.end === 'now' ? t : a.end;
          // A start time chosen in the editor is taken as it is.
          const begin = a.end === 'now' && old?.start === a.start ? this.stopStart(old, t) : a.start;
          if (finish === null && a.billableMinutes != null)
            throw Error('Stop the timer before setting billable time.');
          if (project(a.projectId).archived && old?.projectId !== a.projectId)
            throw Error('Restore that project first.');
          if (begin > t || (finish !== null && finish > t)) throw Error('Times cannot be in the future.');
          if (
            finish !== null &&
            (finish < begin || (finish === begin && !(old && old.start === begin && old.end === finish)))
          )
            throw Error('The end must be after the start.');
          if (finish === null) {
            if (old?.end !== null) throw Error('Use Start to open a timer.');
            if (
              get('SELECT 1 FROM sessions WHERE projectId=? AND end IS NULL AND id<>?', a.projectId, old.id)
            )
              throw Error('That project already has a running timer.');
          }
          if (this.overlaps(a.projectId, begin, finish ?? Number.MAX_SAFE_INTEGER, a.id))
            throw Error('This project already has a time entry during that time.');
          let id = a.id;
          if (id === undefined) {
            const saved = run(
              'INSERT INTO sessions(projectId,start,end,note) VALUES(?,?,?,?)',
              a.projectId,
              begin,
              finish,
              a.note,
            );
            id = Number(saved.lastInsertRowid);
          } else if (old?.projectId === a.projectId && old.start === begin && old.end === finish) {
            // Keep the time indexes untouched on note and billing edits.
            run('UPDATE sessions SET note=? WHERE id=?', a.note, id);
          } else {
            run(
              'UPDATE sessions SET projectId=?,start=?,end=?,note=? WHERE id=?',
              a.projectId,
              begin,
              finish,
              a.note,
              id,
            );
          }
          if (a.billableMinutes === null) run('DELETE FROM billing_overrides WHERE entryId=?', id);
          else if (a.billableMinutes !== undefined)
            run(
              'INSERT OR REPLACE INTO billing_overrides(entryId,minutes) VALUES(?,?)',
              id,
              a.billableMinutes,
            );
          // Read after changing the override so both windows receive the
          // effective value, including zero or a value retained on a note edit.
          entry = this.entry(id)!;
          changed.push(entry);
          rows.push({ before: old ?? null, after: entry });
          break;
        }
        case 'connect':
        case 'disconnect':
        case 'permission':
          this.connections.manage(a);
          break;
        case 'undoAutomatic':
          this.connections.undo(a.id, a.overlap);
          break;
        case 'undoSince': {
          const { add, timers, running, create } = this.connections.undoSince(a);
          if (!(add + timers + running + create)) throw Error('There is nothing left to undo.');
          break;
        }
        case 'disconnectAll':
          this.db.exec('DELETE FROM clients');
          break;
        case 'settings':
          if (a.key === 'sundayStart') weeksChanged = changeWeekStart(this.db, a.value, t);
          run('INSERT OR REPLACE INTO preferences(key,value) VALUES(?,?)', a.key, +a.value);
          break;
        case 'reminder':
          if (a.minutes) run("INSERT OR REPLACE INTO preferences(key,value) VALUES('reminder',?)", a.minutes);
          else run("DELETE FROM preferences WHERE key='reminder'");
          break;
        case 'rounding':
          saveDefault(this.db, a);
          break;
        case 'hideAmounts':
          if (a.value) run("INSERT OR REPLACE INTO preferences(key,value) VALUES('hideAmounts',1)");
          else run("DELETE FROM preferences WHERE key='hideAmounts'");
          break;
        case 'reviewBilling':
          project(a.projectId);
          if (a.decision === null)
            run('DELETE FROM billing_reviews WHERE projectId=? AND key=?', a.projectId, a.key);
          else saveReview(this.db, { ...a, decision: a.decision });
          break;
        case 'billingZone':
          saveZone(this.db, zoneName(a.zone)!);
          break;
        case 'markBilled': {
          const { data, ...range } = loadDates(this, a, t);
          saveLocks(this.db, planLocks(data, a.projectIds, range, t), t, (lock) => this.workDigest(lock));
          break;
        }
        case 'unmarkBilled':
          removeLocks(this.db, a.ids);
          break;
        case 'undo':
          throw Error('This change can no longer be undone.');
        case 'answer':
          throw Error('There is no active request.');
      }
      // Only publish rows read inside the committing transaction. Undo,
      // restores, billing policy changes and client changes require a snapshot.
      // Project changes can switch between pin-based and custom order, so publish the whole list.
      if (
        a.kind === 'archive' ||
        a.kind === 'reorder' ||
        ((a.kind === 'create' || a.kind === 'update') && !a.billing)
      )
        patch = { changed, projects: readProjectList(this.db) };
      else if (a.kind === 'settings' && !weeksChanged) patch = { changed, setting: a };
      else if (a.kind === 'delete' || a.kind === 'discard') patch = { changed, removed: a.id };
      else if (
        a.kind === 'start' ||
        a.kind === 'stop' ||
        a.kind === 'stopAll' ||
        a.kind === 'save' ||
        a.kind === 'away'
      )
        patch = { changed };
      if (writesBilling(a)) checkBilling(this.db);
      if (change) {
        entry ??= changed.at(-1);
        if (!projectId && !entry) throw Error('Nothing changed.');
        this.connections.record(change, t, projectId ?? entry!.projectId, entry);
      }
    });
    this.running.observe(changed, t);
    return patch;
  }
  // The time away ends at the user's return, so later work still counts even if
  // the question was answered later. Runs inside the commit transaction.
  private away(a: Extract<Action, { kind: 'away' }>, now: number, rows: RowChange[]) {
    if (a.from > a.until || a.until > now) throw Error('Check the system clock before changing this time.');
    for (const { id, projectId, start } of a.timers) {
      const before = this.entry(id);
      if (before?.end !== null || before.projectId !== projectId || before.start !== start || start > a.from)
        continue;
      this.checkClock(before, now);
      if (a.choice === 'remove' && start === a.from) {
        // Nothing was tracked before the user left. Move the start instead of
        // leaving an empty entry behind.
        this.stmt('UPDATE sessions SET start=? WHERE id=?').run(a.until, id);
        rows.push({ before, after: this.entry(id)! });
        continue;
      }
      this.stmt('UPDATE sessions SET end=? WHERE id=?').run(a.from, id);
      rows.push({ before, after: this.entry(id)! });
      if (a.choice === 'remove') {
        const next = this.stmt('INSERT INTO sessions(projectId,start,note) VALUES(?,?,?)').run(
          projectId,
          a.until,
          before.note,
        );
        rows.push({ before: null, after: this.entry(Number(next.lastInsertRowid))! });
      }
    }
    if (!rows.length) throw Error('These timers stopped or changed in the meantime.');
  }
  // True while every row is as the change at that time left it and the earlier
  // rows still fit.
  canRevert({ rows, at }: UserChange) {
    const ids = JSON.stringify(rows.map(({ before, after }) => (after ?? before)!.id));
    for (const row of rows) {
      const { before, after } = row;
      if (!unchanged(row, this.entry((after ?? before)!.id))) return false;
      if (!before) continue;
      const project = this.stmt('SELECT archived FROM projects WHERE id=?').get(before.projectId);
      if (!project) return false;
      const { projectId, start, end } = before;
      if (end === null) {
        if (project.archived) return false;
        // Do not resume beside a timer an assistant started since the change.
        // The user never chose to run those together.
        if (
          after?.end !== null &&
          this.stmt(
            `SELECT 1 FROM sessions WHERE end IS NULL AND start>? AND id NOT IN
               (SELECT value FROM json_each(?)) LIMIT 1`,
          ).get(at, ids)
        )
          return false;
      }
      const near = this.stmt(
        `SELECT end FROM sessions WHERE projectId=:projectId AND start<:until AND id NOT IN
           (SELECT value FROM json_each(:ids))
         ORDER BY start DESC, end DESC NULLS FIRST LIMIT 1`,
      ).get({ projectId, until: end ?? Number.MAX_SAFE_INTEGER, ids });
      if (near && (near.end === null || Number(near.end) > start)) return false;
    }
    return true;
  }
  revert(change: UserChange) {
    const { rows } = change;
    write(this.db, () => {
      if (!this.canRevert(change)) throw Error('This change can no longer be undone.');
      // Remove every changed row first. A project can only have one running timer.
      for (const { after } of rows) if (after) this.stmt('DELETE FROM sessions WHERE id=?').run(after.id);
      for (const { before } of rows) {
        if (!before) continue;
        this.stmt('INSERT INTO sessions(id,projectId,start,end,note) VALUES(?,?,?,?,?)').run(
          before.id,
          before.projectId,
          before.start,
          before.end,
          before.note,
        );
        if (before.billableMinutes !== undefined)
          this.stmt('INSERT INTO billing_overrides(entryId,minutes) VALUES(?,?)').run(
            before.id,
            before.billableMinutes,
          );
      }
    });
    this.running.resume(
      rows.flatMap(({ before }) => before ?? []),
      this.clock(),
    );
  }
  private projectName(id: number) {
    return String(this.stmt('SELECT name FROM projects WHERE id=?').get(id)!.name);
  }
  private addNotice(text: string) {
    this.clockNotice = this.clockNotice ? this.clockNotice + ' ' + text : text;
  }
  private warnClock(name: string, lost: number) {
    this.addNotice(`${moved}about ${span(lost)} while “${name}” was running. Check its time entry.`);
  }
  // The clock may have been set back before the user left or while they were
  // away, and only one of those shortened the time that is kept. Leave the
  // recorded start alone and ask the user to check it.
  private checkClock(row: Entry, now: number) {
    const settled = this.running.settle(row, now);
    if (settled.kind === 'uncertain') this.warnClock(this.projectName(row.projectId), settled.lost);
    else if (settled.kind === 'counted' && settled.notable)
      this.warnClock(this.projectName(row.projectId), settled.elapsed - (now - row.start));
  }
  // The start to store for a timer that stops now. It only differs from the
  // recorded one if the clock was set back while the timer ran.
  private stopStart(row: Entry, now: number) {
    const settled = this.running.settle(row, now);
    if (settled.kind === 'normal') return row.start;
    const name = this.projectName(row.projectId);
    if (settled.kind === 'uncertain' && row.start < now) {
      this.warnClock(name, settled.lost);
      return row.start;
    }
    if (settled.kind === 'counted' && (settled.elapsed || !settled.notable)) {
      const start = now - settled.elapsed;
      if (start >= 0 && !this.overlaps(row.projectId, start, now, row.id)) {
        if (settled.notable)
          this.addNotice(
            `${moved}while “${name}” was running. Clockstitch kept the ${span(settled.elapsed)} it counted and moved the start time earlier. Check its time entry.`,
          );
        return start;
      }
    }
    throw Error(
      `${moved}while “${name}” was running, so its time can’t be saved yet. Correct the clock, or edit this time entry, set an earlier start and choose Save & stop.`,
    );
  }
}

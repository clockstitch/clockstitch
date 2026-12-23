import { projectDefaults } from './project-style';
import { entryLimit, schema, toolSchema, undoScopeSchema } from './validation';
import { randomUUID } from 'node:crypto';
import { minute, suggestRange } from './duration';
import { billedDuring, dateKey, monthStart, openToRoutine } from './billing';
import { calendarFor } from './billing-calendar';
import { type LiveMeter, loadMeters, usage } from './budget';
import { approvalMs } from './approval';
import { automaticTotal, type Change } from './connections';
import { longTimers, reminderKey, reminderText, Waiters } from './reminders';
import { Tracker } from './store';
import { describeUndo, type RowChange, type UndoOffer, type UserChange } from './history-undo';
import {
  type State,
  type Source,
  type Client,
  type Activity,
  type Entry,
  type UndoScope,
  addDays,
  appendNote,
  routineLimits,
  type Action,
  type Proposal,
  type Data,
  type DataPatch,
  applyPatch,
  type Tool,
  ordered,
  projectKey,
  dayStart,
  weekStart,
  summary,
} from './model';

// The request key and details identify a retry of the same addition.
type Receipt = { request: string; details: string };
type Pending = {
  request: Proposal;
  clientId: number;
  // What the user was shown or would be deciding about, as of the request.
  basis: string;
  receipt?: Receipt;
  signal: AbortSignal;
  resolve: (result: unknown) => void;
  reject: (e: Error) => void;
  cleanup: () => void;
};
const stale = 'Clockstitch changed while approval was pending. Request again.';
const localDay = (date: string) => {
  const day = Date.parse(date + 'T00:00:00');
  if (day < 0) throw Error('Choose a date from 1970 or later.');
  return day;
};
const iso = (time: number) => new Date(time).toISOString();
const times = ({ start, end }: { start: number; end: number }) => ({
  start: iso(start),
  end: iso(end),
  durationMs: end - start,
});
export class Service {
  private pending: Pending | null = null;
  private revision = 0;
  private connected = new Set<number>();
  private clients: Client[] = [];
  private activity: Activity[] = [];
  private routineHits = new Map<number, number[]>();
  private denied = new Map<number, { count: number; until: number }>();
  private waiters = new Waiters();
  private reminded = new Set<string>();
  private data: Data;
  // Only the user's own last change to time entries. Assistant changes have
  // their own undo, and this one never outlives the process.
  private lastChange?: UserChange & { offer: UndoOffer };
  private changes = 0;
  constructor(
    private store: Tracker,
    private onChange: (s: State, patch?: DataPatch) => void,
    private timeout = approvalMs,
    private transfer?: (op: 'import' | 'export', signal: AbortSignal, clientId: number) => Promise<unknown>,
    private clock: () => number = Date.now,
    private meters: (now: number) => Promise<LiveMeter[] | undefined> = async (now) => loadMeters(store, now),
  ) {
    this.data = store.current();
    this.refreshConnections();
  }
  private refreshConnections() {
    this.clients = this.store.connections.list().map((c) => ({ ...c, connected: this.connected.has(c.id) }));
    this.activity = this.store.connections.recent();
  }
  connectionCode(id: number) {
    if (!Number.isSafeInteger(id)) throw Error('Choose a connected assistant.');
    return this.store.connections.code(id);
  }
  canRequest(clientId?: number) {
    return this.clients.some((c) => c.id === clientId && c.access !== 'read');
  }
  snapshot(): State {
    return {
      ...this.data,
      ...(this.clients.length ? { clients: this.clients } : {}),
      ...(this.activity.length ? { activity: this.activity } : {}),
      revision: this.revision,
      pending: this.pending?.request ?? null,
      ...(this.lastChange ? { undo: this.lastChange.offer } : {}),
    };
  }
  history(day: number, revision: number) {
    if (revision !== this.revision) throw Error('History changed');
    const { since, settings, billing } = this.data;
    const margin = calendarFor(billing?.zone).zoned ? 1 : 0;
    return this.store.history(day, since!, settings.sundayStart, margin);
  }
  // State carries only the newest changes. Read further back on demand.
  activityPage(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > automaticTotal) throw Error('Invalid limit.');
    return this.store.connections.page(limit);
  }
  previewUndo(scope: UndoScope, revision: number) {
    if (this.restoring) throw Error('Restore in progress. Try again shortly.');
    if (revision !== this.revision) throw Error('Activity changed');
    return this.store.previewUndo(undoScopeSchema.parse(scope));
  }
  claimBudgetAlerts(keys: string[]) {
    if (this.restoring) throw Error('Restore in progress.');
    return this.store.claimBudgetAlerts(keys);
  }
  editBounds(projectId: number, entryId: number, start: number, end: number, revision: number) {
    if (revision !== this.revision) throw Error('History changed');
    if (
      ![projectId, entryId, start, end].every(Number.isSafeInteger) ||
      projectId < 1 ||
      entryId < 1 ||
      start < 0 ||
      end < start ||
      end > 8640000000000000
    )
      throw Error('Invalid time entry.');
    return this.store.editBounds(projectId, entryId, start, end);
  }
  projectUse(projectId: number) {
    if (!Number.isSafeInteger(projectId) || projectId < 1) throw Error('Invalid project.');
    return this.store.projectUse(projectId);
  }
  entry(id: number) {
    if (!Number.isSafeInteger(id) || id < 1) throw Error('Invalid time entry.');
    return this.store.entry(id);
  }
  private restoring = false;
  // Questions about time wait until the data they name is back in place.
  get replacing() {
    return this.restoring;
  }
  private lock() {
    if (this.restoring || this.pending)
      throw Error('Finish the pending request. Review the backup again before restoring.');
    this.restoring = true;
  }
  // Another connection restores or imports while this one is locked. It can
  // stop after its commit but before it answers, so ask the database what
  // happened. Returns false if the job failed even though its change was saved.
  async restoreWith(job: (revision: number) => Promise<void>) {
    this.lock();
    try {
      const before = this.store.version();
      try {
        await job(this.revision);
      } catch (error) {
        if (this.store.version() === before) throw error;
        this.replaced();
        return false;
      }
      this.replaced();
      return true;
    } finally {
      this.restoring = false;
    }
  }
  // Replacing a damaged database moves its files, so nothing may hold them open.
  async recoverWith(install: () => Promise<void>, open: () => Tracker) {
    this.lock();
    this.store.close();
    let failure: unknown;
    try {
      await install();
    } catch (error) {
      failure = error;
    }
    // A failed recovery puts the original files back. Stay locked if even
    // those cannot be opened, and report the recovery error with their location.
    try {
      this.store = open();
      this.replaced();
      this.restoring = false;
    } catch (error) {
      throw failure ?? error;
    }
    if (failure) throw failure;
  }
  // Day and week boundaries depend on the time zone of this process.
  refresh() {
    if (!this.restoring) this.reload();
  }
  // Restored rows can reuse the same IDs for other work.
  private replaced() {
    this.lastChange = undefined;
    this.reload();
  }
  private reload() {
    this.data = this.store.current();
    this.publish();
  }
  private notice?: string;
  private apply(action: Action, change?: Change, rows?: RowChange[]) {
    const changes = this.store.commit(action, change, rows);
    this.notice = this.store.clockNotice;
    const patch = this.data.since === this.store.currentSince() ? changes : undefined;
    this.data = patch ? applyPatch(this.data, patch) : this.store.current();
    return { patch, changed: changes?.changed ?? [] };
  }
  private publish(patch?: DataPatch, clientId?: number) {
    // A patch carries no client list. Send a snapshot when a client first connects.
    if (clientId !== undefined && !this.connected.has(clientId)) {
      this.connected.add(clientId);
      patch = undefined;
    }
    this.refreshConnections();
    if (this.lastChange && !this.store.canRevert(this.lastChange)) this.lastChange = undefined;
    if (!this.clients.length) {
      this.connected.clear();
      this.routineHits.clear();
      this.denied.clear();
    }
    this.revision++;
    const notice = this.notice && { notice: this.notice };
    this.notice = undefined;
    this.onChange({ ...this.snapshot(), ...notice }, patch && { ...patch, ...notice });
  }
  private cancel(message: string) {
    const current = this.pending;
    if (!current) return;
    this.pending = null;
    current.cleanup();
    current.reject(Error(message));
  }
  close() {
    this.cancel('Clockstitch closed. No change made.');
    this.store.close();
  }
  private perform(
    request: Proposal,
    automatic: boolean,
    decision: 'allow' | 'switch' | 'parallel',
    signal: AbortSignal,
    clientId: number,
    receipt?: Receipt,
  ): { result: unknown; patch?: DataPatch } {
    const { op, source } = request;
    if (op === 'import' || op === 'export')
      return { result: Promise.resolve().then(() => this.transfer!(op, signal, clientId)) };
    const change = { op, source, automatic, clientId, ...receipt };
    if (request.op === 'create') {
      const count = this.data.projects.length;
      const { patch } = this.apply(
        {
          kind: 'create',
          name: request.name,
          ...projectDefaults(this.data.projects).next(count),
          pinned: false,
          start: false,
        },
        change,
      );
      return { patch, result: { projectId: this.data.projects.at(-1)!.id, created: true, running: false } };
    }
    const id = request.projectId;
    if (request.op === 'add') {
      const { changed, patch } = this.apply(
        {
          kind: 'save',
          projectId: id,
          start: request.start,
          end: request.end,
          note: request.note ?? '',
        },
        change,
      );
      return { patch, result: { projectId: id, entryId: changed[0].id, ...times(request) } };
    }
    if (request.op === 'edit' || request.op === 'delete') {
      const entry = this.store.entry(request.entryId)!;
      const { patch } = this.apply(
        request.op === 'delete'
          ? { kind: 'delete', id: entry.id }
          : {
              kind: 'save',
              id: entry.id,
              projectId: id,
              start: entry.start,
              end: request.end,
              note: request.note ?? entry.note,
            },
        change,
      );
      const result = { entryId: entry.id, projectId: id, changed: true };
      return {
        patch,
        result: request.op === 'delete' ? { ...result, deleted: true } : { ...result, ...times(request) },
      };
    }
    const { patch, changed } = this.apply(
      request.op === 'start'
        ? { kind: 'start', id, mode: decision === 'allow' ? undefined : decision, note: request.note }
        : { kind: 'stop', id, note: request.note },
      change,
    );
    const closed = changed.flatMap(({ id, projectId, start, end }) =>
      end === null ? [] : [{ entryId: id, projectId, ...times({ start, end }) }],
    );
    const warning = this.notice && { warning: this.notice };
    if (op === 'stop')
      return { patch, result: { running: false, switched: false, ...closed[0], ...warning } };
    const started = changed.find((e) => e.end === null)!;
    return {
      patch,
      result: {
        projectId: id,
        running: true,
        switched: decision === 'switch',
        entryId: started.id,
        start: iso(started.start),
        ...(closed.length && {
          stopped: closed.map((e) => ({ ...e, project: this.projectName(e.projectId) })),
        }),
        ...warning,
      },
    };
  }
  private projectName(id: number) {
    return this.data.projects.find((p) => p.id === id)?.name ?? '';
  }
  // Everything the approval shows and everything it would change, read again
  // from the current data. Throws when the change is no longer possible. The
  // user's own unrelated work must not cancel a request, and no answer may
  // apply to something other than what was on screen.
  private basis(r: Proposal) {
    if (r.op === 'import' || r.op === 'export') return '';
    const { projects, entries } = this.data;
    if (r.op === 'create') {
      if (projects.some((p) => projectKey(p.name) === projectKey(r.name)))
        throw Error('This project name is already in use. Check archived projects too.');
      return '';
    }
    const project = projects.find((p) => p.id === r.projectId && !p.archived);
    if (!project) throw Error('Unknown or archived project.');
    const facts: unknown[] = [project.name];
    if (r.op === 'start' || r.op === 'stop') {
      for (const e of entries)
        if (e.end === null && (r.op === 'start' || e.projectId === r.projectId))
          facts.push([
            e.id,
            e.start,
            this.projectName(e.projectId),
            // The approval says whether there is a note to add to.
            ...(r.op === 'stop' && r.note ? [!!e.note, appendNote(e.note, r.note)] : []),
          ]);
      return JSON.stringify(facts);
    }
    let entry: Entry | undefined;
    if (r.op !== 'add') {
      entry = this.store.entry(r.entryId);
      if (!entry) throw Error('Time entry no longer exists.');
      facts.push(entry);
    }
    if (r.op !== 'delete') {
      if (this.store.overlaps(r.projectId, r.start, r.end, entry?.id))
        throw Error('This project already has a time entry during that time.');
      facts.push(this.store.overlapsOthers(r.projectId, r.start, r.end));
    }
    const until = 'previousEnd' in r ? Math.max(r.end, r.previousEnd) : r.end;
    facts.push(billedDuring(this.data.billing, r.projectId, r.start, until));
    return JSON.stringify(facts);
  }
  private stillValid(p: Pending) {
    if (!this.canRequest(p.clientId)) return false;
    try {
      return this.basis(p.request) === p.basis;
    } catch {
      return false;
    }
  }
  // Returns the undo offer for this change, if it has one.
  dispatch(revision: number, input: Action): UndoOffer | undefined {
    if (this.restoring) throw Error('Restore in progress. Try again shortly.');
    if (revision !== this.revision)
      throw Error('Timers or projects changed. Check the current list and try again.');
    const a = schema.parse(input);
    const before = this.lastChange;
    let patch: DataPatch | undefined;
    let clientId: number | undefined;
    if (a.kind === 'answer') {
      const p = this.pending;
      if (!p || p.request.id !== a.request) throw Error('Request is no longer active.');
      if (a.decision === 'disconnect') {
        const id = p.clientId;
        this.cancel('Request denied and assistant disconnected. No change made.');
        if (this.clients.some((c) => c.id === id)) this.apply({ kind: 'disconnect', id });
        this.denied.delete(id);
        this.routineHits.delete(id);
        this.publish();
        return;
      }
      if (a.decision === 'deny' || p.request.expires <= this.clock() || !this.canRequest(p.clientId)) {
        if (a.decision === 'deny' || p.request.expires <= this.clock()) this.recordDenial(p.clientId);
        this.cancel('Request denied or expired. No change made.');
        this.publish();
        return;
      }
      const { op } = p.request;
      const needsChoice = op === 'start' && this.data.entries.some((e) => e.end === null);
      if (needsChoice !== (a.decision !== 'allow')) throw Error('Choose a timer action.');
      // Another process can write to the same database without a new revision here.
      if (!this.stillValid(p)) {
        this.cancel(stale);
        this.publish();
        throw Error('This request is out of date. No change made.');
      }
      const done = this.perform(p.request, false, a.decision, p.signal, p.clientId, p.receipt);
      patch = done.patch;
      clientId = p.clientId;
      this.denied.delete(clientId);
      this.pending = null;
      p.cleanup();
      p.resolve(done.result);
    } else {
      if (a.kind === 'undo') this.undo(a.id);
      else patch = this.applyUser(a);
      this.clients = this.store.connections.list();
      if (this.pending && !this.stillValid(this.pending)) this.cancel(stale);
    }
    this.publish(patch, clientId);
    return this.lastChange === before ? undefined : this.lastChange?.offer;
  }
  private applyUser(action: Exclude<Action, { kind: 'answer' | 'undo' }>) {
    const rows: RowChange[] = [];
    const at = this.clock();
    const { patch } = this.apply(action, undefined, rows);
    // Starting a new project's timer replaces the last change. Undo would have
    // to remove the project too, so it has no offer of its own.
    if (rows.length) {
      const offer = describeUndo(++this.changes, action, rows);
      this.lastChange = offer && { at, rows, offer };
    }
    return patch;
  }
  private undo(id: number) {
    const change = this.lastChange;
    if (change?.offer.id !== id) throw Error('This change can no longer be undone.');
    this.store.revert(change);
    this.lastChange = undefined;
    this.data = this.store.current();
  }
  private recordDenial(clientId: number) {
    const count = (this.denied.get(clientId)?.count ?? 0) + 1;
    const wait = count >= 5 ? Math.min(60_000, 5_000 * 2 ** (count - 5)) : 0;
    this.denied.set(clientId, { count, until: this.clock() + wait });
  }
  private checkRoutineRate(clientId: number, now: number) {
    const hits = (this.routineHits.get(clientId) ?? []).filter((t) => t > now - 60_000);
    if (hits.length >= 60) throw Error('Too many automatic requests. Wait a moment before trying again.');
    hits.push(now);
    this.routineHits.set(clientId, hits);
  }
  private withinLimits(clientId: number, now: number) {
    const used = (ms: number) => this.store.connections.automaticSince(clientId, now - ms);
    return used(60 * minute) < routineLimits.hour && used(24 * 60 * minute) < routineLimits.day;
  }
  private routineAddAllowed(projectId: number, day: number, now: number) {
    const today = dayStart(now);
    if (day < addDays(today, -14)) return false;
    // One date here can touch two dates in the billing time zone.
    return [day, addDays(day, 1) - 1].every((t) => openToRoutine(this.data, projectId, t, now));
  }
  private range(from: string, to: string, days: number) {
    const first = localDay(from);
    const until = addDays(localDay(to), 1);
    if (until <= first) throw Error('The end date must not be before the start date.');
    if (until > addDays(first, days)) throw Error('Choose a range of at most ' + days + ' days.');
    return { from: first, until };
  }
  private listEntries(a: Extract<Tool, { op: 'entries' }>) {
    const { from, until } = this.range(a.from, a.to, 31);
    if (a.id !== undefined && !this.data.projects.some((p) => p.id === a.id)) throw Error('Unknown project.');
    const now = this.clock();
    const limit = a.limit ?? entryLimit.default;
    const found = this.store
      .entriesBetween(from, until, { omitNotes: true })
      .filter((e) => a.id === undefined || e.projectId === a.id)
      .sort((x, y) => y.start - x.start || y.id - x.id);
    const rows = found.slice(0, limit);
    const noted = this.store.noted(rows.map((e) => e.id));
    const projects = new Map(this.data.projects.map((p) => [p.id, p]));
    return {
      from: a.from,
      to: a.to,
      // Archived projects are included, so entries add up to the totals in reports.
      entries: rows.map((e) => ({
        entryId: e.id,
        projectId: e.projectId,
        project: projects.get(e.projectId)!.name,
        archived: projects.get(e.projectId)!.archived,
        date: dateKey(e.start),
        start: iso(e.start),
        end: e.end === null ? null : iso(e.end),
        durationMs: Math.max(0, (e.end ?? now) - e.start),
        running: e.end === null,
        hasNote: noted.has(e.id),
      })),
      truncated: found.length > rows.length,
      omitted: found.length - rows.length,
    };
  }
  // Read totals for a named period or a range of local dates, including both ends.
  private report({ period, from: first, to: last }: Extract<Tool, { op: 'report' }>) {
    const { settings, entries, projects, since } = this.data;
    const now = this.clock();
    let from: number;
    let until = now;
    if (period) {
      if (first || last) throw Error('Choose a period or dates, not both.');
      from =
        period === 'today'
          ? dayStart(now)
          : period === 'week'
            ? weekStart(now, settings.sundayStart)
            : monthStart(now);
    } else {
      if (!first || !last) throw Error('Choose today, week, month or both a from and a to date.');
      from = Date.parse(first + 'T00:00:00');
      const end = addDays(Date.parse(last + 'T00:00:00'), 1);
      if (end <= from) throw Error('The to date must be on or after the from date.');
      if (from < 0 || from > now) throw Error('Choose a from date from 1970 through today.');
      if (end > addDays(from, 366)) throw Error('Choose a range of up to 366 days.');
      until = Math.min(end, now);
    }
    // Recent entries are already in memory. Notes are never read for a report.
    const rows =
      since !== undefined && from < since
        ? this.store.entriesBetween(from, until, { omitNotes: true })
        : entries;
    const s = summary(rows, from, until, now);
    return {
      period: period ?? 'custom',
      from: new Date(from).toISOString(),
      to: new Date(until).toISOString(),
      elapsedMs: s.elapsed,
      projectMs: s.total,
      projects: projects
        .filter((p) => s.totals.has(p.id))
        .map((p) => ({ id: p.id, name: p.name, ms: s.totals.get(p.id) })),
    };
  }
  // Share hours only. Rates, earnings and rounding rules stay in the app.
  private async budgetHours(connection: unknown, signal: AbortSignal) {
    const now = this.clock();
    const meters = await this.meters(now);
    // Access can change while the worker reads.
    if (signal.aborted) throw Error('Client disconnected.');
    this.store.connections.identify(connection);
    if (!meters) throw Error('Hour budgets are unavailable. Try again shortly.');
    const names = new Map(this.data.projects.map((p) => [p.id, p.name]));
    return {
      budgets: meters
        .filter((m) => !m.startPeriod && names.has(m.projectId))
        .map((m) => {
          const { limit, used, remaining, percent } = usage(m, now);
          return {
            projectId: m.projectId,
            name: names.get(m.projectId)!,
            period: m.budget.period,
            // A lifetime budget has no start or end date.
            from: m.budget.period === 'lifetime' ? null : new Date(m.from).toISOString(),
            until: m.budget.period === 'lifetime' ? null : new Date(m.until).toISOString(),
            basis: m.budget.basis,
            limitMs: limit,
            usedMs: used,
            remainingMs: remaining,
            percent,
          };
        }),
    };
  }
  // Each connection hears about a timer once per limit, from its hook or in a reply. Claude Code
  // connections count as one, because the copied hook and the plugin can use different ones.
  private assistantReminder(client: Client, now = this.clock()) {
    const { reminder, projects } = this.data;
    if (!reminder) return;
    const audience = client.assistant === 'claude' ? 'claude-code' : 'assistant ' + client.id;
    const due = new Map(
      longTimers(this.data, now)
        .due.map((e) => [reminderKey(audience, e, reminder), e] as const)
        .filter(([key]) => !this.reminded.has(key)),
    );
    if (!due.size) return;
    const fresh = this.claimBudgetAlerts([...due.keys()]);
    for (const key of due.keys()) this.reminded.add(key);
    if (!fresh.length) return;
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const timers = fresh.map((key) => {
      const { projectId, start } = due.get(key)!;
      return { id: projectId, name: names.get(projectId)!, ms: now - start };
    });
    return reminderText(timers, reminder, client.access);
  }
  // A background hook asks again after each wait. Nothing here marks the assistant as connected.
  private remind(client: Client, { session, armed, helper }: Extract<Tool, { op: 'remind' }>) {
    if (!this.data.reminder) return { done: true };
    const now = this.clock();
    const waiter = this.waiters.check(session, armed, helper, now);
    if (!waiter) return { done: true };
    const message = waiter.latest && this.assistantReminder(client, now);
    if (message) {
      this.waiters.leave(session);
      return { message };
    }
    return { wait: Math.min(waiter.wait, longTimers(this.data, now).next) };
  }
  async tool(source: Source, input: Tool, signal: AbortSignal, connection?: unknown) {
    const result = await this.answer(source, input, signal, connection);
    if (['ping', 'check', 'remind', 'import', 'export'].includes(input.op) || signal.aborted) return result;
    // No documented way wakes an idle Codex or Gemini CLI session, so tell them on their next request.
    try {
      const reminder = this.assistantReminder(this.store.connections.identify(connection));
      return reminder ? { ...(result as object), reminder } : result;
    } catch {
      // The request already succeeded. Never report it as failed over a reminder.
      return result;
    }
  }
  private async answer(source: Source, input: Tool, signal: AbortSignal, connection?: unknown) {
    if (this.restoring) throw Error('Restore in progress. Try again shortly.');
    const { entries, projects, settings } = this.data;
    if (connection === undefined)
      throw Error(
        'Connect an assistant in Clockstitch Settings → Integrations and copy the new ' +
          (source === 'Local MCP' ? 'MCP configuration.' : 'setup instructions.'),
      );
    const client = this.store.connections.identify(connection);
    const a = toolSchema.parse(input);
    if (signal.aborted) throw Error('Client disconnected.');
    // A local self-test proves the helper can reach this profile, not that its assistant has used it.
    if (a.op === 'ping') return { ok: true };
    if (a.op === 'remind') return this.remind(client, a);
    if (
      !this.connected.has(client.id) &&
      ['check', 'projects', 'status', 'report', 'budgets', 'entries'].includes(a.op)
    ) {
      this.publish(undefined, client.id);
    }
    if (a.op === 'check') {
      const now = this.clock();
      return {
        connected: true,
        access: client.access,
        today: dateKey(now),
        yesterday: dateKey(addDays(dayStart(now), -1)),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        weekStart: settings.sundayStart ? 'sunday' : 'monday',
      };
    }
    if (a.op === 'projects') {
      const running = new Set(entries.filter((e) => e.end === null).map((e) => e.projectId));
      return { projects: ordered(projects).map(({ id, name }) => ({ id, name, running: running.has(id) })) };
    }
    if (a.op === 'status') {
      const active = entries.filter((e) => e.end === null);
      if (!active.length) return { running: [] };
      const names = new Map(projects.map((p) => [p.id, p.name]));
      return {
        running: active.map((e) => ({
          id: e.projectId,
          name: names.get(e.projectId)!,
          since: new Date(e.start).toISOString(),
        })),
      };
    }
    if (a.op === 'report') return this.report(a);
    if (a.op === 'budgets') return this.budgetHours(connection, signal);
    if (a.op === 'entries') return this.listEntries(a);
    if (!this.canRequest(client.id)) throw Error('Change requests are disabled in Clockstitch.');
    if (this.pending) throw Error('Another request is waiting for approval.');
    const base = { id: randomUUID(), source: client.name, expires: this.clock() + this.timeout };
    let request: Proposal;
    let receipt: Receipt | undefined;
    let routine = false;
    if (a.op === 'edit' || a.op === 'delete') {
      const e = this.store.entry(a.entryId);
      if (!e || e.end === null || !projects.some((p) => p.id === e.projectId && !p.archived))
        throw Error('Choose a completed time entry on an active project.');
      const end = a.op === 'edit' && a.minutes !== undefined ? e.start + a.minutes * minute : e.end;
      if (end > this.clock()) throw Error('Times cannot be in the future.');
      if (a.op === 'edit' && this.store.overlaps(e.projectId, e.start, end, e.id))
        throw Error('This project already has a time entry during that time.');
      request = {
        ...base,
        op: a.op,
        projectId: e.projectId,
        entryId: e.id,
        start: e.start,
        end,
        previousEnd: e.end,
        ...(a.op === 'edit' &&
          end !== e.end && { overlap: this.store.overlapsOthers(e.projectId, e.start, end) }),
        ...(a.op === 'edit' &&
          a.note !== undefined && { note: a.note, replacesNote: !!e.note && e.note !== a.note }),
      };
    } else if (a.op === 'start' || a.op === 'stop' || a.op === 'add') {
      const project = projects.find((p) => p.id === a.id && !p.archived);
      if (!project) throw Error('Unknown or archived project.');
      if (a.op === 'add') {
        receipt = {
          request: String(client.id) + '/' + a.requestId,
          details: JSON.stringify([a.id, a.date, a.minutes, a.note ?? '']),
        };
        const recorded = this.store.connections.checkRequest(receipt.request, receipt.details);
        if (recorded !== undefined) {
          // Report the entry as it is now, in case the user has adjusted it since.
          const e = this.store.entry(recorded)!;
          return {
            projectId: e.projectId,
            entryId: e.id,
            ...times({ start: e.start, end: e.end! }),
            alreadyRecorded: true,
          };
        }
        const day = Date.parse(a.date + 'T00:00:00');
        const now = this.clock();
        if (day < 0 || day > now) throw Error('Choose a date from 1970 through today.');
        const entries = this.store.entriesBetween(day, addDays(day, 1));
        const range = suggestRange(entries, a.id, day, now, a.minutes * minute);
        if (!range) throw Error('No free interval for this project on that date.');
        const overlap = entries.some((e) => e.start < range.end && (e.end ?? Infinity) > range.start);
        request = { ...base, op: 'add', projectId: a.id, ...range, overlap, ...(a.note && { note: a.note }) };
        routine = !overlap && this.routineAddAllowed(a.id, day, now);
      } else {
        const active = entries.filter((e) => e.end === null);
        const current = active.find((e) => e.projectId === a.id);
        const running = !!current;
        if (running === (a.op === 'start'))
          return {
            projectId: a.id,
            running,
            unchanged: true,
            ...(current && { entryId: current.id, start: iso(current.start) }),
            // Never change the note of a timer that somebody else started or stopped.
            ...(a.note && { noteSaved: false }),
          };
        if (current) appendNote(current.note, a.note ?? '');
        request = { ...base, op: a.op, projectId: a.id, ...(a.note && { note: a.note }) };
        routine = a.op === 'stop' || active.length === 0;
      }
    } else if (a.op === 'create') {
      if (projects.some((p) => projectKey(p.name) === projectKey(a.name)))
        throw Error('This project name is already in use. Check archived projects too.');
      request = { ...base, ...a };
      routine = true;
    } else {
      if (!this.transfer) throw Error('File transfer is unavailable.');
      request = { ...base, ...a };
    }
    if (routine && client.access === 'routine') {
      this.checkRoutineRate(client.id, this.clock());
      if (this.withinLimits(client.id, this.clock())) {
        const { result, patch } = this.perform(request, true, 'allow', signal, client.id, receipt);
        this.publish(patch, client.id);
        return result;
      }
      request.limited = true;
    }
    const wait = this.denied.get(client.id);
    if (wait && wait.until > this.clock())
      throw Error('Recent requests were denied or abandoned. Wait a moment before asking again.');
    const basis = this.basis(request);
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (this.pending?.request !== request) return;
        // Each request can notify the user, so giving up on one counts towards
        // the same cooldown as a denial. Approving a request clears it.
        this.recordDenial(client.id);
        this.cancel(
          signal.aborted ? 'Client disconnected. No change made.' : 'Request expired. No change made.',
        );
        this.publish();
      };
      const timer = setTimeout(abort, this.timeout);
      signal.addEventListener('abort', abort, { once: true });
      this.pending = {
        request,
        clientId: client.id,
        basis,
        receipt,
        signal,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
        },
      };
      this.publish();
    });
  }
}

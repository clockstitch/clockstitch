import type { Action, ResumeOverlap } from './validation';
export type { Action, Tool } from './validation';
import type { BillingQuery, BillingReport } from './billing-report';
import type { AlertDelivery, AlertPermission, BudgetUpdate } from './budget';
import type { BillingData, ReportExport } from './billing-model';
import type { DeviceSettings } from './device-settings';
import type { SearchPage, SearchQuery } from './entry-search';
import type { UndoOffer } from './history-undo';
export type { DeviceSettings } from './device-settings';
export type { UndoOffer } from './history-undo';

export type Project = {
  id: number;
  name: string;
  color: number;
  icon: number;
  // Kept for older backups and CSV files. Position sets the list order.
  pinned: boolean;
  archived: boolean;
  // Absent only in backups written before projects could be reordered.
  position?: number;
};
export type Entry = {
  id: number;
  projectId: number;
  start: number;
  end: number | null;
  note: string;
  billableMinutes?: number;
};
export type Settings = {
  seconds: boolean;
  sundayStart: boolean;
  shortcuts: boolean;
};
export type Data = {
  projects: Project[];
  entries: Entry[];
  settings: Settings;
  // Minutes a timer can run before Clockstitch asks about it. Absent while reminders are off.
  reminder?: number;
  since?: number;
  billing?: BillingData;
};
export type ClientAccess = 'read' | 'ask' | 'routine';
export const assistants = {
  grok: 'Grok Bot',
  claude: 'Claude Code',
  claudeDesktop: 'Claude Desktop',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  vscode: 'VS Code',
  other: 'Other assistant',
} as const;
export type Assistant = keyof typeof assistants;
export type Client = {
  id: number;
  name: string;
  assistant?: Assistant;
  access: ClientAccess;
  connected?: boolean;
};
// Automatic changes per connection. Past either limit Clockstitch asks again.
export const routineLimits = { hour: 100, day: 300 } as const;
export type Activity = {
  overlap?: ResumeOverlap;
  // Missing on changes recorded before connections were tracked by ID.
  clientId?: number | null;
  id: number;
  at: number;
  source: string;
  op: 'start' | 'stop' | 'create' | 'add' | 'edit' | 'delete';
  project: string;
  start: number | null;
  end: number | null;
  automatic: boolean;
  undone: boolean;
  canUndo: boolean;
};
export type ActivityPage = { rows: Activity[]; more: boolean };
// The changes one assistant made automatically since a point in time.
export type UndoScope = { source: string; client: number | null; since: number };
export type UndoPlan = {
  add: number;
  // A start and its stop, undone together by removing the entry.
  timers: number;
  // Timers that are still running and would lose their time.
  running: number;
  create: number;
  // Timers the assistant stopped but did not start. Resuming them would count
  // all time since, so that stays a separate decision.
  stopped: number;
  changed: number;
};
export type Source = 'Local MCP' | 'Desktop helper';
export type Proposal = {
  id: string;
  source: string;
  expires: number;
  // Asked only because the connection used up its automatic changes.
  limited?: boolean;
} & (
  | { op: 'start'; projectId: number; note?: string }
  | { op: 'stop'; projectId: number; note?: string }
  | { op: 'create'; name: string }
  | { op: 'add'; projectId: number; start: number; end: number; overlap: boolean; note?: string }
  | {
      op: 'edit' | 'delete';
      projectId: number;
      entryId: number;
      start: number;
      end: number;
      previousEnd: number;
      overlap?: boolean;
      note?: string;
      // Says that a note is there, never what it contains.
      replacesNote?: boolean;
    }
  | { op: 'import' }
  | { op: 'export' }
);
export type State = Data & {
  revision: number;
  pending: Proposal | null;
  clients?: Client[];
  activity?: Activity[];
  // The user's last change to time entries, while it can still be undone.
  undo?: UndoOffer;
  // Something the user should check about the latest change.
  notice?: string;
};
export type DataPatch = {
  changed: Entry[];
  removed?: number;
  // A reorder replaces every project's position at once.
  projects?: Project[];
  setting?: Extract<Action, { kind: 'settings' }>;
  // Something the user should check about this change.
  notice?: string;
};
export type StateUpdate = State | (Pick<State, 'revision' | 'pending' | 'activity' | 'undo'> & DataPatch);

// Preserve the live window and the same newest-first order as SQLite. A
// saved entry can move into or out of the window when its dates change.
function mergeEntries({ entries, since }: Data, { changed, removed }: DataPatch) {
  if (removed !== undefined) return entries.filter((e) => e.id !== removed);
  if (!changed.length) return entries;
  if (changed.length === 1) {
    const row = changed[0];
    const index = entries.findIndex((e) => e.id === row.id);
    if (row.end !== null && since !== undefined && row.end < since)
      return index < 0 ? entries : entries.toSpliced(index, 1);
    if (index >= 0 && entries[index].start === row.start) return entries.with(index, row);
    const rest = index < 0 ? entries : entries.toSpliced(index, 1);
    const at = rest.findIndex((e) => e.start < row.start || (e.start === row.start && e.id < row.id));
    return rest.toSpliced(at < 0 ? rest.length : at, 0, row);
  }
  // A switch or Stop all can close several timers in one transaction. Removing
  // time away can end one of them before the live window.
  const ids = new Set(changed.map((e) => e.id));
  const live = changed.filter((e) => e.end === null || since === undefined || e.end >= since);
  return [...live, ...entries.filter((e) => !ids.has(e.id))].sort((a, b) => b.start - a.start || b.id - a.id);
}
// Reuse unchanged project objects so memoized rows skip rendering.
function keepUnchanged(old: Project[], next: Project[]) {
  const byId = new Map(old.map((p) => [p.id, p]));
  const same = (a: Project, b: Project) =>
    (Object.keys(a) as (keyof Project)[]).every((k) => a[k] === b[k]) &&
    Object.keys(a).length === Object.keys(b).length;
  return next.map((p) => {
    const prior = byId.get(p.id);
    return prior && same(prior, p) ? prior : p;
  });
}
export function applyPatch<T extends Data>(data: T, patch: DataPatch): T {
  const { setting } = patch;
  return {
    ...data,
    entries: mergeEntries(data, patch),
    projects: patch.projects ? keepUnchanged(data.projects, patch.projects) : data.projects,
    settings: setting ? { ...data.settings, [setting.key]: setting.value } : data.settings,
  };
}
export function receiveUpdate(state: State, update: StateUpdate): State | undefined {
  if (update.revision <= state.revision) return state;
  if (!('changed' in update)) return update;
  if (update.revision !== state.revision + 1) return undefined;
  const { revision, pending, undo } = update;
  const next: State = {
    ...applyPatch(state, update),
    revision,
    pending,
    ...(update.activity ? { activity: update.activity } : {}),
  };
  if (undo) next.undo = undo;
  else delete next.undo;
  return next;
}
export type Theme = 'system' | 'light' | 'dark';
export type Setup = {
  existingProfile?: boolean;
  login?: boolean;
  installed?: boolean;
  moveToApplications?: boolean;
  theme: Theme;
  // Values at launch. The renderer keeps the current ones in ui.device.
  device: DeviceSettings;
  path: string;
};
export type BackupKind = 'auto' | 'manual' | 'safety' | 'import' | 'upgrade';
export type BackupItem = { file: string; created: number; kind: BackupKind; size: number };
export type CopyStatus = { folder: string; cleanup: boolean; copiedAt?: number; warning: string };
export type BackupStatus = {
  items: BackupItem[];
  warning: string;
  destination?: CopyStatus;
  // SQLite reported damage in the live database.
  damaged?: boolean;
};
export type RestorePreview = {
  token: string;
  created: number;
  projects: number;
  sessions: number;
  running: string[];
  revision: number;
};
export type BackupTask =
  | { kind: 'list' | 'create' | 'folder' | 'browse' | 'chooseDestination' | 'stopCopies' }
  | { kind: 'preview' | 'delete'; file: string }
  | { kind: 'restore'; token: string; resume: boolean };
export type BackupReply = {
  transfer?: TransferCounts;
  status?: BackupStatus;
  preview?: RestorePreview;
  error?: string;
  restored?: boolean;
  // The live database is damaged, so restoring has to replace its files.
  damaged?: boolean;
  notice?: string;
};
export type ShortcutStatus = { keys: string | null; active: boolean; error?: string };
export type TransferCounts = { projects: number; sessions: number; skipped: number };
export type TransferResult = { counts?: TransferCounts; error?: string; canceled?: boolean };
export type UpdateStatus = {
  current: string;
  latest?: string;
  manualDownload?: boolean;
  restartFailed?: boolean;
  error?: string;
  notice?: string;
  progress?: number;
  stage:
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'withdrawn'
    | 'downloading'
    | 'ready'
    | 'installing'
    | 'restarting'
    | 'error';
};
// Opened the other app, showed the file in its folder, or neither.
export type InstallResult = 'opened' | 'folder' | 'failed';
type HistoryReply = Entry[] | { blocks: string[] };

export function unpackWeek(reply: HistoryReply) {
  if (Array.isArray(reply)) return reply;
  const entries: Entry[] = [];
  for (const block of reply.blocks) entries.push(...(JSON.parse(block) as Entry[]));
  return entries;
}

// Billed periods can remain after their entries are deleted.
export type ProjectUse = { entries: boolean; billed: number; billedMs: number };
export type Bridge = {
  billingReport: (query: BillingQuery, revision: number) => Promise<BillingReport>;
  billingCsv: (query: ReportExport, revision: number) => Promise<TransferResult>;
  budgets: () => Promise<BudgetUpdate | undefined>;
  checkAlertPermission: () => Promise<AlertPermission>;
  openNotificationSettings: () => Promise<boolean>;
  testBudgetAlert: () => Promise<AlertDelivery>;
  onBudgets: (listener: (update: BudgetUpdate) => void) => () => void;
  updates: (op: 'status' | 'check' | 'download' | 'install' | 'releases') => Promise<UpdateStatus>;
  onUpdate: (listener: (status: UpdateStatus) => void) => () => void;
  transfer: (op: 'import' | 'export') => Promise<TransferResult>;
  get: {
    (): Promise<State>;
    (knownRevision: number): Promise<State | undefined>;
  };
  history: {
    (day: number, revision: number): Promise<Entry[]>;
    (day: number, revision: number, format: 'blocks'): Promise<HistoryReply>;
  };
  editBounds: (
    projectId: number,
    entryId: number,
    start: number,
    end: number,
    revision: number,
  ) => Promise<{ earliest: number; latest: number }>;
  // Undefined when a newer search or a change to the data replaced this one.
  search: (query: SearchQuery, revision: number) => Promise<SearchPage | undefined>;
  projectUse: (projectId: number) => Promise<ProjectUse>;
  // The current row, or undefined after it was deleted.
  entry: (id: number) => Promise<Entry | undefined>;
  setup: () => Promise<Setup>;
  openDataFolder: () => Promise<boolean>;
  copyDiagnostics: () => Promise<void>;
  setLogin: (enabled: boolean) => Promise<boolean>;
  moveToApplications: () => Promise<boolean>;
  setTheme: (theme: Theme) => Promise<void>;
  setDevice: (patch: Partial<DeviceSettings>) => Promise<DeviceSettings>;
  // Read the global shortcut, or change it. Null turns it off.
  miniShortcut: (keys?: string | null) => Promise<ShortcutStatus>;
  onDevice: (listener: (device: DeviceSettings) => void) => () => void;
  checkHelper: (client: number) => Promise<void>;
  backup: (task: BackupTask) => Promise<BackupReply>;
  onBackup: (listener: (status: BackupStatus) => void) => () => void;
  activity: (limit: number) => Promise<ActivityPage>;
  previewUndo: (scope: UndoScope, revision: number) => Promise<UndoPlan>;
  installAssistant: (client: number) => Promise<InstallResult>;
  dispatch: (revision: number, action: Action) => Promise<{ error?: string; undo?: UndoOffer }>;
  subscribe: (listener: (update: StateUpdate) => void) => () => void;
  show: (view: string) => void;
  onShow: (listener: (view: string) => void) => () => void;
  copy: (key: 'mcp' | 'helper' | 'prompt' | 'skill' | 'hook' | 'plugin', client: number) => Promise<void>;
  hide: () => void;
  quit: () => void;
};
export type StartAction = Extract<Action, { kind: 'create' | 'start' }>;
export type Choice = 'parallel' | 'switch';
// Match SQLite ASCII NOCASE folding for project name uniqueness.
export function projectKey(name: string) {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
// Strip control, bidi/format and Unicode line-separator characters from plain-text labels.
export function sanitizeLabel(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}
// Text from an assistant becomes one plain line, the same as a project name.
export function sanitizeNote(text: string) {
  return sanitizeLabel(text.replace(/\p{Cs}/gu, ''));
}
// Profiles and backups from before drag-and-drop order fall back to pins, then creation order.
export function ordered(projects: Project[]) {
  return projects
    .filter((p) => !p.archived)
    .sort(
      (a, b) => (a.position ?? 0) - (b.position ?? 0) || Number(b.pinned) - Number(a.pinned) || a.id - b.id,
    );
}
// A timer can already have a note. Keep it and add the new text below.
export function appendNote(current: string, added: string) {
  const note = current && added ? current + '\n' + added : current || added;
  if (note.length > 500)
    throw Error(
      'This timer’s note has no room for that text. Use a shorter note. The timer is still running.',
    );
  return note;
}
export function dayStart(t: number) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
export function addDays(t: number, n: number) {
  const d = new Date(t);
  const midnight = t === dayStart(t);
  d.setDate(d.getDate() + n);
  return midnight ? dayStart(d.getTime()) : d.getTime();
}
export function weekStart(t: number, sundayStart = false) {
  const weekday = new Date(t).getDay();
  return dayStart(addDays(t, -(sundayStart ? weekday : (weekday + 6) % 7)));
}
export function summary(entries: Entry[], from: number, to: number, now: number) {
  const totals = new Map<number, number>();
  const counts = new Map<number, number>();
  let elapsed = 0,
    total = 0,
    edge = from;
  for (const e of entries
    .filter((e) => e.start < to && (e.end ?? now) > from)
    .sort((a, b) => a.start - b.start)) {
    const left = Math.max(from, e.start),
      right = Math.min(to, e.end ?? now);
    if (right <= left) continue;
    const span = right - left;
    total += span;
    elapsed += Math.max(0, right - Math.max(edge, left));
    edge = Math.max(edge, right);
    totals.set(e.projectId, (totals.get(e.projectId) ?? 0) + span);
    counts.set(e.projectId, (counts.get(e.projectId) ?? 0) + 1);
  }
  return { total, elapsed, totals, counts };
}

// Wall time, individual timers and cumulative totals can roll over at different moments.
// Each project has at most one running entry. Concurrent project hours advance faster.
export function nextMinuteDelay(entries: Entry[], from: number, now: number) {
  const untilMinute = (value: number, rate = 1) => Math.ceil((60000 - (value % 60000)) / rate);
  const data = summary(entries, from, now, now);
  let delay = untilMinute(now);
  let count = 0;
  for (const e of entries) {
    if (e.end !== null) continue;
    const start = Math.max(e.start, from);
    if (start >= now) {
      // Let a new timer contribute to the summary as soon as it has positive duration.
      delay = Math.min(delay, start - now + 1);
      continue;
    }
    count++;
    // This open entry has positive duration in the same window used by summary().
    delay = Math.min(delay, untilMinute(now - start), untilMinute(data.totals.get(e.projectId)!));
  }
  if (count) delay = Math.min(delay, untilMinute(data.elapsed), untilMinute(data.total, count));
  if (count > 1) delay = Math.min(delay, untilMinute(data.total - data.elapsed, count - 1));
  return delay;
}

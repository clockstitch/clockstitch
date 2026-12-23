import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { dateKey, hasBillableProject, monthStart, type ReportPeriod } from '../billing';
import { calendarFor } from '../billing-calendar';
import type { BudgetUpdate } from '../budget';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { CircleArrowUp, RotateCw, TriangleAlert } from 'lucide-react';
import {
  addDays,
  dayStart,
  weekStart,
  type Entry,
  ordered,
  type Action,
  type Setup,
  type State,
  type StateUpdate,
  type UpdateStatus,
  receiveUpdate,
  type Project,
  type StartAction,
  type Theme,
  type UndoOffer,
} from '../model';
import { Toasts, changeMessage, undoneMessage, useToasts } from './Toasts';
import { closeUnusedDrafts, pruneDrafts, settleDrafts, withDrafts } from './note-drafts';
import {
  type Page,
  type UI,
  type Editor,
  type Search,
  pages,
  destinations,
  Brand,
  icons,
  api,
  compact,
  loadWeek,
  useClock,
  useRowAction,
  running,
  live,
} from './shared';
import { setClockPreference } from './clock';
import { SearchEntries } from './Search';
import { Timers } from './Timers';
import { BudgetNotice, useBudgets, useReportLoader } from './Billing';
import { Day, History, Reports, Projects, Settings } from './Views';
import { useReportScope } from './ReportOptions';
import { Bot } from './Integrations';
import { Highlights, useHighlights } from './Highlights';
import { ConfirmStart, EditorDialog, RequestDialog } from './Dialogs';

function useBackupIndicator() {
  const [backupWarning, setBackupWarning] = useState('');
  const [backupConfigured, setBackupConfigured] = useState(false);
  useEffect(() => {
    if (compact) return;
    let pending = true;
    const off = api.onBackup((status) => {
      pending = false;
      setBackupWarning(status.warning || status.destination?.warning || '');
      setBackupConfigured(!!status.destination?.folder);
    });
    void api
      .backup({ kind: 'list' })
      .then((reply) => {
        if (pending) {
          setBackupWarning(reply.status?.warning || reply.status?.destination?.warning || reply.error || '');
          setBackupConfigured(!!reply.status?.destination?.folder);
        }
      })
      .catch(() => {
        if (pending) setBackupWarning('Check backups');
      });
    return () => {
      pending = false;
      off();
    };
  }, []);
  return { backupWarning, backupConfigured };
}
const pageIcons = new Map(Object.entries(pages).map(([key, [, Icon]]) => [key, <Icon />]));
const Navigation = memo(function Navigation({
  page,
  go,
  count,
  highlights,
  backupWarning,
}: Pick<UI, 'page' | 'go'> & { count: number; highlights: boolean; backupWarning: string }) {
  const current = page === 'day' ? 'history' : page === 'bot' || page === 'highlights' ? 'settings' : page;
  function link(page: Page) {
    const [label] = pages[page];
    const selected = current === page;
    const unread = page === 'settings' && highlights && !backupWarning;
    const description = unread
      ? 'New release highlights'
      : page === 'settings'
        ? backupWarning
        : page === 'timers' && count
          ? count + ' running'
          : '';
    return (
      <button
        key={page}
        title={description ? label + ' · ' + description : label}
        aria-label={page === 'settings' ? label : undefined}
        aria-description={description || undefined}
        aria-current={selected ? 'page' : undefined}
        className={'navitem' + (selected ? ' chosen' : '')}
        onClick={() => go(page)}
      >
        {page === 'settings' && backupWarning ? <TriangleAlert className="danger" /> : pageIcons.get(page)}
        <span>{label}</span>
        {unread && <i className="news-dot" aria-hidden="true" />}
        {page === 'timers' && count > 0 && (
          <b className="badge active-count" aria-hidden="true">
            {count}
          </b>
        )}
      </button>
    );
  }
  return (
    <header className="navigation">
      <Brand />
      <nav className="appnav" aria-label="Clockstitch">
        {link('timers')}
        {destinations.map(link)}
      </nav>
    </header>
  );
});
function UpdateBanner({ update, busy }: { update: UpdateStatus; busy: boolean }) {
  const { latest, stage, error } = update;
  const failed = stage === 'error';
  const label =
    stage === 'checking'
      ? 'Checking…'
      : stage === 'installing'
        ? 'Installing…'
        : stage === 'restarting'
          ? 'Restarting…'
          : stage === 'downloading'
            ? 'Downloading…'
            : stage === 'available'
              ? 'Download update'
              : stage === 'ready'
                ? 'Restart to update'
                : latest
                  ? 'Retry update'
                  : 'Check for updates';
  return (
    <section className="update-banner" aria-label="Clockstitch update">
      {failed ? <TriangleAlert /> : <CircleArrowUp />}
      <div role="status">
        <strong>
          {failed
            ? 'Update unsuccessful.'
            : stage === 'checking'
              ? 'Checking for updates.'
              : busy
                ? 'Updating Clockstitch to ' + latest + '.'
                : stage === 'downloading'
                  ? 'Downloading Clockstitch ' + latest + '.'
                  : 'Clockstitch ' + latest + (stage === 'available' ? ' is available.' : ' is ready.')}
        </strong>{' '}
        <span>
          {error ??
            (stage === 'available' || stage === 'downloading'
              ? 'You can keep working while it downloads.'
              : latest
                ? 'Timers keep running while the app restarts.'
                : '')}
        </span>
      </div>
      <button
        className="primary"
        disabled={busy || stage === 'checking' || stage === 'downloading'}
        onClick={() => void api.updates(stage === 'ready' ? 'install' : latest ? 'download' : 'check')}
      >
        {stage === 'ready' && <RotateCw />}
        {label}
      </button>
    </section>
  );
}
type SessionEditor = Extract<Editor, { kind: 'session' }>;
// Compare an open editor with the current row. Its own save is handled by send().
function refreshEditor(editor: SessionEditor, row: Entry | null): SessionEditor {
  const { entry, latest } = editor;
  if (!row) return latest === null ? editor : { ...editor, latest: null };
  // The note is all that a stopped timer's dialog can still change.
  if (editor.externallyStopped || (entry.end === null && row.end !== null))
    return { ...editor, entry: row, latest: undefined, externallyStopped: row.end !== null };
  const same =
    row.end === entry.end &&
    row.start === entry.start &&
    row.projectId === entry.projectId &&
    row.note === entry.note &&
    row.billableMinutes === entry.billableMinutes;
  if (same) return latest === undefined ? editor : { ...editor, latest: undefined };
  return { ...editor, latest: row };
}
const screens = {
  timers: Timers,
  history: History,
  day: Day,
  reports: Reports,
  projects: Projects,
  settings: Settings,
  highlights: Highlights,
  bot: Bot,
};
function App({ initial, setup }: { initial: State; setup: Setup }) {
  const [state, setState] = useState(initial);
  const [theme, setTheme] = useState(setup.theme);
  const [device, setDevice] = useState(setup.device);
  useEffect(() => api.onDevice(setDevice), []);
  setClockPreference(device.clock);
  const [update, setUpdate] = useState<UpdateStatus>();
  // Keep the banner through a re-check after an expired offer or failed restart,
  // so the check's progress and any error stay where the user clicked.
  const [updateBannerVisible, setUpdateBannerVisible] = useState(false);
  // An automatic download stays out of the way. One the user chose keeps its banner.
  const chosenDownload = useRef(false);
  function receive(value: UpdateStatus) {
    setUpdate(value);
    if (value.stage === 'available') chosenDownload.current = true;
    else if (!['checking', 'downloading', 'error'].includes(value.stage)) chosenDownload.current = false;
    const chosen = chosenDownload.current;
    setUpdateBannerVisible(
      (shown) =>
        value.stage === 'available' ||
        value.stage === 'ready' ||
        value.stage === 'installing' ||
        value.stage === 'restarting' ||
        (!!value.manualDownload && value.stage !== 'withdrawn') ||
        (shown &&
          (value.stage === 'checking' ||
            value.stage === 'error' ||
            (chosen && value.stage === 'downloading'))),
    );
  }
  const updating = update?.stage === 'installing' || update?.stage === 'restarting';
  useEffect(() => {
    if (compact) return;
    let received = false;
    const off = api.onUpdate((value) => {
      received = true;
      receive(value);
    });
    void api.updates('status').then((value) => {
      if (!received) receive(value);
    });
    return off;
  }, []);
  const [page, setPage] = useState<Page>('timers');
  const { backupWarning, backupConfigured } = useBackupIndicator();
  const highlights = useHighlights(setup.existingProfile, page);
  const [login, setLogin] = useState(!!setup.login);
  const [csv, setCsv] = useState({ busy: false, failed: false, message: '' });
  const [preferencesVisit, visitPreferences] = useState(0);
  const [selectedPeriod, setPeriod] = useState<ReportPeriod>();
  const period = selectedPeriod ?? (state.billing?.policies.length ? 'month' : 'day');
  const weekly = period === 'week';
  const [picked, setPast] = useState<number | null>(null);
  const [search, setSearch] = useState<Search>();
  const { sundayStart } = state.settings;
  // Reports show billing dates, which can be a day ahead of or behind this computer.
  const calendar = calendarFor(state.billing?.zone);
  const dateOn = (t: number) =>
    page === 'reports' && calendar.zoned ? calendar.toLocal(calendar.dayStart(t)) : dayStart(t);
  const past = picked !== null && picked < dateOn(Date.now()) ? picked : null;
  const reportScope = useReportScope(state.projects, dateOn(Date.now()));
  const customDates = page === 'reports' && period === 'custom';
  const visibleClock =
    page !== 'settings' &&
    page !== 'highlights' &&
    page !== 'bot' &&
    (customDates
      ? reportScope.custom.to >= dateKey(dateOn(Date.now()))
      : !past ||
        (page === 'reports' &&
          weekly &&
          weekStart(past, sundayStart) === weekStart(dateOn(Date.now()), sundayStart)) ||
        (page === 'reports' && period === 'month' && monthStart(past) === monthStart(dateOn(Date.now()))) ||
        page === 'projects');
  const now = useClock(state, visibleClock, page === 'reports' && weekly),
    today = dateOn(now);
  // Effective terms can only change with the billing date.
  const billingDay = calendar.dayStart(now);
  const billingEnabled = useMemo(() => hasBillableProject(state, billingDay), [state, billingDay]);
  const date = past ?? today;
  const week = weekStart(date, sundayStart);
  const since = state.since ?? -Infinity;
  const needsHistory =
    (calendar.zoned && page === 'reports' ? addDays(week, -1) : week) < since &&
    (page === 'reports' ? period === 'day' || weekly : page === 'day' || page === 'history');
  type HistoryWeek = { week: number; revision: number; entries: Entry[]; failed?: boolean };
  const [history, setHistory] = useState<HistoryWeek[]>([]);
  const revision = state.revision;
  const selected = needsHistory ? history.find((h) => h.week === week) : undefined;
  const currentHistory = selected?.revision === revision;
  const loaded = currentHistory && !selected?.failed;
  useEffect(() => {
    if (!needsHistory || loaded) return;
    let active = true;
    // Keep a few neighboring weeks for back-and-forth navigation. Only
    // successful reads from the same revision may satisfy a later request.
    function remember(result: HistoryWeek) {
      if (!active) return;
      setHistory((previous) =>
        [
          result,
          ...previous.filter((h) => !h.failed && h.week !== week && h.revision === result.revision),
        ].slice(0, 3),
      );
    }
    void loadWeek(week, revision)
      .then((result) => remember({ week, ...result }))
      .catch(() => remember({ week, revision, entries: [], failed: true }));
    return () => {
      active = false;
    };
  }, [week, revision, needsHistory, loaded]);
  const projectIds = useMemo(() => new Set(state.projects.map((p) => p.id)), [state.projects]);
  const displayed = useMemo(
    () =>
      selected && !selected.failed
        ? {
            ...state,
            entries: [
              ...state.entries,
              ...selected.entries.filter((e) => projectIds.has(e.projectId) && (e.end ?? Infinity) < since),
            ].sort((a, b) => b.start - a.start || b.id - a.id),
          }
        : state,
    [state, selected, projectIds, since],
  );
  const [editor, setEditor] = useState<Editor | null>(null);
  const [conflict, setConflict] = useState<{ action: StartAction; name: string; revision: number } | null>(
    null,
  );
  const [error, setError] = useState('');
  const toasts = useToasts();
  const { show: notify, clear: clearMessage, fail, warn } = toasts;
  const [budgetAlerts, setBudgetAlerts] = useState<BudgetUpdate['alerts']>([]);
  const budgets = useBudgets(state, now, (alerts) => setBudgetAlerts((old) => [...old, ...alerts]), page);
  const loadReport = useReportLoader(state, dayStart(now));
  const [deleted, setDeleted] = useState<{ id: number; count: number }>();
  const undoable = state.undo;
  // The open entry while its own editor saves. Its new values aren't news.
  const saving = useRef<number | null>(null);
  const [failures, setFailures] = useState(0);
  const submitting = useRef<{ revision: number; kind: Action['kind'] } | null>(null);
  useEffect(() => {
    let current = initial;
    const update = (message: StateUpdate) => {
      // This stays beside the confirmation, which may offer to undo the change.
      if (message.notice) {
        warn(message.notice);
      }
      const next = receiveUpdate(current, message);
      if (!next) {
        // A window that missed an event needs a fresh snapshot before applying more changes.
        void api.get().then(update);
      } else if (next !== current) {
        pruneDrafts(current, next, !('changed' in message));
        current = next;
        // A full snapshot can replace the whole database, including the
        // meaning of existing project and entry IDs.
        if (!('changed' in message)) setHistory([]);
        // Apply timer and project changes immediately so another click sees
        // the committed revision while the acknowledgement is in flight.
        const pending = submitting.current;
        if (
          'changed' in message &&
          pending?.revision === next.revision - 1 &&
          (pending.kind === 'start' ||
            pending.kind === 'stop' ||
            pending.kind === 'stopAll' ||
            pending.kind === 'update' ||
            pending.kind === 'discard')
        ) {
          flushSync(() => setState(next));
        } else setState(next);
      }
    };
    const off = api.subscribe(update);
    // Close the startup race without transferring the same history twice.
    void api.get(initial.revision).then((next) => {
      if (next) update(next);
    });
    return off;
  }, [initial, warn]);
  useEffect(() => {
    // A connector asking for permission must not discard an unsaved form.
    setEditor((current) => {
      if (
        current?.kind === 'stopAll' ||
        current?.kind === 'delete' ||
        current?.kind === 'archive' ||
        current?.kind === 'deleteProject'
      )
        return null;
      return current;
    });
    setConflict((old) => (old?.revision === state.revision ? old : null));
    setError('');
  }, [state.revision, selected]);
  const openEntry = editor?.kind === 'session' ? editor.entry.id : undefined;
  const findRow = useEffectEvent((id: number) => displayed.entries.find((e) => e.id === id));
  const waiting = needsHistory && (!currentHistory || !!selected?.failed);
  useEffect(() => {
    // Keep the editor open when its entry changes elsewhere, and say so there.
    if (openEntry === undefined || saving.current === openEntry) return;
    if (waiting) return;
    let active = true;
    const receive = (row: Entry | null) => {
      if (active)
        setEditor((current) =>
          current?.kind === 'session' && current.entry.id === openEntry
            ? refreshEditor(current, row)
            : current,
        );
    };
    const row = findRow(openEntry);
    if (row) receive(row);
    // It was deleted, or moved to a week that isn't loaded.
    else void api.entry(openEntry).then((row) => receive(row ?? null), console.error);
    return () => {
      active = false;
    };
  }, [state.revision, selected, openEntry, failures, waiting]);
  // The away question is answered in a native dialog, so no action here reports it.
  const reported = useRef(initial.undo?.id);
  const reportAway = useEffectEvent((offer: UndoOffer) => notify(changeMessage(offer, state), offer));
  useEffect(() => {
    if (!undoable || undoable.id === reported.current) return;
    reported.current = undoable.id;
    if (!compact && (undoable.kind === 'removeAway' || undoable.kind === 'stopAway')) reportAway(undoable);
  }, [undoable]);
  const open = useCallback(
    (value: Editor) => {
      setError('');
      clearMessage();
      setEditor(value);
    },
    [clearMessage],
  );
  useEffect(() => {
    const off = api.onShow((view) => {
      if (updating || document.querySelector('dialog[open]')) return;
      if (/^edit:\d+$/.test(view)) {
        const project = state.projects.find((p) => p.id === Number(view.slice(5)));
        if (project) open({ kind: 'project', project });
        return;
      }
      if (view === 'shortcuts') {
        open({ kind: 'shortcuts' });
        return;
      }
      if (view === 'add' && state.projects.some((p) => !p.archived)) {
        const entries = page === 'history' || page === 'day';
        open({ kind: 'add', date: (entries && past) || dayStart(Date.now()) });
        return;
      }
      if (view === 'search') {
        setPage('history');
        setSearch((previous) => ({ text: '', ...previous, focus: (previous?.focus ?? 0) + 1 }));
        clearMessage();
        return;
      }
      setSearch(undefined);
      if (view === 'new' || view === 'add') {
        setPage('timers');
        setEditor({ kind: 'project' });
      } else if (Object.hasOwn(pages, view)) {
        if (view === 'settings' || view === 'highlights') visitPreferences((n) => n + 1);
        setPage(view as Page);
        setEditor(null);
      }
      setPast(null);
      setConflict(null);
      setError('');
    });
    function hide() {
      if (compact) {
        setEditor(null);
        setConflict(null);
      }
    }
    window.addEventListener('blur', hide);
    return () => {
      off();
      window.removeEventListener('blur', hide);
    };
  }, [state.projects, updating, page, past, open, clearMessage]);
  useEffect(() => closeUnusedDrafts, [page]);
  const focusPage = useEffectEvent(() => {
    // Search places the focus in its own field.
    if (!compact && !search && !document.querySelector('dialog[open]'))
      document.querySelector<HTMLElement>('main h1')?.focus({ preventScroll: true });
  });
  // Only when the page changes. Closing a search leaves the focus alone.
  useEffect(() => focusPage(), [page]);
  const go = useCallback(
    (p: Page) => {
      clearMessage();
      if (p === 'timers' || !['history', 'reports', 'day'].includes(page)) setPast(null);
      if (p === 'settings') visitPreferences((n) => n + 1);
      setPage(p);
      setSearch(undefined);
      if (p === page) document.querySelector('.main')?.scrollTo(0, 0);
    },
    [page, clearMessage],
  );
  function close() {
    setEditor(null);
    setError('');
  }
  async function send(action: Action, revision = state.revision) {
    // Every way to stop a timer here also saves the note being typed for it.
    const a = withDrafts(action, state);
    // The committed state can arrive before the previous IPC call returns.
    // Suppress duplicate clicks only while showing the same revision.
    if (submitting.current?.revision === revision) return false;
    submitting.current = { revision, kind: a.kind };
    const own = editor?.kind === 'session' && a.kind !== 'answer' ? editor.entry.id : null;
    if (own !== null) saving.current = own;
    let saved = false;
    setError('');
    try {
      const r = await api.dispatch(revision, a);
      if (r.error) {
        if (editor) setError(r.error);
        else fail(a.kind, r.error);
        return false;
      }
      saved = true;
      settleDrafts(a);
      toasts.dismiss(a.kind);
      // The committed revision may already have let the user open a new editor.
      if (editor && a.kind !== 'answer') setEditor((current) => (current === editor ? null : current));
      if (a.kind === 'create') {
        go('timers');
        notify(a.start ? 'Project created and timer started' : 'Project created');
      }
      if (a.kind === 'save') {
        if (page === 'day' || page === 'history')
          setPast(dayStart(a.start) === today ? null : dayStart(a.start));
      }
      if (a.kind === 'archive')
        notify(a.archived ? 'Project archived. Time entries kept.' : 'Project restored');
      if (a.kind === 'deleteProject') notify('Project deleted');
      if (a.kind === 'delete') {
        // The list keeps its own notice until the next change to an entry.
        if (r.undo && !search && (page === 'history' || page === 'day'))
          setDeleted({
            id: r.undo.id,
            count: deleted && deleted.id === undoable?.id ? deleted.count + 1 : 1,
          });
        else notify('Time entry deleted', r.undo);
      } else if (r.undo) notify(changeMessage(r.undo, state), r.undo);
      else if (a.kind === 'save') notify('Time entry saved');
      if (a.kind === 'undo' && undoable) {
        toasts.dismiss('clock');
        notify(undoneMessage(undoable));
      }
      if (a.kind === 'markBilled') notify('Marked as billed');
      if (a.kind === 'unmarkBilled') notify('No longer marked as billed');
      if (a.kind === 'create' || a.kind === 'update') {
        const terms = a.billing?.terms;
        // Offered when the next project sets up billing.
        if (terms?.billable && terms.currency !== device.currency)
          void api.setDevice({ currency: terms.currency }).then(setDevice, () => {});
      }
      if (a.kind === 'undoAutomatic') notify('Automatic change undone');
      if (a.kind === 'undoSince') notify('Automatic changes undone');
      if (a.kind === 'answer' && state.pending) {
        const messages = {
          start: 'Timer started',
          stop: 'Timer stopped',
          create: 'Project created',
          add: 'Time added',
          edit: 'Time entry updated',
          delete: 'Time entry deleted',
          import: 'CSV import approved',
          export: 'CSV export approved',
        };
        if (a.decision === 'disconnect') notify('Request denied and assistant disconnected');
        else if (a.decision === 'deny') notify('Request denied');
        else notify(messages[state.pending.op]);
      }
      return true;
    } catch {
      const text = 'Could not save. Please reopen Clockstitch.';
      if (editor) setError(text);
      else fail(a.kind, text);
      return false;
    } finally {
      if (submitting.current?.revision === revision) submitting.current = null;
      if (own !== null && saving.current === own) {
        saving.current = null;
        // Look again for a change that arrived while this save was failing.
        if (!saved) setFailures((n) => n + 1);
      }
    }
  }
  async function act(a: Action) {
    clearMessage();
    if ((a.kind === 'start' || (a.kind === 'create' && a.start)) && running(state).length) {
      if (device.onStart !== 'ask') return send({ ...a, mode: device.onStart });
      setConflict({
        action: a,
        name: a.kind === 'create' ? a.name : state.projects.find((p) => p.id === a.id)!.name,
        revision: state.revision,
      });
      return false;
    } else return send(a);
  }
  const toggle = useRowAction((p: Project) => {
    void act({ kind: live(state, p) ? 'stop' : 'start', id: p.id });
  });
  async function saveTheme(next: Theme) {
    try {
      await api.setTheme(next);
      setTheme(next);
      toasts.dismiss('theme');
    } catch {
      fail('theme', 'Could not save appearance on this computer.');
    }
  }
  const ui: UI = {
    billingEnabled,
    loadReport,
    budgets,
    theme,
    setTheme: (next) => void saveTheme(next),
    device,
    setDevice: async (patch) => {
      try {
        setDevice(await api.setDevice(patch));
        toasts.dismiss('device');
        return true;
      } catch {
        fail('device', 'Could not save this setting on this computer.');
        return false;
      }
    },
    update,
    updateBannerVisible,
    period,
    setPeriod,
    reportScope,
    backupConfigured,
    highlights,
    state: displayed,
    undo:
      deleted && deleted.id === undoable?.id
        ? {
            count: deleted.count,
            restore: () => void send({ kind: 'undo', id: deleted.id }),
            dismiss: () => setDeleted(undefined),
          }
        : undefined,
    historyStatus:
      !needsHistory || loaded ? undefined : selected?.failed ? 'error' : !selected ? 'loading' : 'refreshing',
    now,
    today,
    setup,
    login,
    setLogin,
    csv,
    setCsv,
    page,
    date,
    setDate: (n) => setPast(n === today ? null : n),
    search,
    setSearch: (next) => {
      if (next) setPage('history');
      setSearch(next);
    },
    go,
    open,
    toggle,
    act,
  };
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        updating ||
        e.defaultPrevented ||
        e.repeat ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        editor ||
        conflict ||
        state.pending ||
        document.querySelector('dialog[open]')
      )
        return;
      if (e.key === 'Escape' && compact) {
        api.hide();
        return;
      }
      if (
        !state.settings.shortcuts ||
        !['timers', 'day'].includes(page) ||
        date !== today ||
        !/^[1-9]$/.test(e.key)
      )
        return;
      if ((e.target as HTMLElement)?.matches?.('input,select,textarea')) return;
      const p = ordered(state.projects)[Number(e.key) - 1];
      if (p) {
        e.preventDefault();
        toggle(p);
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [state, page, date, today, editor, conflict, updating, toggle]);
  const Screen = screens[page];
  return (
    <div data-revision={state.revision} className={'td ' + (compact ? 'tray' : 'list')}>
      {icons.definitions}
      {compact ? (
        <Timers ui={ui} />
      ) : (
        <div className="page">
          <Navigation
            page={page}
            go={go}
            count={running(state).length}
            highlights={highlights.unread}
            backupWarning={backupWarning}
          />
          {update && updateBannerVisible && <UpdateBanner update={update} busy={updating} />}
          <BudgetNotice
            alerts={budgetAlerts}
            projects={state.projects}
            go={go}
            dismiss={() => setBudgetAlerts([])}
          />
          <main
            className="main"
            inert={updating}
            key={page === 'settings' || page === 'highlights' ? page + preferencesVisit : page}
          >
            {page === 'history' && search ? <SearchEntries ui={ui} search={search} /> : <Screen ui={ui} />}
          </main>
        </div>
      )}
      {editor && <EditorDialog editor={editor} ui={ui} close={close} error={error} />}
      {conflict && (
        <ConfirmStart
          ui={ui}
          name={conflict.name}
          cancel={() => setConflict(null)}
          choose={(mode, remember) => {
            setConflict(null);
            if (remember) void ui.setDevice({ onStart: mode });
            void send({ ...conflict.action, mode }, conflict.revision);
          }}
        />
      )}
      {!compact && state.pending && <RequestDialog ui={ui} key={state.pending.id} />}
      <Toasts
        toasts={toasts}
        current={undoable}
        undo={(offer) => void send({ kind: 'undo', id: offer.id })}
      />
    </div>
  );
}
export const root = createRoot(document.getElementById('root')!);
// The mini timer only needs the device settings.
async function loadSetup(): Promise<Setup> {
  const setup = await api.setup();
  return compact ? { theme: 'system', device: setup.device, path: '' } : setup;
}
Promise.all([api.get(), loadSetup()])
  .then(([initial, setup]) => root.render(<App initial={initial} setup={setup} />))
  .catch((e) => root.render(<p role="alert">Clockstitch could not open your timers. {e.message}</p>));

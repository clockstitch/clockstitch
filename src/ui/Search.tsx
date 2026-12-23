import { useEffect, useMemo, useRef, useState } from 'react';
import { Search as SearchIcon, X } from 'lucide-react';
import { maxSearchPage, searchPageSize, type SearchPage, type SearchQuery } from '../entry-search';
import { addDays, dayStart, ordered, type Entry } from '../model';
import { StartAgain } from './StartAgain';
import { EntriesHeader, Empty } from './Views';
import {
  api,
  clock,
  dateLabel,
  duration,
  entryTime,
  icons,
  live,
  local,
  Name,
  span,
  useRowAction,
  type Search,
  type UI,
} from './shared';

type Results = { key: string; entries: Entry[]; more: boolean; totals: NonNullable<SearchPage['totals']> };
type Status = 'loading' | 'failed' | undefined;

function useResults(query: Omit<SearchQuery, 'limit' | 'before'> | undefined, revision: number) {
  const filters = query && JSON.stringify(query);
  const [results, setResults] = useState<Results>();
  const [status, setStatus] = useState<Status>();
  const [attempt, setAttempt] = useState(0);
  const key = filters && filters + '@' + revision + '#' + attempt;
  const latest = useRef(key);
  latest.current = key;
  // A change to any timer refreshes the list. Keep as many rows as it had.
  const shown = useRef({ filters, rows: 0 });
  if (shown.current.filters !== filters) shown.current = { filters, rows: 0 };
  if (results?.key === key) shown.current.rows = results?.entries.length ?? 0;
  useEffect(() => {
    if (!key) {
      setResults(undefined);
      setStatus(undefined);
      return;
    }
    let current = true;
    setStatus('loading');
    const limit = Math.min(maxSearchPage, Math.max(searchPageSize, shown.current.rows));
    // Wait for a short pause in typing. The main process also drops old searches.
    const timer = setTimeout(() => {
      api.search({ ...JSON.parse(filters!), limit }, revision).then(
        (page) => {
          // No page means that the data changed. Its new revision searches again.
          if (!current || !page) return;
          setResults({ key, entries: page.entries, more: page.more, totals: page.totals! });
          setStatus(undefined);
        },
        () => current && setStatus('failed'),
      );
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [key, filters, revision]);
  async function more() {
    const last = results?.entries.at(-1);
    if (!results || !last || results.key !== key) return;
    setStatus('loading');
    try {
      const before = { start: last.start, id: last.id };
      const page = await api.search({ ...query!, before, limit: searchPageSize }, revision);
      if (!page || latest.current !== key) return;
      setResults({ ...results, entries: [...results.entries, ...page.entries], more: page.more });
      setStatus(undefined);
    } catch {
      if (latest.current === key) setStatus('failed');
    }
  }
  return { results, status, more, retry: () => setAttempt(attempt + 1) };
}

const dateValue = (day?: number) => (day === undefined ? '' : local(day).slice(0, 10));
function readDate(value: string) {
  const day = Date.parse(value + 'T00:00');
  return day >= 0 ? dayStart(day) : undefined;
}
const names = { from: 'From', to: 'To' };
type Side = keyof typeof names;

export function SearchEntries({ ui, search }: { ui: UI; search: Search }) {
  const { state, now } = ui;
  const { text, from, to } = search;
  const byId = useMemo(() => new Map(state.projects.map((p) => [p.id, p])), [state.projects]);
  // The chosen project can be deleted or replaced by a restore.
  const projectId = byId.has(search.projectId!) ? search.projectId : undefined;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current!.focus({ preventScroll: true });
    input.current!.select();
  }, [search.focus]);
  const set = (change: Partial<Search>) => ui.setSearch({ ...search, ...change });
  // Typing a year passes through years like 0002. Hold such text here and keep
  // searching with the last usable date until the field is left.
  const [typed, setTyped] = useState<Partial<Record<Side, string>>>({});
  const [left, setLeft] = useState<Partial<Record<Side, boolean>>>({});
  const [cleared, setCleared] = useState(0);
  const bad = (['from', 'to'] as const).find((side) => typed[side] !== undefined && left[side]);
  const dateField = (side: Side) => (
    <label key={side + cleared}>
      {names[side]}
      <input
        type="date"
        min="1970-01-01"
        max={dateValue(now)}
        value={typed[side] ?? dateValue(search[side])}
        aria-invalid={bad === side || undefined}
        onChange={(e) => {
          const value = e.target.value;
          const day = readDate(value);
          const usable = !value || day !== undefined;
          setTyped({ ...typed, [side]: usable ? undefined : value });
          setLeft({ ...left, [side]: false });
          if (usable) set({ [side]: day });
        }}
        onBlur={() => setLeft({ ...left, [side]: true })}
      />
    </label>
  );
  function leave() {
    ui.setSearch(undefined);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.open-search')?.focus());
  }
  const reversed = from !== undefined && to !== undefined && from > to;
  const filtered = projectId !== undefined || from !== undefined || to !== undefined;
  const clearable =
    projectId !== undefined || [from, to, typed.from, typed.to].some((value) => value !== undefined);
  const query =
    (text.trim() || filtered) && !reversed && !bad
      ? {
          text: text.trim(),
          projectId,
          from,
          until: to === undefined ? undefined : addDays(to, 1),
        }
      : undefined;
  const { results, status, more, retry } = useResults(query, state.revision);
  const active = useMemo(() => ordered(state.projects), [state.projects]);
  const archived = useMemo(() => state.projects.filter((p) => p.archived), [state.projects]);
  const start = useRowAction(ui.act);
  const entries = results?.entries.filter((e) => byId.has(e.projectId)) ?? [];
  const days: { day: number; entries: Entry[] }[] = [];
  for (const e of entries) {
    const day = dayStart(e.start);
    if (days.at(-1)?.day === day) days.at(-1)!.entries.push(e);
    else days.push({ day, entries: [e] });
  }
  const totals = results?.totals;
  const tracked =
    totals && totals.running.reduce((ms, start) => ms + Math.max(0, now - start), totals.tracked);
  const count = totals && totals.count.toLocaleString() + (totals.count === 1 ? ' entry' : ' entries');
  function open(e: Entry) {
    // Load the week around an older entry, so the editor can check it.
    const day = dayStart(e.start);
    ui.setDate(day);
    ui.open({ kind: 'session', entry: e, date: day });
  }
  return (
    <div
      className="search"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        if (!text) return leave();
        set({ text: '' });
        input.current!.focus();
      }}
    >
      <EntriesHeader ui={ui}>
        <form role="search" className="search-form" onSubmit={(e) => e.preventDefault()}>
          <div className="row search-line">
            <div className="search-field">
              <SearchIcon aria-hidden />
              <input
                ref={input}
                type="text"
                aria-label="Search time entries"
                placeholder="Search notes and projects"
                autoComplete="off"
                maxLength={200}
                value={text}
                onChange={(e) => set({ text: e.target.value })}
              />
              {text && (
                <button
                  type="button"
                  className="iconbutton"
                  title="Clear search text"
                  onClick={() => {
                    set({ text: '' });
                    input.current!.focus();
                  }}
                >
                  <X />
                </button>
              )}
            </div>
            <button type="button" className="outline" onClick={leave}>
              Close search
            </button>
          </div>
          <div className="search-filters">
            <label>
              Project
              <select
                value={projectId ?? ''}
                onChange={(e) => set({ projectId: Number(e.target.value) || undefined })}
              >
                <option value="">All projects</option>
                {active.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                {archived.length > 0 && (
                  <optgroup label="Archived">
                    {archived.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            {dateField('from')}
            {dateField('to')}
            {clearable && (
              <button
                type="button"
                className="tlink"
                onClick={() => {
                  setTyped({});
                  // A half-typed date has no value to reset, so replace the fields.
                  setCleared(cleared + 1);
                  set({ projectId: undefined, from: undefined, to: undefined });
                }}
              >
                Clear filters
              </button>
            )}
          </div>
        </form>
      </EntriesHeader>
      {bad ? (
        <p role="alert">Enter a {names[bad]} date from 1970 or later.</p>
      ) : reversed ? (
        <p role="alert">Choose a From date on or before the To date.</p>
      ) : (
        status === 'failed' && (
          <p role="alert">
            Could not search your time entries.{' '}
            <button className="tlink" onClick={retry}>
              Try again
            </button>
          </p>
        )
      )}
      <div className="groupname">
        {/* The total can grow every minute. Announce only the count. */}
        <span role="status">{query && totals ? count : status === 'loading' && 'Searching…'}</span>
        {query && totals && <span>{span(tracked!)} tracked</span>}
      </div>
      {query && (
        <div aria-busy={status === 'loading'}>
          {days.map(({ day, entries }) => (
            <section key={day} aria-labelledby={'found-' + day}>
              <h2 className="search-day" id={'found-' + day}>
                {day === dayStart(now) ? 'Today' : dateLabel(day, true)}
              </h2>
              {entries.map((e) => {
                const p = byId.get(e.projectId)!;
                const length = (e.end ?? now) - e.start;
                const precise = e.end !== null && length < 60_000;
                const next = e.end !== null && dayStart(e.end) !== day;
                return (
                  <div className="project entry" key={e.id}>
                    <Name p={p} sub={e.note || 'Time entry'} onClick={() => open(e)} />
                    {p.archived && <small>Archived</small>}
                    <span className="range">
                      {clock(e.start, precise)} –{' '}
                      {e.end === null
                        ? 'Now'
                        : (next ? dateLabel(e.end, true) + ' ' : '') + clock(e.end, precise)}
                    </span>
                    <span
                      className={'mono ' + (e.end === null ? 'on' : 'entry-time')}
                      title={duration(length)}
                    >
                      {e.end === null
                        ? duration(length, state.settings.seconds)
                        : entryTime(length, state.settings.seconds)}
                    </span>
                    <div className="entry-actions">
                      <StartAgain e={e} p={p} blocked={!!live(state, p)} start={start} />
                      <button
                        className="iconbutton"
                        onClick={() => open(e)}
                        title={'Edit ' + p.name + ' time entry'}
                      >
                        {icons.edit}
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
          {results?.more && (
            <button className="outline show-more" disabled={status === 'loading'} onClick={() => void more()}>
              Show more
            </button>
          )}
        </div>
      )}
      {!query && !reversed && !bad && (
        <Empty>Search notes and project names, or choose a project or dates.</Empty>
      )}
      {query && totals?.count === 0 && status !== 'failed' && <Empty>No matching time entries</Empty>}
    </div>
  );
}

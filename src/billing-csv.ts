import { currencyDigits, hasBillingIn, hour, price, queryInterval } from './billing';
import { calendarFor } from './billing-calendar';
import { chosen, reportRows, type BillingQuery } from './billing-report';
import type { Data, Entry } from './model';
import { quotedCell } from './transfers';
import { billableHoursMs, completed, type Charge, type LedgerData } from './ledger';

const hours = (ms: number) => Number((ms / hour).toFixed(10));
const decimal = (minor: number, digits: number) => (minor / 10 ** digits).toFixed(digits);

// Use the same string escaping as the history export. Keep numbers unquoted,
// include the BOM only once and release rows after each block.
function* blocks(rows: Iterable<(string | number | undefined)[]>) {
  const lines: string[] = [];
  let prefix = '\uFEFF';
  for (const row of rows) {
    lines.push(row.map((cell) => (typeof cell === 'string' ? quotedCell(cell) : cell)).join(',') + '\r\n');
    if (lines.length === 512) {
      yield prefix + lines.join('');
      lines.length = 0;
      prefix = '';
    }
  }
  if (lines.length) yield prefix + lines.join('');
}

export function reportCsv(
  data: LedgerData,
  query: BillingQuery,
  now: number,
  hidden: boolean,
  trackingOnly = false,
  notes?: Notes,
) {
  return [...reportCsvBlocks(data, query, now, hidden, trackingOnly, notes)].join('');
}
export function billingCsv(data: LedgerData, query: BillingQuery, now: number, hidden = false) {
  return [...blocks(billingRows(chosen(data, query), query, now, hidden))].join('');
}

// The notes of the exported entries, by entry ID.
export type Notes = ReadonlyMap<number, string>;
export function notedEntries(data: Pick<Data, 'entries' | 'settings' | 'billing'>, query: BillingQuery) {
  const { from, until } = queryInterval(query, data.settings.sundayStart, calendarFor(data.billing?.zone));
  return data.entries.filter((e) => e.start < until && (e.end === null || e.end > from)).map((e) => e.id);
}
// A spreadsheet cell holds 32,767 characters. Longer text would break the row.
const cellLimit = 32_000;
function joined(entries: Entry[], notes: Notes) {
  const texts = new Set<string>();
  for (const { id } of entries) {
    const note = notes.get(id);
    if (note) texts.add(note);
  }
  let text = '',
    left = texts.size;
  for (const note of texts) {
    const next = text ? text + '; ' + note : note;
    if (next.length > cellLimit && text) return text + '; and ' + left + ' more';
    text = next;
    left--;
  }
  return text;
}
// The first item that passes, in a list where every later item passes too.
function firstIndex<T>(list: T[], passes: (item: T) => boolean) {
  let low = 0,
    high = list.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (passes(list[mid])) high = mid;
    else low = mid + 1;
  }
  return low;
}
type Span = { projectId: number; start: number; end: number };
// The entries behind each span of a project's time, oldest first. The spans of
// one project never overlap.
function entriesIn(entries: Entry[], spans: Span[]) {
  const projects = new Map<number, { span: Span; entries: Entry[] }[]>();
  const found = new Map<Span, Entry[]>();
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const item = { span, entries: [] };
    found.set(span, item.entries);
    const list = projects.get(span.projectId);
    if (list) list.push(item);
    else projects.set(span.projectId, [item]);
  }
  for (const entry of [...entries].sort((a, b) => a.start - b.start || a.id - b.id)) {
    const { start, end } = entry;
    const list = projects.get(entry.projectId);
    if (!list || (end !== null && end <= start)) continue;
    for (
      let i = firstIndex(list, ({ span }) => span.end > start);
      i < list.length && (end === null || list[i].span.start < end);
      i++
    )
      list[i].entries.push(entry);
  }
  return found;
}

// A time-only report uses the same project-day totals as the on-screen
// breakdown. Preserve that choice if a policy starts while a save dialog is open.
export function reportCsvBlocks(
  all: LedgerData,
  query: BillingQuery,
  now: number,
  hidden: boolean,
  trackingOnly = false,
  notes?: Notes,
) {
  const data = chosen(all, query);
  return blocks(
    !trackingOnly && hasBillingIn(data, query)
      ? billingRows(data, query, now, hidden, notes)
      : trackedRows(data, query, now, notes),
  );
}
function* trackedRows(data: Data, query: BillingQuery, now: number, notes?: Notes) {
  const calendar = calendarFor(data.billing?.zone);
  const { addDays, dateKey } = calendar;
  const { from, until } = queryInterval(query, data.settings.sundayStart, calendar);
  const names = new Map(data.projects.map((p) => [p.id, p.name]));
  yield ['Project', 'Local date', 'Tracked hours', ...(notes ? ['Notes'] : [])];
  // Match Reports' descending time order without calculating fees, reviews
  // or projections. Use local days so the split also follows DST changes.
  const starts: number[] = [];
  for (let day = from; day <= until; day = addDays(day, 1)) starts.push(day);
  const projects = new Map<number, { total: number; days: Map<number, number> }>();
  for (const { projectId, start, end } of data.entries) {
    const stop = Math.min(until, end ?? now);
    let day = Math.max(from, start);
    if (stop <= day) continue;
    const project = projects.get(projectId) ?? { total: 0, days: new Map<number, number>() };
    projects.set(projectId, project);
    project.total += stop - day;
    for (let i = firstIndex(starts, (t) => t > day) - 1; day < stop; i++) {
      const right = Math.min(stop, starts[i + 1]);
      project.days.set(i, (project.days.get(i) ?? 0) + right - day);
      day = right;
    }
  }
  const rows = [...projects]
    .sort(([a, x], [b, y]) => y.total - x.total || a - b)
    .flatMap(([projectId, { days }]) =>
      [...days]
        .sort(([a], [b]) => a - b)
        .map(([i, time]) => ({ projectId, start: starts[i], end: starts[i + 1], time })),
    );
  const entries = notes && entriesIn(data.entries, rows);
  for (const row of rows) {
    const cells = [names.get(row.projectId), dateKey(row.start), hours(row.time)];
    if (entries) cells.push(joined(entries.get(row)!, notes));
    yield cells;
  }
}

// Intentionally separate from the round-trip transfer format. Use exactly
// the rows that Reports adds up. Never export review keys, and export notes
// only when asked.
function billedStatus(row: Charge, { billed }: LedgerData) {
  if (row.billed !== undefined) return billed?.changes?.has(row.billed) ? 'billed-changed' : 'billed';
  return completed(row) ? 'unbilled' : '';
}
// One charge can cover several entries, such as a day that is rounded once. Its
// row lists the notes of the entries that have no row of their own that day.
function noteFinder(data: LedgerData, rows: Charge[], notes: Notes) {
  const separate = new Set(rows.map((row) => row.entryId + ':' + row.day));
  const entries = entriesIn(
    data.entries,
    rows.filter((row) => row.entryId === undefined),
  );
  return (row: Charge) =>
    row.entryId !== undefined
      ? (notes.get(row.entryId) ?? '')
      : joined(
          entries.get(row)!.filter((e) => !separate.has(e.id + ':' + row.day)),
          notes,
        );
}
function* billingRows(data: LedgerData, query: BillingQuery, now: number, hidden: boolean, notes?: Notes) {
  const { rows, calendar } = reportRows(data, query, now, 'export');
  const noteFor = notes && noteFinder(data, rows, notes);
  const priced = !hidden && !data.billing?.hideAmounts;
  const projects = new Map(data.projects.map((p) => [p.id, p.name]));
  yield [
    'Project',
    'Local date',
    'Entry ID',
    'Calculation',
    'Tracked hours',
    'Calculated hours',
    'Billable hours',
    'Eligible hours',
    'Budget basis',
    'Overage hours',
    'Overage status',
    ...(priced ? ['Hourly rate', 'Currency', 'Estimated amount', 'Pending amount'] : []),
    'Billed status',
    ...(notes ? ['Notes'] : []),
  ];
  for (const r of rows) {
    const row = [
      projects.get(r.projectId),
      calendar.dateKey(r.day),
      r.entryId ?? '',
      r.method,
      hours(r.tracked),
      hours(r.billable),
      hours(billableHoursMs(r)),
      hours(r.eligible),
      r.basis ?? '',
      hours(r.over),
      r.status ?? '',
    ];
    if (priced) {
      if (r.amount === null || r.rate === null) row.push('', '', '', '');
      else {
        const digits = currencyDigits(r.currency);
        const held =
          r.status === 'pending' && r.basis === 'billable'
            ? price(r.billable, r.rate, r.currency) - r.amount
            : 0;
        row.push(r.rate, r.currency, decimal(r.amount, digits), decimal(held, digits));
      }
    }
    row.push(billedStatus(r, data));
    if (noteFor) row.push(noteFor(r));
    yield row;
  }
}

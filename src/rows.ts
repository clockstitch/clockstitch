import type { DatabaseSync, StatementSync, SQLInputValue } from 'node:sqlite';
import { hasBillingTables, readBilling, streamCharges } from './billing-store';
import type { Data, Entry, Project, Settings } from './model';

const initial: Settings = {
  seconds: true,
  sundayStart: false,
  shortcuts: true,
};

const withOverrides = `, billing_overrides.minutes AS billableMinutes
  FROM sessions LEFT JOIN billing_overrides ON billing_overrides.entryId=sessions.id`;
const sessionColumns = ['id', 'projectId', 'start', 'end', 'note'];
export const sessionFields = sessionColumns.join(', ');
const fields = sessionColumns.map((name) => 'sessions.' + name).join(', ');
const sessions = 'SELECT ' + fields + ' FROM sessions';
export const selectEntries = 'SELECT ' + fields + withOverrides;
export const selectTimes =
  "SELECT sessions.id, sessions.projectId, sessions.start, sessions.end, '' AS note" + withOverrides;

// The projections above fix tuple order. Backup verification checks the
// complete table schema before using these same decoders.
type Fields = [number, number, number, number | null, string, (number | null)?];
function asEntry([id, projectId, start, end, note, minutes]: Fields) {
  const row: Entry = { id, projectId, start, end, note };
  if (minutes != null) row.billableMinutes = minutes;
  return row;
}
// Report queries specify the exact fields and omit notes. These objects
// stay in the calculation, so they can keep their ordinary JS prototype.
export function readTimes(statement: StatementSync, params: Record<string, SQLInputValue>) {
  statement.setReturnArrays(true);
  return (statement.all(params) as unknown as Fields[]).map(asEntry);
}

// Preserve the null prototype of StatementSync.all() for live snapshots.
export function readEntries(statement: StatementSync, params: Record<string, SQLInputValue> = {}) {
  statement.setReturnArrays(true);
  return (statement.all(params) as unknown as Fields[]).map(
    (fields) => Object.setPrototypeOf(asEntry(fields), null) as Entry,
  );
}

export function* streamEntries(
  statement: StatementSync,
  params: Record<string, SQLInputValue> = {},
): Iterable<Entry> {
  statement.setReturnArrays(true);
  for (const fields of statement.iterate(params) as unknown as Iterable<Fields>) yield asEntry(fields);
}

export const selectProjects =
  'SELECT id, name, color, icon, pinned, archived, position FROM projects ORDER BY id';
// Backup formats 1 and 2 predate project order. Keep their rows, and therefore
// their checksums, exactly as older builds wrote them.
const selectUnordered = 'SELECT id, name, color, icon, pinned, archived FROM projects ORDER BY id';
export function readProjects(statement: StatementSync): Project[] {
  statement.setReturnArrays(true);
  const rows = statement.all() as unknown as [number, string, number, number, number, number, number?][];
  return rows.map(([id, name, color, icon, pinned, archived, position]) => ({
    id,
    name,
    color,
    icon,
    pinned: !!pinned,
    archived: !!archived,
    ...(position !== undefined && { position }),
  }));
}
export function hasProjectOrder(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='position'").get();
}
// True when the stored order is the one older builds derive from pins and IDs.
export function naturalOrder(db: DatabaseSync) {
  const ids = (by: string) =>
    db
      .prepare('SELECT id FROM projects ORDER BY ' + by)
      .all()
      .map((row) => row.id)
      .join();
  return ids('position, id') === ids('pinned DESC, id');
}
// Expose positions only for a custom order. Plain profiles then keep the same
// data, and the same backup format and checksum, as before reordering existed.
export function readProjectList(db: DatabaseSync) {
  const custom = hasProjectOrder(db) && !naturalOrder(db);
  return readProjects(db.prepare(custom ? selectProjects : selectUnordered));
}

export function readProfile(db: DatabaseSync) {
  const projects = readProjectList(db);
  const hasBilling = hasBillingTables(db);
  const settings = { ...initial };
  let hideAmounts = false;
  let reminder = 0;
  for (const row of db.prepare('SELECT key, value FROM preferences').all()) {
    if (row.key === 'hideAmounts') {
      if (!hasBilling || (row.value !== 0 && row.value !== 1)) throw Error('Invalid billing preference.');
      hideAmounts = !!row.value;
    }
    if (row.key === 'reminder') reminder = Number(row.value);
    if (typeof row.key === 'string' && Object.hasOwn(initial, row.key))
      settings[row.key as keyof Settings] = !!row.value;
  }
  const billing = hasBilling && readBilling(db, hideAmounts);
  return {
    data: { projects, settings, ...(reminder > 0 && { reminder }), ...(billing && { billing }) },
    hasBilling,
  };
}
export function snapshotRows(db: DatabaseSync, order: 'history' | 'id' = 'history') {
  const { data, hasBilling } = readProfile(db);
  const hasOverrides = hasBilling && !!db.prepare('SELECT 1 FROM billing_overrides LIMIT 1').get();
  const select = hasOverrides ? selectEntries : sessions;
  const by = order === 'id' ? 'id' : 'start DESC,id DESC';
  const entries = streamEntries(db.prepare(select + ' ORDER BY ' + by));
  return { data, entries, hasOverrides, ...(data.billing?.locks && { charges: streamCharges(db) }) };
}
export function readData(db: DatabaseSync, since?: number): Data {
  const { data, hasBilling } = readProfile(db);
  const select = hasBilling ? selectEntries : sessions;
  const entries =
    since === undefined
      ? readEntries(db.prepare(select + ' ORDER BY start DESC,id DESC'))
      : readEntries(db.prepare(select + ' WHERE end IS NULL OR end>=:since ORDER BY start DESC,id DESC'), {
          since,
        });
  return { ...data, entries, ...(since === undefined ? {} : { since }) };
}

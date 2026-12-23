import { addDays, dayStart, type Entry } from './model';
import { local, readLocal } from './time-format';

export const minute = 60000;
export type TimeRange = { start: number; end: number };
export type DurationFields = { hours: string; minutes: string };

export function splitDuration(ms: number): DurationFields {
  return { hours: String(Math.floor(ms / (60 * minute))), minutes: String(Math.floor(ms / minute) % 60) };
}

export function durationMs({ hours, minutes }: DurationFields) {
  const h = hours.trim().replace(',', '.'),
    m = minutes.trim();
  if (h && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(h)) return;
  if ((m && !/^\d{1,2}$/.test(m)) || Number(m) > 59) return;
  if (!Number.isInteger(Number(h)) && Number(m)) return;
  const ms = Math.round(Number(h) * 60 + Number(m)) * minute;
  if (Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000) return ms;
}

export type EditBounds = { earliest: number; latest: number };

// Each endpoint has its own limit, even if the user chooses another
// project with an entry inside the original range. Match Tracker.editBounds.
export function editBounds(
  entries: Entry[],
  projectId: number,
  entryId: number,
  fixed: TimeRange,
): EditBounds {
  let earliest = 0;
  let latest = Infinity;
  for (const row of entries) {
    if (row.projectId !== projectId || row.id === entryId) continue;
    const end = row.end ?? Infinity;
    if (row.start < fixed.end) earliest = Math.max(earliest, end);
    if (end > fixed.start) latest = Math.min(latest, row.start);
  }
  return { earliest, latest };
}

type DurationEdit = {
  range?: TimeRange;
  blockedBy?: 'future' | 'overlap';
  maximum?: number;
};

// Keep one endpoint exactly as recorded. Never slide an entry into an
// unrelated gap or silently shorten it to make the requested time fit.
export function planDurationEdit(
  fixed: TimeRange,
  ms: number,
  now: number,
  bounds: EditBounds,
): DurationEdit {
  const { start, end } = fixed;
  const forward = Math.min(now, bounds.latest) - start;
  if (ms <= forward) return { range: { start, end: start + ms } };
  const blockedBy = bounds.latest < now ? 'overlap' : 'future';
  const backward = end <= now ? end - bounds.earliest : 0;
  if (ms <= backward) return { range: { start: end - ms, end }, blockedBy };
  // The editor accepts whole minutes. Round down so the offered duration
  // is always safe, including gaps with fractional seconds.
  return { blockedBy, maximum: Math.floor(Math.max(0, forward, backward) / minute) * minute };
}

// Find a continuous gap for a new entry in the selected local day. Other
// projects may run concurrently.
export function suggestRange(
  entries: Entry[],
  projectId: number,
  day: number,
  now: number,
  ms: number,
): TimeRange | undefined {
  const until = addDays(day, 1);
  const limit = Math.min(until, Math.floor(now / minute) * minute);
  if (ms <= 0 || ms > limit - day) return;
  const target = new Date(day);
  target.setHours(9, 0, 0, 0);
  const preferred = until > now ? limit - ms : target.getTime();
  const busy = entries
    .filter((e) => e.projectId === projectId && e.start < limit && (e.end ?? Infinity) > day)
    .sort((a, b) => a.start - b.start);
  let cursor = day,
    best: TimeRange | undefined;
  function consider(end: number) {
    if (end - cursor < ms) return;
    const start = Math.max(cursor, Math.min(end - ms, preferred));
    if (!best || Math.abs(start - preferred) < Math.abs(best.start - preferred))
      best = { start, end: start + ms };
  }
  for (const e of busy) {
    consider(Math.floor(e.start / minute) * minute);
    cursor = Math.max(cursor, Math.ceil((e.end ?? limit) / minute) * minute);
  }
  consider(limit);
  return best;
}

// The first time the clock shows this time after the start: later that day
// or, when it is earlier than the start, the next day. NaN if it is invalid
// or equal to the start.
export function endAfter(start: number, time: string) {
  const day = dayStart(start);
  for (const date of [day, addDays(day, 1)]) {
    const end = readLocal(local(date).slice(0, 11) + time);
    if (!(end <= start)) return end;
    if (end === start) break;
  }
  return NaN;
}

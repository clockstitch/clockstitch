import { addDays, dayStart, weekStart } from './model';
import { pad } from './time-format';

const msPerDay = 86_400_000;
export const dateKey = (t: number) => {
  const d = new Date(t);
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
};
export function monthStart(t: number, offset = 0) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth() + offset, 1).getTime();
}

// Every billing day is represented by the instant it starts in the billing
// time zone. Convert at the edges: `fromLocal` accepts any time on a date the
// window shows, and `toLocal` returns that date's midnight on this computer.
export type Calendar = {
  zoned: boolean;
  dayStart: (t: number) => number;
  addDays: (day: number, n: number) => number;
  dateKey: (t: number) => string;
  parse: (date: string) => number;
  monthStart: (t: number, offset?: number) => number;
  weekStart: (t: number, sunday?: boolean) => number;
  fromLocal: (t: number) => number;
  toLocal: (day: number) => number;
};

// Reports on the computer's own time zone keep using its Date methods.
export const localCalendar: Calendar = {
  zoned: false,
  dayStart,
  addDays,
  dateKey,
  parse: (date) => Date.parse(date + 'T00:00:00'),
  monthStart,
  weekStart,
  fromLocal: (t) => t,
  toLocal: (day) => day,
};

const utc = (year: number, month: number, day: number) => {
  // Date.UTC reads years 0 to 99 as 1900 to 1999.
  const d = new Date(0);
  d.setUTCFullYear(year, month, day);
  return d.getTime() / msPerDay;
};

// How far the zone's clocks are ahead of UTC at an instant.
function zoneOffset(timeZone: string) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  return (t: number) => {
    const [month, day, year, h, m, s] = format.format(t).match(/\d+/g)!.map(Number);
    return (
      utc(year, month - 1, day) * msPerDay + ((h * 60 + m) * 60 + s) * 1000 - Math.floor(t / 1000) * 1000
    );
  };
}

// Number calendar dates from 1970-01-01. Look up the start of each date once
// and compare instants after that, since Intl is far slower than Date.
function zoneCalendar(timeZone: string): Calendar {
  const offset = zoneOffset(timeZone);
  const starts = new Map<number, number>();
  function midnight(date: number) {
    let start = starts.get(date);
    if (start === undefined) {
      const wall = date * msPerDay;
      // Midnight happens between UTC+14 and UTC-12. Prefer the first when the
      // clock shows it twice. When it is skipped, the day starts at the change.
      const before = offset(wall - 15 * 3_600_000);
      const after = offset(wall + 15 * 3_600_000);
      start = wall - before;
      if (before !== after && offset(start) !== before && offset(wall - after) === after)
        start = wall - after;
      starts.set(date, start);
    }
    return start;
  }
  let shift = 0;
  function dateAt(t: number) {
    let date = Math.floor((t + shift) / msPerDay);
    if (t < midnight(date) || t >= midnight(date + 1)) {
      while (t < midnight(date)) date--;
      while (t >= midnight(date + 1)) date++;
      // Offsets change rarely, so the next lookup usually starts on the right date.
      shift = date * msPerDay - midnight(date);
    }
    return date;
  }
  const at = (date: number) => new Date(date * msPerDay);
  return {
    zoned: true,
    dayStart: (t) => midnight(dateAt(t)),
    addDays: (day, n) => midnight(dateAt(day) + n),
    dateKey(t) {
      const d = at(dateAt(t));
      return [d.getUTCFullYear(), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())].join('-');
    },
    parse(date) {
      const [year, month, day] = date.split('-').map(Number);
      return midnight(utc(year, month - 1, day));
    },
    monthStart(t, offset = 0) {
      const d = at(dateAt(t));
      return midnight(utc(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
    },
    weekStart(t, sunday = false) {
      const date = dateAt(t);
      const weekday = at(date).getUTCDay();
      return midnight(date - (sunday ? weekday : (weekday + 6) % 7));
    },
    fromLocal(t) {
      const d = new Date(t);
      return midnight(utc(d.getFullYear(), d.getMonth(), d.getDate()));
    },
    toLocal(day) {
      // A lifetime budget runs from 0 to Infinity and has no calendar dates.
      if (day === 0 || day === Infinity) return day;
      const d = at(dateAt(day));
      return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
    },
  };
}

// The name of a zone that is always this many minutes ahead of UTC. The signs
// in the Etc names are reversed: Etc/GMT+3 is three hours behind.
const fixed = new Map<number, string>();
function fixedZone(offset: number) {
  let zone = fixed.get(offset);
  if (!zone) {
    const nearest = Math.min(14, Math.max(-12, Math.round(offset / 60)));
    zone = nearest ? 'Etc/GMT' + (nearest > 0 ? '-' : '+') + Math.abs(nearest) : 'UTC';
    if (nearest * 60 !== offset) {
      // Some places are part of an hour apart. Skip those that change their clocks.
      const year = new Date().getFullYear();
      const days = [0, 3, 6, 9].map((month) => Date.UTC(year, month, 1));
      zone =
        Intl.supportedValuesOf('timeZone').find((name) =>
          days.every((day) => zoneOffset(name)(day) === offset * 60_000),
        ) ?? zone;
    }
    fixed.set(offset, zone);
  }
  return zone;
}
// A TZ setting such as GMT+3 or EST5 has a fixed offset. Intl then reports no
// name, or an offset with the wrong sign. The offset of Date is the real one.
const named = /^[A-Za-z]/;
export function systemZone() {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return timeZone && named.test(timeZone) && zoneName(timeZone)
    ? timeZone
    : fixedZone(-new Date().getTimezoneOffset());
}
// Earlier versions could save the offset that Intl reported, sign included.
export function savedZone(zone: string) {
  const [, sign, hours, minutes] = /^([+-])(\d\d):(\d\d)$/.exec(zone) ?? [];
  return sign ? fixedZone((sign === '+' ? -1 : 1) * (+hours * 60 + +minutes)) : zone;
}

// Older and newer versions of the time zone data can use different names for
// the same place. Undefined means that this version doesn't know the name.
const names = new Map<string, string | undefined>();
export function zoneName(zone: string) {
  if (!names.has(zone)) {
    let name: string | undefined;
    try {
      name = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    } catch {
      /* Restored from a computer with newer time zone data. */
    }
    names.set(zone, name);
  }
  return names.get(zone);
}

const calendars = new Map<string, Calendar>();
export function calendarFor(zone: string | undefined): Calendar {
  const name = zone && zoneName(zone);
  if (!name || name === zoneName(systemZone())) return localCalendar;
  let calendar = calendars.get(name);
  if (!calendar) {
    calendar = zoneCalendar(name);
    calendars.set(name, calendar);
  }
  return calendar;
}

// A change starts with the first new-style week on or after its date, so past
// periods keep their dates and the last old-style week ends early.
export type WeekChange = { effective: string; sunday: boolean };
export type WeekStart = boolean | WeekChange[];
export function budgetWeek(t: number, week: WeekStart, calendar: Calendar) {
  let from = -Infinity,
    until = Infinity,
    sunday = week === true;
  if (typeof week !== 'boolean') {
    const turns = weekTurns(week, calendar);
    const index = turns.findLastIndex((turn) => turn.from <= t);
    ({ from, sunday } = turns[index]);
    until = turns[index + 1]?.from ?? Infinity;
  }
  const start = calendar.weekStart(t, sunday);
  return { from: Math.max(from, start), until: Math.min(until, calendar.addDays(start, 7)) };
}
export function weekTurns(changes: WeekChange[], calendar: Calendar) {
  const [first, ...rest] = changes.toSorted((a, b) => a.effective.localeCompare(b.effective));
  const turns = [{ from: -Infinity, sunday: first?.sunday ?? false }];
  for (const { effective, sunday } of rest) {
    const day = calendar.parse(effective);
    const start = calendar.weekStart(day, sunday);
    const from = start === day ? day : calendar.addDays(start, 7);
    // A change replaced before its first week leaves no period behind.
    while (turns.at(-1)!.from >= day) turns.pop();
    if (turns.at(-1)!.sunday !== sunday) turns.push({ from, sunday });
  }
  return turns;
}

export const pad = (n: number) => String(n).padStart(2, '0');
export function duration(ms: number, seconds = true) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const hoursAndMinutes = pad(Math.floor(t / 3600)) + ':' + pad(Math.floor(t / 60) % 60);
  return seconds ? hoursAndMinutes + ':' + pad(t % 60) : hoursAndMinutes;
}
export const span = (value: number) => {
  const ms = Math.max(0, value);
  return ms > 0 && ms < 60000
    ? '< 1m'
    : Math.floor(ms / 3600000) + 'h ' + pad(Math.floor(ms / 60000) % 60) + 'm';
};
export const local = (ms: number) => {
  const d = new Date(ms);
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    'T' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes()) +
    ':' +
    pad(d.getSeconds())
  );
};

export function readLocal(raw: string, original?: number) {
  const value = raw.length === 16 ? raw + ':00' : raw;
  if (original !== undefined && local(original) === value) return original;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && local(ms) === value ? ms : NaN;
}

export type ClockCycle = '12' | '24';
// Always name the hour cycle. A locale alone cannot say how a computer's
// own 12-hour or 24-hour setting differs from the default for its region.
export function clockOptions(cycle: ClockCycle, seconds = false): Intl.DateTimeFormatOptions {
  return {
    hour: 'numeric',
    minute: '2-digit',
    ...(seconds && { second: '2-digit' }),
    hourCycle: cycle === '12' ? 'h12' : 'h23',
  };
}

// Apply the clock chosen in Settings to any format that shows a time.
export function withClock(options: Intl.DateTimeFormatOptions, clock: 'system' | ClockCycle) {
  if (clock === 'system' || !(options.hour || options.timeStyle)) return options;
  return { ...options, hourCycle: clockOptions(clock).hourCycle };
}

// Time fields exchange values such as 14:15 or 14:15:30, like native inputs.
const readValue = (value: string) => {
  const parts = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  return parts ? parts.slice(1).map((part) => Number(part ?? 0)) : undefined;
};
const formatters = new Map<string, Intl.DateTimeFormat>();
function fieldFormat(cycle: ClockCycle, seconds: boolean, locale?: string) {
  const key = [cycle, seconds, locale].join();
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, { ...clockOptions(cycle, seconds), timeZone: 'UTC' });
    formatters.set(key, format);
  }
  return format;
}
const at = (hour: number, minute = 0, second = 0) => Date.UTC(2000, 0, 1, hour, minute, second);
export function showTime(value: string, cycle: ClockCycle, locale?: string) {
  const time = readValue(value);
  if (!time) return '';
  const [hour, minute, second] = time;
  return fieldFormat(cycle, value.length > 5, locale).format(at(hour, minute, second));
}

const plainWord = (word: string) =>
  word
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\s.,:;]/gu, '');
const splitWords = (text: string) => text.split(/\s+/).map(plainWord);
// Accept 2:15 PM, 2pm, 14:15 and 1415, and whatever showTime writes in this
// locale, including its own digits and words. Without AM or PM, use 24 hours.
export function parseTime(text: string, seconds = false, locale?: string) {
  const digits = [...new Intl.NumberFormat(locale, { useGrouping: false }).format(9876543210)].reverse();
  const plain = [...text.normalize('NFKC')]
    .map((char) => (digits.includes(char) ? digits.indexOf(char) : char))
    .join('');
  const numbers = plain.match(/\d+/g) ?? [];
  const gaps = plain.split(/\d+/);
  if (numbers.length === 1 && /^\d{3,6}$/.test(numbers[0]) && numbers[0].length !== 5) {
    // Compact times such as 915, 1415 and 141530.
    const compact = numbers[0].padStart(numbers[0].length > 4 ? 6 : 4, '0');
    numbers.splice(0, 1, ...compact.match(/../g)!);
  }
  const [hours, minutes = '00', secs = '00'] = numbers;
  if (!hours || numbers.length > 3 || hours.length > 2 || minutes.length !== 2 || secs.length !== 2) return;
  const parts = (['12', '24'] as const).flatMap((cycle) =>
    fieldFormat(cycle, true, locale).formatToParts(at(9)),
  );
  const units = new Set([
    'h',
    ...parts.filter((part) => part.type === 'literal').flatMap((part) => splitWords(part.value)),
  ]);
  const period = gaps
    .map((gap) =>
      splitWords(gap)
        .filter((word) => !units.has(word))
        .join(''),
    )
    .filter(Boolean);
  if (period.length > 1) return;
  let hour = Number(hours);
  if (period.length) {
    const named = (hour: number) =>
      fieldFormat('12', true, locale)
        .formatToParts(at(hour))
        .filter((part) => part.type === 'dayPeriod')
        .map((part) => plainWord(part.value))
        .concat(hour < 12 ? ['a', 'am'] : ['p', 'pm']);
    if (hour < 1 || hour > 12) return;
    const match = [hour % 12, (hour % 12) + 12].find((hour) => named(hour).includes(period[0]));
    if (match === undefined) return;
    hour = match;
  }
  if (hour > 23 || Number(minutes) > 59 || Number(secs) > 59) return;
  return pad(hour) + ':' + minutes + (seconds ? ':' + secs : '');
}

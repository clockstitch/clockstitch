import { clockOptions, withClock, type ClockCycle } from '../time-format';
import type { DeviceSettings } from '../model';

// Native time fields follow the computer's 12-hour or 24-hour setting, which
// neither Intl nor the lang attribute reflects. Chromium sizes the field for
// the parts it shows, so a field with AM and PM is much wider than 00:00.
function nativeCycle(): ClockCycle | undefined {
  const box = document.createElement('div');
  box.className = 'clock-probe';
  box.innerHTML = '<input type="time" tabindex="-1"><span>00:00</span>';
  document.body.append(box);
  const [field, plain] = [...box.children].map((el) => el.getBoundingClientRect().width);
  box.remove();
  if (!field || !plain) return;
  return field > plain * 1.3 ? '12' : '24';
}
const localeCycle = (): ClockCycle =>
  new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 ? '12' : '24';

let preference: DeviceSettings['clock'] = 'system';
let system: ClockCycle | undefined;
export let cycle: ClockCycle = '12';
export let clockFormat: Intl.DateTimeFormat;
export let preciseClock: Intl.DateTimeFormat;
function build() {
  clockFormat = new Intl.DateTimeFormat(undefined, clockOptions(cycle));
  preciseClock = new Intl.DateTimeFormat(undefined, clockOptions(cycle, true));
}
export function refreshClockFormats() {
  system = nativeCycle() ?? system ?? localeCycle();
  const next = preference === 'system' ? system : preference;
  const current = new Intl.DateTimeFormat().resolvedOptions();
  const old = clockFormat?.resolvedOptions();
  if (next === cycle && old?.timeZone === current.timeZone && old.locale === current.locale) return;
  cycle = next;
  build();
}
refreshClockFormats();
// Call before rendering times. Rows compare clockFormat to notice a change.
export function setClockPreference(value: DeviceSettings['clock']) {
  if (value === preference) return;
  preference = value;
  refreshClockFormats();
}
export const nativeTimeFields = () => cycle === system;
export const clock = (ms: number, seconds = false) => (seconds ? preciseClock : clockFormat).format(ms);
// Date formatting is on the live clock path. Reuse each format until focus
// detects a change to the system locale or time zone.
export function dateFormat(options: Intl.DateTimeFormatOptions) {
  let base: Intl.DateTimeFormat;
  let format: Intl.DateTimeFormat;
  return () => {
    if (base !== clockFormat) {
      base = clockFormat;
      format = new Intl.DateTimeFormat(undefined, withClock(options, cycle));
    }
    return format;
  };
}
export function dateFormatter(options: Intl.DateTimeFormatOptions) {
  const format = dateFormat(options);
  return (time: number) => format().format(time);
}

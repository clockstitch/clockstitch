import { systemPreferences } from 'electron';
import { withClock } from '../time-format';
import { mac, type Context } from './context';

// Neither Intl nor the locale reflects a Mac's own 12-hour or 24-hour setting.
function systemClock() {
  if (!mac) return 'system';
  if (systemPreferences.getUserDefault('AppleICUForce24HourTime', 'boolean')) return '24';
  return systemPreferences.getUserDefault('AppleICUForce12HourTime', 'boolean') ? '12' : 'system';
}

// Native dialogs show the same clock as the windows.
export function timeFormat(ctx: Context, options: Intl.DateTimeFormatOptions) {
  const { clock } = ctx.device;
  const format = new Intl.DateTimeFormat(
    undefined,
    withClock(options, clock === 'system' ? systemClock() : clock),
  );
  return (time: number) => format.format(time);
}

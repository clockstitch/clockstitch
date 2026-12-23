import { dialog, powerMonitor } from 'electron';
import { awayHandler } from '../away';
import { timeZoneWatcher } from '../time-zone';
import type { Context } from './context';
import { recordFailure } from './diagnostics';
import { showMain } from './windows';

export function watchPower(ctx: Context) {
  // Keep counting by default. Never rewrite time in response to a power event.
  const power = awayHandler(async (from) => {
    if (ctx.quitting || ctx.main.isDestroyed() || ctx.service.snapshot().pending) return;
    const active = ctx.service.snapshot().entries.filter((e) => e.end === null && e.start <= from);
    if (!active.length) return;
    showMain(ctx);
    const result = await dialog.showMessageBox(ctx.main, {
      type: 'question',
      message: 'Keep the time while you were away?',
      detail:
        'Your running timers included the last ' +
        Math.floor((Date.now() - from) / 60000) +
        ' minutes. You can adjust each time entry.',
      buttons: ['Keep time', 'Review time entries'],
      defaultId: 0,
      cancelId: 0,
    });
    if (!ctx.quitting && result.response === 1) showMain(ctx, 'history');
  });
  // Reports, budgets and dates sent to assistants use local days.
  const checkTimeZone = timeZoneWatcher(() => {
    ctx.backups.refreshTimeZone();
    ctx.service.refresh();
  });
  setInterval(() => {
    if (!ctx.quitting) checkTimeZone();
  }, 60_000).unref();
  const trackPower = (event: Parameters<typeof power>[0]) => () => {
    if (!ctx.quitting && (event === 'resume' || event === 'unlock-screen')) {
      checkTimeZone();
      void ctx.budgets.tick();
    }
    void power(event).catch(() => recordFailure(ctx, 'Unable to show the time review prompt'));
  };
  powerMonitor.on('suspend', trackPower('suspend'));
  powerMonitor.on('resume', trackPower('resume'));
  powerMonitor.on('lock-screen', trackPower('lock-screen'));
  powerMonitor.on('unlock-screen', trackPower('unlock-screen'));
}

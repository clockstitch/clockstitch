import { dialog, powerMonitor } from 'electron';
import { awayHandler } from '../away';
import { ReminderMonitor } from '../reminders';
import { dayStart, sanitizeLabel } from '../model';
import { span } from '../time-format';
import { timeZoneWatcher } from '../time-zone';
import { desktopAlert } from './alerts';
import { timeFormat } from './clock';
import type { Context } from './context';
import { recordFailure } from './diagnostics';
import { lastInput, pauseIdle, watchIdle } from './idle';
import { showMain } from './windows';

const closing = (ctx: Context) => ctx.quitting || ctx.main.isDestroyed();

// A restore replaces every timer. Let it finish before asking or changing time.
async function whenReady(ctx: Context) {
  while (ctx.service.replacing && !closing(ctx)) await new Promise((resolve) => setTimeout(resolve, 1000));
  return !closing(ctx);
}

function nameTimers(names: string[]) {
  const listed = names.length > 3 ? [...names.slice(0, 2), names.length - 2 + ' other projects'] : names;
  return listed.length > 1 ? listed.slice(0, -1).join(', ') + ' and ' + listed.at(-1) : listed[0];
}

async function explain(ctx: Context, message: string, detail: string) {
  if (closing(ctx)) return;
  const { response } = await dialog.showMessageBox(ctx.main, {
    type: 'info',
    message,
    detail,
    buttons: ['OK', 'Review time entries'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (response === 1 && !closing(ctx)) showMain(ctx, 'history');
}

async function review(ctx: Context, from: number, until: number) {
  // A timer started after the user left, such as by an assistant, stays as it is.
  const running = () => ctx.service.snapshot().entries.filter((e) => e.end === null && e.start <= from);
  // This question covers the same timers, so don't also send a notification.
  // Claim them before the first wait, ahead of the check that follows a return.
  if (running().length) ctx.reminders?.tick(true);
  if (!(await whenReady(ctx))) return;
  const { projects } = ctx.service.snapshot();
  const timers = running();
  if (!timers.length) return;
  showMain(ctx);
  const dated = dayStart(from) !== dayStart(Date.now());
  const time = timeFormat(ctx, {
    hour: 'numeric',
    minute: '2-digit',
    ...(dated && { weekday: 'short', month: 'short', day: 'numeric' }),
  });
  const names = timers.map(
    (e) => sanitizeLabel(projects.find((p) => p.id === e.projectId)!.name) || 'Untitled project',
  );
  const them = timers.length > 1 ? 'the timers' : 'the timer';
  const { response } = await dialog.showMessageBox(ctx.main, {
    type: 'question',
    message: 'Keep the time while you were away?',
    detail:
      `You were away from ${time(from)} to ${time(until)} (${span(until - from)}). ` +
      `${nameTimers(names)} kept running.\n\n` +
      `Remove away time ends ${them} at ${time(from)} and starts again from ${time(until)}, ` +
      'so your time since then still counts.\n\n' +
      `Stop when I left ends ${them} at ${time(from)}. You can undo either one afterward.`,
    buttons: ['Keep time', 'Remove away time', 'Stop when I left'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (response === 0 || !(await whenReady(ctx))) return;
  const unchanged = 'Check Time entries if you still want to adjust it.';
  try {
    const undo = ctx.service.dispatch(ctx.service.snapshot().revision, {
      kind: 'away',
      choice: response === 1 ? 'remove' : 'stop',
      from,
      until,
      timers: timers.map(({ id, projectId, start }) => ({ id, projectId, start })),
    });
    const skipped = timers.length - (undo?.count ?? timers.length);
    if (skipped)
      await explain(
        ctx,
        skipped + (skipped === 1 ? ' timer was' : ' timers were') + ' left as is',
        (skipped === 1 ? 'It' : 'They') + ' stopped or changed before you answered. ' + unchanged,
      );
  } catch (error) {
    await explain(
      ctx,
      'Your time was left as is',
      (error instanceof Error ? error.message + ' ' : '') + unchanged,
    );
  }
}

export function watchPower(ctx: Context) {
  // Keep counting by default. Only the user's answer changes recorded time.
  const away = awayHandler(
    (from, until) => review(ctx, from, until),
    undefined,
    // Someone who asks to hear about ten idle minutes also means ten locked ones.
    () => Math.min(30, ctx.device.idleMinutes || 30) * 60000,
  );
  ctx.reminders = new ReminderMonitor(
    {
      clock: Date.now,
      snapshot: () => ctx.service.snapshot(),
      claim: (keys) => ctx.service.claimBudgetAlerts(keys),
      notify: ({ title, body }) => void desktopAlert(ctx, title, body),
    },
    away.away,
  );
  ctx.reminders.tick();
  const track = (event: Parameters<typeof away>[0], at?: number) => {
    void away(event, at).catch(() => recordFailure(ctx, 'Unable to show the time review prompt'));
    if (!ctx.quitting) ctx.reminders?.tick();
  };
  // Reports, budgets and dates sent to assistants use local days.
  const checkTimeZone = timeZoneWatcher(() => {
    ctx.backups.refreshTimeZone();
    ctx.service.refresh();
  });
  setInterval(() => {
    if (!ctx.quitting) checkTimeZone();
  }, 60_000).unref();
  const states = { suspend: false, 'lock-screen': false };
  const leave = (event: keyof typeof states) => () => {
    states[event] = true;
    pauseIdle(ctx, true);
    track(event, lastInput(ctx));
  };
  const enter = (event: 'resume' | 'unlock-screen', ended: keyof typeof states) => () => {
    states[ended] = false;
    if (!ctx.quitting) {
      checkTimeZone();
      void ctx.budgets.tick();
    }
    track(event);
    pauseIdle(ctx, states.suspend || states['lock-screen']);
  };
  powerMonitor.on('suspend', leave('suspend'));
  powerMonitor.on('resume', enter('resume', 'suspend'));
  powerMonitor.on('lock-screen', leave('lock-screen'));
  powerMonitor.on('unlock-screen', enter('unlock-screen', 'lock-screen'));
  watchIdle(ctx, track);
}

import { powerMonitor } from 'electron';
import type { Context } from './context';

type Report = (event: 'idle' | 'active', at: number) => void;

let report: Report | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
// Lock and sleep events cover the time while either is in effect.
let paused = false;
let away = false;
let checked = 0;

// The computer only tells us how long ago the last input was, in seconds.
export function lastInput(ctx: Context) {
  const now = Date.now();
  return ctx.device.idleMinutes ? now - powerMonitor.getSystemIdleTime() * 1000 : now;
}

function poll(ctx: Context) {
  timer = undefined;
  if (!needed(ctx)) return;
  const now = Date.now();
  const input = lastInput(ctx);
  if (!away && now - input >= ctx.device.idleMinutes * 60000) {
    away = true;
    checked = now;
    report!('idle', input);
  } else if (away && input > checked) {
    away = false;
    // Date the return to the last check before it. Never drop time after the
    // user came back.
    report!('active', checked);
  } else checked = now;
  updateIdle(ctx);
}

function needed(ctx: Context) {
  return (
    !!report &&
    !paused &&
    !ctx.quitting &&
    ctx.device.idleMinutes > 0 &&
    ctx.service.snapshot().entries.some((e) => e.end === null)
  );
}

// Called after every change to the timers or the setting. Checks run only while
// a timer does, and more often only while waiting for the user to return.
export function updateIdle(ctx: Context) {
  if (!needed(ctx)) {
    clearTimeout(timer);
    timer = undefined;
    if (away && !paused) report!('active', Date.now());
    away = false;
  } else if (!timer) {
    timer = setTimeout(() => poll(ctx), away ? 5000 : 20000);
    timer.unref();
  }
}

export function pauseIdle(ctx: Context, value: boolean) {
  paused = value;
  updateIdle(ctx);
}

export function watchIdle(ctx: Context, listener: Report) {
  report = listener;
  updateIdle(ctx);
}

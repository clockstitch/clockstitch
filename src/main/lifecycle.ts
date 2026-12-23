import { app, dialog, ipcMain, powerMonitor } from 'electron';
import { stopBudgets } from './alerts';
import type { Context } from './context';
import { stopShortcut } from './shortcut';
import { reportStart } from './updater';
import { showMain, trusted } from './windows';

export async function prepareToQuit(ctx: Context) {
  ctx.quitting = true;
  clearInterval(ctx.backupTimer);
  ctx.bridge?.stop();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ctx.backups.run({ kind: 'close' }).catch((e) => console.error(e)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => resolve(ctx.backups.terminate()), 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function closeResources(ctx: Context) {
  stopBudgets(ctx);
  stopShortcut();
  ctx.approvals?.close();
  ctx.bridge?.stop();
  ctx.service?.close();
  ctx.tray?.destroy();
}

export function registerQuit(ctx: Context) {
  app.on('before-quit', (event) => {
    if (ctx.flushed || !ctx.backupTimer) return;
    // Someone may quit a working new version before its window has loaded.
    reportStart();
    event.preventDefault();
    if (ctx.quitting) return;
    void prepareToQuit(ctx)
      .catch((error) => console.error(error))
      .finally(() => {
        ctx.flushed = true;
        app.quit();
      });
  });
  app.on('will-quit', () => closeResources(ctx));
  // Everything is saved and closed by now. Node would wait forever for a worker
  // that is stuck on a disconnected drive, so end the process instead.
  app.on('quit', () => {
    if (ctx.backups?.blocked) process.kill(process.pid, 'SIGKILL');
  });
}

export function watchErrors(ctx: Context) {
  // Electron only warns about these. The failed task is over and nothing else is
  // affected, so record it and carry on.
  process.on('unhandledRejection', (error) => {
    console.error(error);
    ctx.diagnostics.recordError('main', 'unhandled rejection', error);
  });
  // Electron would show the raw error and keep running. The exception can have
  // left any module half updated, so close instead. Every change is already
  // committed, and running timers only need their stored start time.
  let closing = false;
  process.on('uncaughtException', (error) => {
    console.error(error);
    ctx.diagnostics.recordError('main', 'uncaught exception', error);
    if (closing) return;
    closing = true;
    ctx.quitting = true;
    dialog.showErrorBox(
      'Clockstitch has to close',
      'Something went wrong. Your saved time is on this computer and running timers keep counting. Reopen Clockstitch to continue. To report the problem, choose Copy diagnostics in Settings.',
    );
    try {
      closeResources(ctx);
    } catch (failure) {
      console.error(failure);
    } finally {
      app.exit(1);
    }
  });
}

export function registerLifecycleEvents(ctx: Context) {
  ipcMain.on('quit', (e) => {
    trusted(ctx, e);
    app.quit();
  });
  const shutdown = () => {
    if (!ctx.quitting) app.quit();
  };
  powerMonitor.on('shutdown', shutdown);
  ctx.main.on('session-end', shutdown);
  app.on('activate', () => showMain(ctx));
}

import { app, ipcMain, powerMonitor } from 'electron';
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
        timer = setTimeout(() => {
          void ctx.backups.terminate();
          resolve();
        }, 8000);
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

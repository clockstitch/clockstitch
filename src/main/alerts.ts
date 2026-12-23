import { app, ipcMain, Notification, shell, type IpcMainInvokeEvent } from 'electron';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AlertDelivery, AlertPermission } from '../budget';
import { BudgetMonitor } from '../budget-monitor';
import { sanitizeLabel } from '../model';
import type { Context } from './context';
import { showMain, trusted } from './windows';

const notificationId = 'app.clockstitch.timetracker';
let desktopUnavailable = false;
let testingAlert: Promise<AlertDelivery> | undefined;
let budgetTimer: ReturnType<typeof setTimeout> | undefined;
let permissionCheck: Promise<AlertPermission> | undefined;

async function nativePermission(): Promise<AlertPermission> {
  try {
    if (process.platform === 'darwin') {
      if (!app.isPackaged) return 'unknown';
      // The native module must run under the same identity as Electron's notifications.
      const check = createRequire(process.execPath)(
        join(process.resourcesPath, 'notification-permission.node'),
      );
      return await new Promise<AlertPermission>((resolve) => {
        const timeout = setTimeout(() => resolve('unknown'), 30000);
        timeout.unref();
        check((status: AlertPermission) => {
          clearTimeout(timeout);
          resolve(status);
        });
      });
    }
    if (process.platform === 'win32' && app.isPackaged && process.env.SystemRoot) {
      const { stdout } = await promisify(execFile)(
        join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference = 'Stop'
$n = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]::CreateToastNotifier('${notificationId}')
try { $n.get_Setting().ToString() } catch {
  if ($_.Exception.GetBaseException().HResult -ne 0x80070490) { throw }
  'NoSenderRecord'
}`,
        ],
        { windowsHide: true, timeout: 5000 },
      );
      const status = stdout.trim();
      // Before the first toast Windows can return ERROR_NOT_FOUND even with a valid shortcut.
      if (status === 'NoSenderRecord') return 'first-use';
      if (status === 'Enabled') return 'allowed';
      if (
        ['DisabledForApplication', 'DisabledForUser', 'DisabledByGroupPolicy', 'DisabledByManifest'].includes(
          status,
        )
      )
        return 'disabled';
    }
  } catch {
    // Policy can prevent the platform query. Keep a manual test available.
  }
  return 'unknown';
}

export function checkAlertPermission() {
  permissionCheck ??= nativePermission().finally(() => {
    permissionCheck = undefined;
  });
  return permissionCheck;
}

async function testAlert(ctx: Context): Promise<AlertDelivery> {
  const permission = await checkAlertPermission();
  if (permission === 'disabled' || permission === 'quiet') return permission;
  if (ctx.quitting) return 'unavailable';
  const result = await desktopBudgetAlert(
    ctx,
    'Clockstitch · Test alert',
    'This test leaves your projects and timers unchanged.',
    true,
  );
  if (result !== 'sent') return result;
  // Only an explicit test may post a notification to establish the Windows sender.
  const current = permission === 'first-use' ? await checkAlertPermission() : permission;
  if (current === 'disabled' || current === 'quiet') return current;
  return current === 'allowed' ? 'sent' : 'unconfirmed';
}

function desktopBudgetAlert(ctx: Context, title: string, body: string, test = false): Promise<AlertDelivery> {
  return new Promise((resolve) => {
    // OS permission prompts can outlive the editor. Never block a save or a timer.
    const timeout = setTimeout(() => resolve('unconfirmed'), 30000);
    timeout.unref();
    function finish(result: 'sent' | 'unavailable') {
      clearTimeout(timeout);
      resolve(result);
      if (result === 'unavailable') console.error('Desktop budget notification unavailable.');
      if (ctx.quitting || desktopUnavailable === (result === 'unavailable')) return;
      desktopUnavailable = result === 'unavailable';
      if (ctx.budgets.current && !ctx.main.isDestroyed())
        ctx.main.webContents.send('budget-update', {
          ...ctx.budgets.current,
          alerts: [],
          desktopUnavailable,
        });
    }
    try {
      if (!Notification.isSupported()) return finish('unavailable');
      const notification = new Notification({ title, body });
      notification.once('show', () => finish('sent'));
      notification.once('failed', () => finish('unavailable'));
      if (!test)
        notification.on('click', () => {
          if (!ctx.quitting) showMain(ctx, 'timers');
        });
      notification.show();
    } catch {
      finish('unavailable');
    }
  });
}

// Windows only shows notifications from a Start menu shortcut with the same ID.
export function registerNotificationIdentity() {
  app.setAppUserModelId(notificationId);
  if (process.platform === 'win32' && app.isPackaged) {
    const link = join(
      app.getPath('appData'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Clockstitch.lnk',
    );
    try {
      const info = shell.readShortcutLink(link);
      if (
        info.target.toLowerCase() === process.execPath.toLowerCase() &&
        info.appUserModelId !== notificationId
      )
        shell.writeShortcutLink(link, 'update', {
          target: process.execPath,
          appUserModelId: notificationId,
        });
    } catch {
      /* No Start menu shortcut, e.g. portable installation. */
    }
  }
}

export function startBudgets(ctx: Context) {
  ctx.budgets = new BudgetMonitor({
    clock: Date.now,
    schedule(delay) {
      clearTimeout(budgetTimer);
      if (delay !== undefined && !ctx.quitting) {
        budgetTimer = setTimeout(() => {
          if (!ctx.quitting) void ctx.budgets.tick();
        }, delay);
        budgetTimer.unref();
      }
    },
    snapshot: () => ctx.service.snapshot(),
    load: async (now) => (await ctx.backups.run({ kind: 'meters', now })).meters,
    claim: (keys) => ctx.service.claimBudgetAlerts(keys),
    publish(update) {
      if (ctx.quitting) return;
      for (const alert of update.alerts) {
        if (!alert.desktop) continue;
        const project = ctx.service.snapshot().projects.find((p) => p.id === alert.projectId);
        if (project)
          void desktopBudgetAlert(
            ctx,
            (sanitizeLabel(project.name) || 'Project') + ' · Hour budget',
            alert.message,
          );
      }
      for (const w of [ctx.main, ctx.mini])
        if (w && !w.isDestroyed()) w.webContents.send('budget-update', { ...update, desktopUnavailable });
    },
  });
}

export function stopBudgets(ctx: Context) {
  clearTimeout(budgetTimer);
  ctx.budgets?.close();
}

export function registerAlertIpc(ctx: Context) {
  let firstBudgetRead = true;
  ipcMain.handle('budgets', (e) => {
    trusted(ctx, e);
    // Catch up on a startup alert once. Reloading a renderer or opening
    // the mini timer should only restore the meters.
    const initial = firstBudgetRead && e.sender === ctx.main.webContents;
    if (initial) firstBudgetRead = false;
    const update = ctx.budgets.current;
    if (!update) return;
    return { ...update, desktopUnavailable, alerts: initial ? update.alerts : [] };
  });
  function alertEditor(e: IpcMainInvokeEvent) {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents || ctx.quitting) throw Error('Use the main window to test alerts.');
  }
  ipcMain.handle('check-alert-permission', (e) => {
    alertEditor(e);
    return checkAlertPermission();
  });
  ipcMain.handle('open-notification-settings', async (e) => {
    alertEditor(e);
    const url =
      process.platform === 'darwin'
        ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
        : process.platform === 'win32'
          ? 'ms-settings:notifications'
          : null;
    if (!url) return false;
    try {
      await shell.openExternal(url);
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle('test-budget-alert', (e) => {
    alertEditor(e);
    testingAlert ??= testAlert(ctx).finally(() => {
      testingAlert = undefined;
    });
    return testingAlert;
  });
}

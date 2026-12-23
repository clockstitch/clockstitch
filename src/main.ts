import { app, dialog, protocol } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registerAlertIpc, registerNotificationIdentity, startBudgets } from './main/alerts';
import { watchApprovals } from './main/approvals';
import { registerAssets } from './main/assets';
import { createBridge, registerAssistantIpc } from './main/assistants';
import { checkBackups, createBackups, registerBackupIpc, scheduleBackups } from './main/backup-tasks';
import { Context } from './main/context';
import { registerCsvIpc } from './main/csv';
import { openDatabase } from './main/database';
import { createDiagnostics, pruneStaleUpdates, recordFailure } from './main/diagnostics';
import { registerLifecycleEvents, registerQuit, watchErrors } from './main/lifecycle';
import { watchPower } from './main/power';
import { loadPreferences, registerPreferenceIpc } from './main/preferences';
import { registerReportIpc } from './main/reports';
import { registerSearchIpc } from './main/search';
import { registerShortcut } from './main/shortcut';
import { broadcast, registerStateIpc } from './main/state';
import { createMenu, createTray } from './main/tray';
import { enableUpdates, pruneInterruptedUpdates } from './main/updater';
import { openMainWindow, registerWindowIpc, showMain } from './main/windows';
import { databasePath, profileDir } from './profile';

const override = process.env.CLOCKSTITCH_DATA_DIR;
const root = (process.platform === 'win32' && process.env.LOCALAPPDATA) || app.getPath('appData');
const dir = resolve(profileDir(root, override));
// Check before opening the tracker creates a new database.
const ctx = new Context(dir, existsSync(databasePath(dir)), createDiagnostics(dir));
watchErrors(ctx);
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.setName('Clockstitch');
if (process.platform !== 'win32') process.umask(0o077);
mkdirSync(dir, { recursive: true, mode: 0o700 });
app.setPath('userData', dir);
if (process.platform === 'win32' && !override) {
  const cache = join(dir, 'Browser');
  mkdirSync(cache, { recursive: true });
  app.setPath('sessionData', cache);
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMain(ctx));
  app
    .whenReady()
    .then(boot)
    .catch((e) => {
      ctx.diagnostics.recordError('main', 'startup failed', e);
      dialog.showErrorBox('Unable to open Clockstitch', e.message);
      app.quit();
    });
}
registerQuit(ctx);

function boot() {
  registerAssets();
  app.on('child-process-gone', (_, details) => recordFailure(ctx, details.type + ' ' + details.reason));
  registerNotificationIdentity();
  registerPreferenceIpc(ctx);
  loadPreferences(ctx);
  if (!openDatabase(ctx)) {
    app.quit();
    return;
  }
  createBackups(ctx);
  startBudgets(ctx);
  createBridge(ctx);
  registerAlertIpc(ctx);
  registerReportIpc(ctx);
  registerSearchIpc(ctx);
  registerCsvIpc(ctx);
  registerBackupIpc(ctx);
  registerStateIpc(ctx);
  registerAssistantIpc(ctx);
  registerWindowIpc(ctx);
  openMainWindow(ctx);
  watchApprovals(ctx);
  enableUpdates(ctx);
  createTray(ctx);
  createMenu(ctx);
  registerShortcut(ctx);
  broadcast(ctx, ctx.service.snapshot());
  // Keep the first full-history verification and stale temp cleanup off the launch path.
  setTimeout(() => {
    pruneStaleUpdates();
    pruneInterruptedUpdates();
    if (!ctx.quitting) void checkBackups(ctx);
  }, 3000).unref();
  scheduleBackups(ctx);
  watchPower(ctx);
  registerLifecycleEvents(ctx);
}

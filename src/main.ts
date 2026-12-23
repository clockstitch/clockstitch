import { profileId, pruneProfiles, saveProfile } from './helper-profiles';
import { assistantSetup, skillRequest } from './assistant-setup';
import { installAssistant } from './assistant-install';
import { ApprovalAlert } from './approval-alert';
import skill from '../skills/clockstitch/SKILL.md';
import { awayHandler } from './away';
import { profileDir, databasePath } from './profile';
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  Notification,
  screen,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  net,
  ipcMain,
  dialog,
  clipboard,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  closeSync,
  openSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  rmdirSync,
  lstatSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  existsSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as originalFs } from 'node:original-fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Tracker } from './store';
import { Service } from './service';
import { LocalBridge } from './bridge';
import { BackupClient } from './backup-client';
import { BudgetMonitor } from './budget-monitor';
import type { AlertDelivery, AlertPermission } from './budget';
import { billingQuerySchema, reportExportSchema } from './billing-model';
import { dateKey, hasBillableProject } from './billing';
import { InstallError, ManualInstallError, Updates, releases } from './updates';
import { macUpdate, windowsUpdate } from './install-update';
import { publicKeys } from './update-key.json';
import { isDamagedDatabase, recoverDatabase } from './recovery';
import {
  sanitizeLabel,
  type DataPatch,
  type State,
  type StateUpdate,
  type Setup,
  type BackupTask,
  type BackupReply,
  type TransferResult,
} from './model';

const mac = process.platform === 'darwin';
const override = process.env.CLOCKSTITCH_DATA_DIR;
const root = (process.platform === 'win32' && process.env.LOCALAPPDATA) || app.getPath('appData');
const dir = resolve(profileDir(root, override));
// Check before opening the tracker creates a new database.
const existingProfile = existsSync(databasePath(dir));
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
  app.on('second-instance', () => showMain());
  app
    .whenReady()
    .then(boot)
    .catch((e) => {
      dialog.showErrorBox('Unable to open Clockstitch', e.message);
      app.quit();
    });
}
let main: BrowserWindow, mini: BrowserWindow | undefined, tray: Tray;
let service: Service, bridge: LocalBridge;
let backups: BackupClient;
let budgets: BudgetMonitor;
let desktopUnavailable = false;
let testingAlert: Promise<AlertDelivery> | undefined;
let budgetTimer: ReturnType<typeof setTimeout> | undefined;
let backupTimer: ReturnType<typeof setInterval> | undefined;
let quitting = false;
let miniBlurredAt = 0;
let miniReady = false;
let miniRequested = false;
function hideMini() {
  miniRequested = false;
  if (mini && !mini.isDestroyed()) mini.hide();
}
const themeColor = () => (nativeTheme.shouldUseDarkColors ? '#131722' : '#f6f7fb');
const boundsFile = join(dir, 'window-state.json');
function saveMainBounds(w: BrowserWindow) {
  const state = JSON.stringify({ ...w.getNormalBounds(), maximized: w.isMaximized() });
  // Readers opened before the rename must keep the previous complete snapshot.
  const temp = boundsFile + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, state);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, boundsFile);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
function loadMainBounds() {
  const fallback = { width: 1056, height: 754 };
  try {
    const saved = JSON.parse(readFileSync(boundsFile, 'utf8'));
    if (
      typeof saved?.width !== 'number' ||
      typeof saved?.height !== 'number' ||
      saved.width < 680 ||
      saved.height < 520
    )
      return fallback;
    if (typeof saved.x === 'number' && typeof saved.y === 'number') {
      const area = screen.getDisplayMatching({
        x: Math.round(saved.x),
        y: Math.round(saved.y),
        width: Math.round(saved.width),
        height: Math.round(saved.height),
      }).workArea;
      const width = Math.min(Math.round(saved.width), area.width);
      const height = Math.min(Math.round(saved.height), area.height);
      const x = Math.max(area.x, Math.min(Math.round(saved.x), area.x + area.width - width));
      const y = Math.max(area.y, Math.min(Math.round(saved.y), area.y + area.height - height));
      return { x, y, width, height, maximized: saved.maximized === true };
    }
    return { width: Math.round(saved.width), height: Math.round(saved.height) };
  } catch {
    return fallback;
  }
}
function pruneStaleUpdates() {
  try {
    const temp = app.getPath('temp');
    const cutoff = Date.now() - 24 * 3600000;
    for (const name of readdirSync(temp)) {
      if (!/^clockstitch-update-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const path = join(temp, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.mtimeMs >= cutoff) continue;
        const files = readdirSync(path);
        if (files.length === 1 && ['Clockstitch-Setup.exe', 'Clockstitch.dmg'].includes(files[0])) {
          const installer = join(path, files[0]);
          if (lstatSync(installer).isFile()) unlinkSync(installer);
        }
        rmdirSync(path);
      } catch {
        /* Ignore files currently in use. */
      }
    }
  } catch {
    /* Temp directory cleanup is best-effort. */
  }
}
// Appearance belongs to this device, independently of tracker backups.
const themePath = join(dir, 'appearance.txt');
function isTheme(value: unknown): value is Electron.NativeTheme['themeSource'] {
  return value === 'system' || value === 'dark' || value === 'light';
}
const documentUrl = 'app://clockstitch/index.html';
function registerAssets() {
  const files = new Map(
    [
      'index.html',
      'style.css',
      'ui.js',
      'mark.svg',
      'sora.woff2',
      'mulish.woff2',
      'jetbrains-mono.woff2',
    ].map((name) => ['app://clockstitch/' + name, pathToFileURL(join(__dirname, name)).href]),
  );
  protocol.handle('app', (request) => {
    const file = files.get(request.url.split('#')[0]);
    return file && request.method === 'GET' ? net.fetch(file) : new Response(null, { status: 404 });
  });
}
function recordFailure(kind: string) {
  // Only internal process categories, never error messages, paths or tracker data.
  try {
    const file = join(dir, 'diagnostics.log');
    if (existsSync(file) && lstatSync(file).size > 65536) renameSync(file, file + '.old');
    appendFileSync(file, new Date().toISOString() + ' ' + kind + '\n', { mode: 0o600 });
  } catch {
    /* Diagnostics are best effort. */
  }
}
const loginOptions = { args: ['--hidden'] };
function loginEnabled() {
  return app.isPackaged && app.getLoginItemSettings(loginOptions).openAtLogin;
}

function setup(): Setup {
  return {
    existingProfile,
    login: loginEnabled(),
    installed: app.isPackaged,
    moveToApplications: mac && app.isPackaged && !app.isInApplicationsFolder(),
    theme: nativeTheme.themeSource,
    path: dir,
  };
}
function showMain(view?: string) {
  if (!main || main.isDestroyed()) return;
  hideMini();
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
  if (view) main.webContents.send('page', view);
}
function showMini(fromTray = false) {
  if (service.snapshot().pending) {
    showMain();
    return;
  }
  if (mini && !mini.isDestroyed() && (miniRequested || mini.isVisible())) {
    hideMini();
    return;
  }
  if (fromTray && Date.now() - miniBlurredAt < 250) return;
  if (!mini || mini.isDestroyed()) {
    miniReady = false;
    const panel = windowFor(true);
    mini = panel;
    panel.once('closed', () => {
      if (mini === panel) {
        mini = undefined;
        miniRequested = false;
      }
    });
    panel.once('ready-to-show', () => {
      if (quitting || mini !== panel || panel.isDestroyed()) return;
      miniReady = true;
      if (!miniRequested) return;
      miniRequested = false;
      showMini();
    });
  }
  if (!miniReady) {
    miniRequested = true;
    return;
  }
  const rect = tray.getBounds();
  const point = rect.width
    ? { x: rect.x + Math.round(rect.width / 2), y: rect.y + Math.round(rect.height / 2) }
    : screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const width = Math.min(area.width - 12, 404);
  const height = Math.min(
    area.height - 12,
    Math.max(285, 216 + 58 * service.snapshot().projects.filter((p) => !p.archived).length),
    700,
  );
  const clamp = (n: number, v: number, range: number, size: number) =>
    Math.round(Math.min(v + range - size - 6, Math.max(v + 6, n)));
  mini.setBounds({
    width,
    height,
    x: clamp(point.x - width / 2, area.x, area.width, width),
    y: clamp(
      point.y < area.y + area.height / 2 ? point.y + 18 : point.y - height - 18,
      area.y,
      area.height,
      height,
    ),
  });
  mini.show();
  mini.focus();
}
function windowFor(compact: boolean) {
  const bounds = compact ? undefined : loadMainBounds();
  const w = new BrowserWindow({
    title: 'Clockstitch',
    show: false,
    backgroundColor: themeColor(),
    ...(!mac && { icon: join(__dirname, 'mark.ico') }),
    autoHideMenuBar: true,
    ...(compact
      ? {
          width: 404,
          height: 510,
          ...(mac && { type: 'panel' as const }),
          frame: false,
          resizable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          fullscreenable: false,
          minimizable: false,
          maximizable: false,
        }
      : { ...bounds, minWidth: 680, minHeight: 520 }),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });
  let recoveredAt = 0;
  w.webContents.on('render-process-gone', (_, details) => {
    if (quitting || w.isDestroyed()) return;
    recordFailure('renderer ' + details.reason);
    if (Date.now() - recoveredAt < 60000) {
      dialog.showErrorBox(
        'Clockstitch needs to restart',
        'The window stopped responding again. Quit Clockstitch and reopen it. Saved time is on this computer.',
      );
      return;
    }
    recoveredAt = Date.now();
    w.webContents.reload();
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('will-attach-webview', (e) => e.preventDefault());
  w.webContents.session.setPermissionRequestHandler((_wc, _p, reply) => reply(false));
  w.webContents.session.setPermissionCheckHandler(() => false);
  w.on('close', (e) => {
    if (!flushed) {
      e.preventDefault();
      if (!quitting) w.hide();
    }
  });
  if (compact) {
    if (mac) {
      w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      w.setAlwaysOnTop(true, 'pop-up-menu');
    }
    w.on('blur', () => {
      if (!quitting) {
        miniBlurredAt = Date.now();
        w.hide();
      }
    });
  } else {
    let saveBoundsTimer: ReturnType<typeof setTimeout> | undefined;
    const persistBounds = () => {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = setTimeout(() => {
        if (w.isDestroyed() || w.isMinimized() || w.isFullScreen()) return;
        try {
          saveMainBounds(w);
        } catch {
          /* Ignore transient filesystem errors. */
        }
      }, 300);
    };
    w.on('resize', persistBounds);
    w.on('move', persistBounds);
    w.on('maximize', persistBounds);
    w.on('unmaximize', persistBounds);
    w.once('ready-to-show', () => {
      if (
        process.argv.includes('--hidden') ||
        (mac && app.isPackaged && app.getLoginItemSettings().wasOpenedAtLogin)
      )
        return;
      if (bounds && 'maximized' in bounds && bounds.maximized) w.maximize();
      showMain();
    });
  }
  void w.loadURL(documentUrl + (compact ? '#tray' : '#main'));
  return w;
}
function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
  if (
    ![main, mini].some((w) => w && !w.isDestroyed() && event.sender === w.webContents) ||
    event.senderFrame !== event.sender.mainFrame ||
    event.senderFrame.url.split('#')[0] !== documentUrl
  )
    throw Error('Invalid sender.');
}
const trayImages = new Map<number, Electron.NativeImage>();
function trayImage(count: number) {
  const key = mac ? 0 : Math.min(count, 10);
  const cached = trayImages.get(key);
  if (cached) return cached;
  const file = mac ? 'trayTemplate.png' : 'tray-' + key + '.ico';
  const image = nativeImage.createFromPath(join(__dirname, file));
  if (mac) image.setTemplateImage(true);
  trayImages.set(key, image);
  return image;
}
let previousCount = -1;
let queuedTray: ReturnType<typeof setTimeout> | undefined;
function updateTray(count: number) {
  // Coalesce rapid changes before updating the native status area.
  clearTimeout(queuedTray);
  if (count === previousCount) return;
  queuedTray = setTimeout(() => {
    const n = count;
    if (quitting || tray.isDestroyed()) return;
    if (!mac) tray.setImage(trayImage(n));
    tray.setToolTip(`Clockstitch · ${n} running`);
    if (mac) tray.setTitle(n ? ' ' + n : '');
    previousCount = n;
  }, 100);
}
let lastProfiles: string | undefined;
function broadcast(state: State, patch?: DataPatch) {
  const ids = (state.clients ?? []).map((c) => c.id);
  const profiles = ids.join(',');
  if (profiles !== lastProfiles) {
    try {
      pruneProfiles(
        dir,
        ids.map((id) => service.connectionCode(id)),
      );
      lastProfiles = profiles;
    } catch {
      // Authorization is revoked in SQLite first. Retry cleanup on the next change.
      console.error('Could not clean up inactive helper profiles.');
    }
  }
  const update: StateUpdate = patch
    ? { revision: state.revision, pending: state.pending, activity: state.activity, ...patch }
    : state;
  for (const w of [main, mini]) if (w && !w.isDestroyed()) w.webContents.send('state', update);
  bridge.sync(ids.length > 0);
  if (!quitting) void budgets.tick();
  updateTray(state.entries.filter((e) => e.end === null).length);
  approvals.update(state);
}
// Requests must never take the focus. The user opens them from the notification.
const approvals = new ApprovalAlert({
  focused: () => !!main && !main.isDestroyed() && main.isFocused(),
  open: () => {
    if (!quitting) showMain();
  },
  reveal() {
    if (quitting || main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    main.showInactive();
  },
  attention(on) {
    if (main.isDestroyed()) return;
    if (!mac) return main.flashFrame(on);
    if (on) app.dock?.bounce('informational');
    app.dock?.setBadge(on ? '1' : '');
  },
  notify(title, body) {
    try {
      if (!Notification.isSupported()) return;
      const notice = new Notification({ title, body });
      notice.show();
      return {
        onClick: (listener) => notice.on('click', listener),
        onFailed: (listener) => notice.on('failed', listener),
        close: () => notice.close(),
      };
    } catch {
      return;
    }
  },
  permission: checkAlertPermission,
});
async function checkBackups() {
  const { status, error } = await backups
    .run({ kind: 'automatic' })
    .catch(() => ({ error: 'Automatic backups unavailable.', status: undefined }));
  if ((status || error) && !quitting && !main.isDestroyed())
    main.webContents.send(
      'backups',
      error ? { items: status?.items ?? [], warning: error, destination: status?.destination } : status,
    );
}
let choosingDestination = false;
async function changeDestination(stop: boolean): Promise<BackupReply> {
  if (choosingDestination) throw Error('Finish choosing a backup folder first.');
  choosingDestination = true;
  try {
    let folder: string | null = null;
    let cleanup = false;
    if (!stop) {
      const current = (await backups.run({ kind: 'list' })).status?.destination;
      const picked = await dialog.showOpenDialog(main, {
        title: 'Choose a private folder for backup copies',
        defaultPath: current?.folder && existsSync(current.folder) ? current.folder : undefined,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || !picked.filePaths.length || quitting) return {};
      folder = picked.filePaths[0];
      const { response, checkboxChecked } = await dialog.showMessageBox(main, {
        type: 'question',
        message: 'Save backup copies in this folder?',
        checkboxLabel: 'Clean up older automatic copies from this device (recommended)',
        checkboxChecked: current?.folder ? current.cleanup : true,
        detail:
          folder +
          '\n\nClockstitch will create a backup now and copy each new backup here. Files include notes and any rates, even when financial amounts are hidden. Clockstitch does not encrypt them. Anyone with folder access can read them. With cleanup on, Clockstitch keeps the five newest automatic copies and one per day for seven prior active days. It never removes manual or safety copies.',
        buttons: ['Cancel', 'Save copies'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1 || quitting) return {};
      cleanup = checkboxChecked;
    }
    return await backups.run({ kind: 'destination', folder, cleanup });
  } finally {
    choosingDestination = false;
  }
}
let confirmingDelete = false;
async function handleBackup(task: BackupTask): Promise<BackupReply> {
  try {
    switch (task.kind) {
      case 'chooseDestination':
      case 'stopCopies':
        return await changeDestination(task.kind === 'stopCopies');
      case 'list':
      case 'create':
        return await backups.run({ kind: task.kind });
      case 'delete': {
        if (confirmingDelete) throw Error('Finish the current deletion first.');
        confirmingDelete = true;
        try {
          const { status, error } = await backups.run({ kind: 'list' });
          if (error) return { error };
          const item = status?.items.find((row) => row.file === task.file);
          if (!item || item.kind === 'auto') throw Error('Choose a manual or safety backup.');
          const labels = {
            manual: 'Manual',
            safety: 'Before restore',
            import: 'Before import',
            upgrade: 'Before update',
          };
          const { response } = await dialog.showMessageBox(main, {
            type: 'warning',
            message: 'Delete this backup?',
            detail:
              labels[item.kind] +
              ' · ' +
              new Date(item.created).toLocaleString() +
              '\n' +
              item.file +
              '\n\nThis permanently deletes the backup file. Your current projects and time entries stay in place.',
            buttons: ['Cancel', 'Delete backup'],
            defaultId: 0,
            cancelId: 0,
          });
          if (response !== 1 || quitting) return {};
          return await backups.run({ kind: 'delete', file: item.file });
        } finally {
          confirmingDelete = false;
        }
      }
      case 'folder': {
        const result = await backups.run({ kind: 'folder' });
        if (result.error) return result;
        if (await shell.openPath(backups.folder)) throw Error('Could not open the Backups folder.');
        return {};
      }
      case 'preview':
        return await backups.run({ kind: 'preview', file: task.file, revision: service.snapshot().revision });
      case 'browse': {
        const destination = (await backups.run({ kind: 'list' })).status?.destination?.folder;
        const result = await dialog.showOpenDialog(main, {
          title: 'Choose a Clockstitch backup',
          defaultPath: destination && existsSync(destination) ? destination : backups.folder,
          properties: ['openFile'],
          filters: [{ name: 'Clockstitch backups', extensions: ['sqlite'] }],
        });
        if (result.canceled || !result.filePaths.length) return {};
        return await backups.run({
          kind: 'external',
          file: result.filePaths[0],
          revision: service.snapshot().revision,
        });
      }
      case 'restore': {
        let result: BackupReply = {};
        await service.restoreWith(async (revision) => {
          result = await backups.run({ kind: 'restore', revision, token: task.token, resume: task.resume });
          if (!result.restored) throw Error(result.error || 'Restore failed.');
        });
        return result;
      }
      default:
        throw Error('Unsupported backup operation.');
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Backup operation failed.',
    };
  }
}
let transferring = false;
async function transfer(
  op: 'import' | 'export',
  remote?: AbortSignal,
  clientId?: number,
): Promise<TransferResult> {
  if (transferring || quitting || service.snapshot().pending)
    return { error: 'Finish the current request first.' };
  const revoked = () => quitting || (!!remote && (remote.aborted || !service.canRequest(clientId)));
  if (revoked()) return { canceled: true };
  transferring = true;
  const filters = [{ name: 'CSV', extensions: ['csv'] }];
  try {
    if (op === 'export') {
      const result = await dialog.showSaveDialog(main, {
        title: 'Export projects and time entries including notes',
        defaultPath: 'Clockstitch.csv',
        filters,
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      if (revoked()) return { canceled: true };
      const reply = await backups.run({ kind: 'csv-write', file: result.filePath });
      return { counts: reply.transfer, error: reply.error };
    }
    const picked = await dialog.showOpenDialog(main, {
      title: 'Import projects and time entries',
      filters,
      properties: ['openFile'],
    });
    if (revoked() || picked.canceled || !picked.filePaths.length) return { canceled: true };
    const revision = service.snapshot().revision;
    const preview = await backups.run({ kind: 'csv-read', file: picked.filePaths[0] });
    if (revoked()) return { canceled: true };
    if (!preview.transfer) return { error: preview.error || 'Cannot read this file.' };
    const counts = preview.transfer;
    if (!counts.projects && !counts.sessions) return { counts };
    const confirm = await dialog.showMessageBox(main, {
      type: 'question',
      message: 'Import this CSV?',
      detail: `New projects: ${counts.projects}\nNew time entries: ${counts.sessions}\nDuplicates skipped: ${counts.skipped}\n\nClockstitch will save a “Before import” backup first. Imported timers will be stopped. Existing data stays in place.`,
      buttons: ['Cancel', 'Import'],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirm.response !== 1 || revoked()) return { canceled: true };
    let backupStatus: BackupReply['status'];
    try {
      await service.restoreWith(async (current) => {
        if (current !== revision) throw Error('Clockstitch changed. Review the CSV again.');
        const result = await backups.run({ kind: 'csv-commit' });
        backupStatus = result.status;
        if (!result.transfer) throw Error(result.error || 'Import failed.');
      });
    } finally {
      if (backupStatus && !quitting && !main.isDestroyed()) main.webContents.send('backups', backupStatus);
    }
    return { counts };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Could not complete transfer.' };
  } finally {
    transferring = false;
    if (op === 'import' && !quitting) await backups.run({ kind: 'csv-cancel' }).catch(() => {});
  }
}
async function requestedTransfer(op: 'import' | 'export', signal: AbortSignal, clientId?: number) {
  const result = await transfer(op, signal, clientId);
  if (result.error) {
    void dialog.showMessageBox(main, { type: 'error', message: 'CSV transfer failed', detail: result.error });
    throw Error('CSV transfer failed. Check Clockstitch for details.');
  }
  return result.counts ?? { canceled: true };
}
function openTracker() {
  const store = new Tracker(databasePath(dir));
  try {
    service = new Service(store, broadcast, undefined, requestedTransfer);
  } catch (e) {
    store.close();
    throw e;
  }
}
function recoverOnLaunch() {
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    message: 'Clockstitch can’t read the local database.',
    detail:
      'You can choose a local backup and review it before restoring. Clockstitch will keep the damaged files in a separate Recovery folder.',
    buttons: ['Quit', 'Choose a backup…'],
    defaultId: 0,
    cancelId: 0,
  });
  if (choice !== 1) return false;
  const files = dialog.showOpenDialogSync({
    title: 'Choose a Clockstitch backup',
    defaultPath: join(dir, 'Backups'),
    properties: ['openFile'],
    filters: [{ name: 'Clockstitch backups', extensions: ['sqlite'] }],
  });
  if (!files?.length) return false;
  return recoverDatabase(dir, files[0], (source) => {
    const { projects } = source.data;
    const running = source.running.size;
    const result = dialog.showMessageBoxSync({
      type: 'warning',
      message: 'Restore the backup from ' + new Date(source.created).toLocaleString() + '?',
      detail: [
        projects.length + ' projects · ' + source.sessions + ' time entries',
        'Clockstitch will keep the damaged database files in a new Recovery folder inside ' +
          dir +
          ' and restore your data with local connector access off.',
        running
          ? 'Running timers in the backup (' +
            running +
            ') will end at the backup time. “Restore and keep running” also counts all time since the backup.'
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      buttons: ['Cancel', 'Restore backup', ...(running ? ['Restore and keep running'] : [])],
      defaultId: 0,
      cancelId: 0,
    });
    return result === 1 ? 'stop' : result === 2 ? 'resume' : 'cancel';
  });
}
function enableUpdates() {
  const updates = new Updates({
    current: app.getVersion(),
    restartFailed: process.argv.includes('--update-failed'),
    publicKeys,
    windows: !mac,
    cache: join(dir, 'Updates'),
    floorFile: join(dir, 'update-floor.json'),
    change(status) {
      if (quitting || main.isDestroyed()) return;
      main.webContents.send('update-status', status);
    },
    async install(file, version, expires) {
      const restart = async (options: { execPath: string; args: string[] }) => {
        // Recheck after staging. A connector or a transfer may have started during the download.
        if (quitting || transferring || choosingDestination || confirmingDelete || service.snapshot().pending)
          throw new InstallError('Finish the pending request, then try the update again.');
        try {
          await prepareToQuit();
          if (Date.now() >= expires) throw new InstallError('The update expired.');
          app.relaunch(options);
        } catch (error) {
          // No relaunch was armed. Resume normal operation and let the caller
          // remove the staged update and report the failure in the banner.
          quitting = false;
          backupTimer = setInterval(checkBackups, 30_000);
          bridge.sync(!!service.snapshot().clients?.length);
          throw error;
        }
        // An armed relaunch cannot be cancelled. Run the will-quit cleanup
        // explicitly, then exit even if a window would veto a normal quit.
        try {
          closeResources();
        } catch (error) {
          console.error(error);
        } finally {
          app.exit(0);
        }
      };
      if (!app.isPackaged)
        throw new ManualInstallError('Only installed copies of Clockstitch can restart to update.');
      if (mac) {
        // Remove the staged app.asar as a file, not Electron's virtual directory.
        await macUpdate(file, process.execPath, version, restart, { remove: originalFs.rm });
      } else await restart(windowsUpdate(file, process.execPath, process.env.LOCALAPPDATA ?? ''));
    },
  });
  ipcMain.handle('updates', async (e, op) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window.');
    if (op === 'status') return updates.status();
    if (op === 'releases' && updates.status().manualDownload) {
      // Only open the built-in release page, never a renderer or manifest URL.
      try {
        await shell.openExternal(releases);
      } catch {
        dialog.showErrorBox('Could not open GitHub Releases', 'Visit ' + releases);
      }
      return updates.status();
    }
    if (op !== 'check' && op !== 'install') throw Error('Unknown update operation.');
    return updates.run(op);
  });
  if (app.isPackaged && process.env.CLOCKSTITCH_NO_UPDATE_CHECK !== '1') {
    const check = () => {
      if (!quitting) void updates.run('check');
    };
    setTimeout(check, 30000).unref();
    setInterval(check, 6 * 3600000).unref();
  }
}
const notificationId = 'app.clockstitch.timetracker';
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

function checkAlertPermission() {
  permissionCheck ??= nativePermission().finally(() => {
    permissionCheck = undefined;
  });
  return permissionCheck;
}

async function testAlert(): Promise<AlertDelivery> {
  const permission = await checkAlertPermission();
  if (permission === 'disabled' || permission === 'quiet') return permission;
  if (quitting) return 'unavailable';
  const result = await desktopBudgetAlert(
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

function desktopBudgetAlert(title: string, body: string, test = false): Promise<AlertDelivery> {
  return new Promise((resolve) => {
    // OS permission prompts can outlive the editor. Never block a save or a timer.
    const timeout = setTimeout(() => resolve('unconfirmed'), 30000);
    timeout.unref();
    function finish(result: 'sent' | 'unavailable') {
      clearTimeout(timeout);
      resolve(result);
      if (result === 'unavailable') console.error('Desktop budget notification unavailable.');
      if (quitting || desktopUnavailable === (result === 'unavailable')) return;
      desktopUnavailable = result === 'unavailable';
      if (budgets.current && !main.isDestroyed())
        main.webContents.send('budget-update', { ...budgets.current, alerts: [], desktopUnavailable });
    }
    try {
      if (!Notification.isSupported()) return finish('unavailable');
      const notification = new Notification({ title, body });
      notification.once('show', () => finish('sent'));
      notification.once('failed', () => finish('unavailable'));
      if (!test)
        notification.on('click', () => {
          if (!quitting) showMain('timers');
        });
      notification.show();
    } catch {
      finish('unavailable');
    }
  });
}
function boot() {
  registerAssets();
  app.on('child-process-gone', (_, details) => recordFailure(details.type + ' ' + details.reason));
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
  ipcMain.handle('login', (e, enabled: unknown) => {
    trusted(e);
    if (e.sender !== main.webContents || typeof enabled !== 'boolean' || !app.isPackaged)
      throw Error('Install Clockstitch first.');
    app.setLoginItemSettings({ ...loginOptions, openAtLogin: enabled });
    return loginEnabled();
  });
  ipcMain.handle('move-to-applications', (e) => {
    trusted(e);
    if (
      !mac ||
      e.sender !== main.webContents ||
      !app.isPackaged ||
      app.isInApplicationsFolder() ||
      transferring ||
      service.snapshot().pending
    )
      return false;
    return app.moveToApplicationsFolder();
  });
  try {
    const saved = readFileSync(themePath, 'utf8').trim();
    if (isTheme(saved)) nativeTheme.themeSource = saved;
  } catch {
    // First launch or an unavailable preference file uses the system appearance.
    nativeTheme.themeSource = 'system';
  }
  ipcMain.handle('set-theme', (e, theme: unknown) => {
    trusted(e);
    if (e.sender !== main.webContents || !isTheme(theme)) throw Error('Invalid appearance setting.');
    writeFileSync(themePath, theme, { mode: 0o600 });
    nativeTheme.themeSource = theme;
  });
  try {
    openTracker();
  } catch (error) {
    if (!isDamagedDatabase(error)) throw error;
    if (!recoverOnLaunch()) {
      app.quit();
      return;
    }
    openTracker();
  }
  backups = new BackupClient(dir);
  budgets = new BudgetMonitor({
    clock: Date.now,
    schedule(delay) {
      clearTimeout(budgetTimer);
      if (delay !== undefined && !quitting) {
        budgetTimer = setTimeout(() => {
          if (!quitting) void budgets.tick();
        }, delay);
        budgetTimer.unref();
      }
    },
    snapshot: () => service.snapshot(),
    load: async (now) => (await backups.run({ kind: 'meters', now })).meters,
    claim: (keys) => service.claimBudgetAlerts(keys),
    publish(update) {
      if (quitting) return;
      for (const alert of update.alerts) {
        if (!alert.desktop) continue;
        const project = service.snapshot().projects.find((p) => p.id === alert.projectId);
        if (project)
          void desktopBudgetAlert(
            (sanitizeLabel(project.name) || 'Project') + ' · Hour budget',
            alert.message,
          );
      }
      for (const w of [main, mini])
        if (w && !w.isDestroyed()) w.webContents.send('budget-update', { ...update, desktopUnavailable });
    },
  });
  let firstBudgetRead = true;
  ipcMain.handle('budgets', (e) => {
    trusted(e);
    // Catch up on a startup alert once. Reloading a renderer or opening
    // the mini timer should only restore the meters.
    const initial = firstBudgetRead && e.sender === main.webContents;
    if (initial) firstBudgetRead = false;
    const update = budgets.current;
    if (!update) return;
    return { ...update, desktopUnavailable, alerts: initial ? update.alerts : [] };
  });
  function alertEditor(e: IpcMainInvokeEvent) {
    trusted(e);
    if (e.sender !== main.webContents || quitting) throw Error('Use the main window to test alerts.');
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
    testingAlert ??= testAlert().finally(() => {
      testingAlert = undefined;
    });
    return testingAlert;
  });
  ipcMain.handle('billing-report', async (e, request, revision) => {
    trusted(e);
    if (e.sender !== main.webContents || quitting) throw Error('Use the main window for reports.');
    if (service.snapshot().revision !== revision) throw Error('History changed');
    const query = billingQuerySchema.parse(request);
    const reply = await backups.run({ kind: 'billing-report', query });
    if (service.snapshot().revision !== revision) throw Error('History changed');
    if (!reply.report) throw Error('Could not calculate this report.');
    return reply.report;
  });
  ipcMain.handle('billing-csv', async (e, request, revision): Promise<TransferResult> => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window for billing CSV.');
    const state = service.snapshot();
    if (transferring || quitting || state.pending) return { error: 'Finish the current request first.' };
    if (state.revision !== revision) return { error: 'The report changed. Try again.' };
    const { trackingOnly: requestedTime, ...query } = reportExportSchema.parse(request);
    // Never expand the export chosen in the window if a policy changes at midnight.
    const trackingOnly = requestedTime || !hasBillableProject(state, Date.now());
    const hidden = !!state.billing?.hideAmounts;
    transferring = true;
    try {
      const result = await dialog.showSaveDialog(main, {
        title: trackingOnly
          ? 'Export tracked time'
          : hidden
            ? 'Export billing hours only'
            : 'Export billing hours, rates and amounts',
        defaultPath:
          'Clockstitch-' +
          (trackingOnly ? 'time-' : hidden ? 'hours-' : 'billing-') +
          query.period +
          '-' +
          dateKey(query.day) +
          '.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (result.canceled || !result.filePath || quitting) return { canceled: true };
      if (service.snapshot().revision !== revision)
        return { error: 'The report changed. Review it and try again.' };
      const reply = await backups.run({
        kind: 'billing-csv',
        query,
        file: result.filePath,
        hidden,
        trackingOnly,
      });
      return reply.error ? { error: reply.error } : {};
    } catch {
      return { error: 'Could not export this report. Try another folder.' };
    } finally {
      transferring = false;
    }
  });
  ipcMain.handle('transfer', (e, op) => {
    trusted(e);
    if (e.sender !== main.webContents || (op !== 'import' && op !== 'export'))
      throw Error('Use the main window for CSV.');
    return transfer(op);
  });
  ipcMain.handle('backup', (e, task: BackupTask) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window to manage backups.');
    if (quitting) return { error: 'Clockstitch is closing.' };
    return handleBackup(task).then((reply) => {
      if (reply.status && task.kind !== 'list' && !quitting && !main.isDestroyed())
        main.webContents.send('backups', reply.status);
      return reply;
    });
  });
  bridge = new LocalBridge(dir, service, (error) => {
    const s = service.snapshot();
    if (s.clients?.length) {
      try {
        service.dispatch(s.revision, { kind: 'disconnectAll' });
      } catch {
        /* Restore or concurrent state change will sync connector state. */
      }
    }
    dialog.showErrorBox('Unable to enable local access', error.message);
  });
  ipcMain.handle('snapshot', (e, knownRevision) => {
    trusted(e);
    const state = service.snapshot();
    return state.revision === knownRevision ? undefined : state;
  });
  ipcMain.handle('history', (e, day, revision, format) => {
    trusted(e);
    const entries = service.history(day, revision);
    if (format !== 'blocks' || !entries.length) return entries;
    // Copy strings through the isolated preload instead of thousands of
    // individual objects. Bound each string, even on busy weeks.
    const blocks: string[] = [];
    for (let i = 0; i < entries.length; i += 512) blocks.push(JSON.stringify(entries.slice(i, i + 512)));
    return { blocks };
  });
  ipcMain.handle('edit-bounds', (e, projectId, entryId, start, end, revision) => {
    trusted(e);
    return service.editBounds(projectId, entryId, start, end, revision);
  });
  ipcMain.handle('setup', (e) => {
    trusted(e);
    return setup();
  });
  ipcMain.handle('open-data-folder', async (e) => {
    trusted(e);
    return (await shell.openPath(dir)) === '';
  });
  ipcMain.handle('check-helper', async (e, client: number) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window to test an assistant.');
    const code = service.connectionCode(client);
    saveProfile(dir, code);
    const script = join(app.isPackaged ? process.resourcesPath : __dirname, 'connector.cjs');
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [script, '--profile', profileId(code), 'ping'],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLOCKSTITCH_DATA_DIR: dir },
        timeout: 8000,
        windowsHide: true,
      },
    );
    if (JSON.parse(stdout).ok !== true) throw Error('Invalid local response.');
  });
  ipcMain.handle('copy', (e, key: unknown, client: number) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window to copy setup instructions.');
    const code = service.connectionCode(client);
    const assistant = service.snapshot().clients?.find((c) => c.id === client)?.assistant;
    if (key === 'skill') clipboard.writeText(assistant === 'grok' ? skillRequest(skill) : skill);
    else if (key === 'mcp' || key === 'prompt' || key === 'helper') {
      saveProfile(dir, code);
      const base = app.isPackaged ? process.resourcesPath : __dirname;
      const instructions = assistantSetup(
        mac,
        base,
        process.execPath,
        dir,
        code,
        assistant,
        process.env.LOCALAPPDATA,
      );
      clipboard.writeText(instructions[key]);
    } else throw Error('Unknown setup option.');
  });
  ipcMain.handle('activity', (e, limit) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window to review activity.');
    return service.activityPage(limit);
  });
  ipcMain.handle('preview-undo', (e, scope, revision) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window to review activity.');
    return service.previewUndo(scope, revision);
  });
  ipcMain.handle('install-assistant', (e, client: number) => {
    trusted(e);
    if (e.sender !== main.webContents) throw Error('Use the main window to set up an assistant.');
    const code = service.connectionCode(client);
    saveProfile(dir, code);
    const base = app.isPackaged ? process.resourcesPath : __dirname;
    return installAssistant(
      shell,
      dir,
      app.getVersion(),
      service.snapshot().clients!.find((c) => c.id === client)!,
      assistantSetup(mac, base, process.execPath, dir, code),
    );
  });
  ipcMain.handle('act', (e, rev, action) => {
    trusted(e);
    if (quitting) return { error: 'Clockstitch is closing.' };
    try {
      service.dispatch(rev, action);
      return {};
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Could not save changes.' };
    }
  });
  ipcMain.on('show', (e, page) => {
    trusted(e);
    if (page === 'tray') showMini();
    else showMain(page);
  });
  ipcMain.on('hide', (e) => {
    trusted(e);
    const window = BrowserWindow.fromWebContents(e.sender);
    if (window === mini) hideMini();
    else window?.hide();
  });
  ipcMain.on('quit', (e) => {
    trusted(e);
    app.quit();
  });
  main = windowFor(false);
  main.on('focus', () => approvals.seen());
  nativeTheme.on('updated', () => {
    const color = themeColor();
    for (const w of [main, mini]) if (w && !w.isDestroyed()) w.setBackgroundColor(color);
  });
  enableUpdates();
  const disconnectAllAssistants = () => {
    const s = service.snapshot();
    if (!s.clients?.length) return;
    try {
      service.dispatch(s.revision, { kind: 'disconnectAll' });
    } catch {
      /* Concurrent update or restore; user can retry. */
    }
  };
  tray = new Tray(trayImage(0));
  tray.on('click', () => showMini(true));
  tray.on('right-click', () =>
    tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Clockstitch', click: () => showMain('timers') },
        { label: 'Time entries', click: () => showMain('history') },
        { label: 'Settings', click: () => showMain('settings') },
        ...(service.snapshot().clients?.length
          ? [
              { type: 'separator' as const },
              { label: 'Disconnect all assistants', click: disconnectAllAssistants },
            ]
          : []),
        { type: 'separator' },
        { label: 'Quit Clockstitch', click: () => app.quit() },
      ]),
    ),
  );
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      mac
        ? [
            {
              label: app.name,
              submenu: [
                { role: 'about' },
                { type: 'separator' },
                { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => showMain('settings') },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' },
              ],
            },
            {
              label: 'Timers',
              submenu: [
                { label: 'Open timers', accelerator: 'CmdOrCtrl+1', click: () => showMain('timers') },
                { label: 'Mini timer', accelerator: 'CmdOrCtrl+Shift+T', click: () => showMini() },
                { type: 'separator' },
                { label: 'Disconnect all assistants', click: disconnectAllAssistants },
              ],
            },
            { label: 'File', submenu: [{ role: 'close' }] },
            { role: 'editMenu' },
            { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
            {
              label: 'Help',
              submenu: [
                { label: 'What’s new', click: () => showMain('highlights') },
                { label: 'Local backups and integrations', click: () => showMain('settings') },
              ],
            },
            { role: 'windowMenu' },
          ]
        : [
            {
              label: 'Clockstitch',
              submenu: [
                { label: 'Open timers', accelerator: 'CmdOrCtrl+1', click: () => showMain('timers') },
                { label: 'Mini timer', accelerator: 'CmdOrCtrl+Shift+T', click: () => showMini() },
                { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => showMain('settings') },
                { type: 'separator' },
                { label: 'Disconnect all assistants', click: disconnectAllAssistants },
                { type: 'separator' },
                { role: 'quit' },
              ],
            },
            { label: 'File', submenu: [{ role: 'close' }] },
            { role: 'editMenu' },
            { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
            {
              label: 'Help',
              submenu: [
                { label: 'What’s new', click: () => showMain('highlights') },
                { label: 'Local backups and integrations', click: () => showMain('settings') },
              ],
            },
            { role: 'windowMenu' },
          ],
    ),
  );
  broadcast(service.snapshot());
  // Keep the first full-history verification and stale temp cleanup off the launch path.
  setTimeout(() => {
    pruneStaleUpdates();
    if (!quitting) void checkBackups();
  }, 3000).unref();
  backupTimer = setInterval(checkBackups, 30_000);
  const shutdown = () => {
    if (!quitting) app.quit();
  };
  powerMonitor.on('shutdown', shutdown);
  // Keep counting by default. Never rewrite time in response to a power event.
  const power = awayHandler(async (from) => {
    if (quitting || main.isDestroyed() || service.snapshot().pending) return;
    const active = service.snapshot().entries.filter((e) => e.end === null && e.start <= from);
    if (!active.length) return;
    showMain();
    const result = await dialog.showMessageBox(main, {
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
    if (!quitting && result.response === 1) showMain('history');
  });
  const trackPower = (event: Parameters<typeof power>[0]) => () => {
    if (!quitting && (event === 'resume' || event === 'unlock-screen')) void budgets.tick();
    void power(event).catch(() => recordFailure('Unable to show the time review prompt'));
  };
  powerMonitor.on('suspend', trackPower('suspend'));
  powerMonitor.on('resume', trackPower('resume'));
  powerMonitor.on('lock-screen', trackPower('lock-screen'));
  powerMonitor.on('unlock-screen', trackPower('unlock-screen'));
  main.on('session-end', shutdown);
  app.on('activate', () => showMain());
}
async function prepareToQuit() {
  quitting = true;
  clearInterval(backupTimer);
  bridge?.stop();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      backups.run({ kind: 'close' }).catch((e) => console.error(e)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          void backups.terminate();
          resolve();
        }, 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function closeResources() {
  approvals.close();
  clearTimeout(budgetTimer);
  budgets?.close();
  bridge?.stop();
  service?.close();
  tray?.destroy();
}
let flushed = false;
app.on('before-quit', (event) => {
  if (flushed || !backupTimer) return;
  event.preventDefault();
  if (quitting) return;
  void prepareToQuit()
    .catch((error) => console.error(error))
    .finally(() => {
      flushed = true;
      app.quit();
    });
});
app.on('will-quit', closeResources);

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  screen,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { documentUrl } from './assets';
import { mac, type Context } from './context';
import { recordFailure } from './diagnostics';

let miniBlurredAt = 0;
let miniReady = false;
let miniRequested = false;

function hideMini(ctx: Context) {
  miniRequested = false;
  if (ctx.mini && !ctx.mini.isDestroyed()) ctx.mini.hide();
}

const themeColor = () => (nativeTheme.shouldUseDarkColors ? '#131722' : '#f6f7fb');

const boundsFile = (ctx: Context) => join(ctx.dir, 'window-state.json');
function saveMainBounds(ctx: Context, w: BrowserWindow) {
  const state = JSON.stringify({ ...w.getNormalBounds(), maximized: w.isMaximized() });
  // Readers opened before the rename must keep the previous complete snapshot.
  const temp = boundsFile(ctx) + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, state);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, boundsFile(ctx));
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function loadMainBounds(ctx: Context) {
  const fallback = { width: 1056, height: 754 };
  try {
    const saved = JSON.parse(readFileSync(boundsFile(ctx), 'utf8'));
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

export function showMain(ctx: Context, view?: string) {
  if (!ctx.main || ctx.main.isDestroyed()) return;
  hideMini(ctx);
  if (ctx.main.isMinimized()) ctx.main.restore();
  ctx.main.show();
  ctx.main.focus();
  if (view) ctx.main.webContents.send('page', view);
}

export function showMini(ctx: Context, fromTray = false) {
  if (ctx.service.snapshot().pending) {
    showMain(ctx);
    return;
  }
  if (ctx.mini && !ctx.mini.isDestroyed() && (miniRequested || ctx.mini.isVisible())) {
    hideMini(ctx);
    return;
  }
  if (fromTray && Date.now() - miniBlurredAt < 250) return;
  if (!ctx.mini || ctx.mini.isDestroyed()) {
    miniReady = false;
    const panel = windowFor(ctx, true);
    ctx.mini = panel;
    panel.once('closed', () => {
      if (ctx.mini === panel) {
        ctx.mini = undefined;
        miniRequested = false;
      }
    });
    panel.once('ready-to-show', () => {
      if (ctx.quitting || ctx.mini !== panel || panel.isDestroyed()) return;
      miniReady = true;
      if (!miniRequested) return;
      miniRequested = false;
      showMini(ctx);
    });
  }
  if (!miniReady) {
    miniRequested = true;
    return;
  }
  const rect = ctx.tray.getBounds();
  const point = rect.width
    ? { x: rect.x + Math.round(rect.width / 2), y: rect.y + Math.round(rect.height / 2) }
    : screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const width = Math.min(area.width - 12, 404);
  const height = Math.min(
    area.height - 12,
    Math.max(285, 216 + 58 * ctx.service.snapshot().projects.filter((p) => !p.archived).length),
    700,
  );
  const clamp = (n: number, v: number, range: number, size: number) =>
    Math.round(Math.min(v + range - size - 6, Math.max(v + 6, n)));
  ctx.mini.setBounds({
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
  ctx.mini.show();
  ctx.mini.focus();
}

function windowFor(ctx: Context, compact: boolean) {
  const bounds = compact ? undefined : loadMainBounds(ctx);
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
    if (ctx.quitting || w.isDestroyed()) return;
    recordFailure(ctx, 'renderer ' + details.reason);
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
    if (!ctx.flushed) {
      e.preventDefault();
      if (!ctx.quitting) w.hide();
    }
  });
  if (compact) {
    if (mac) {
      w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      w.setAlwaysOnTop(true, 'pop-up-menu');
    }
    w.on('blur', () => {
      if (!ctx.quitting) {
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
          saveMainBounds(ctx, w);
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
      showMain(ctx);
    });
  }
  void w.loadURL(documentUrl + (compact ? '#tray' : '#main'));
  return w;
}

// Every IPC handler calls this before reading its arguments.
export function trusted(ctx: Context, event: IpcMainEvent | IpcMainInvokeEvent) {
  if (
    ![ctx.main, ctx.mini].some((w) => w && !w.isDestroyed() && event.sender === w.webContents) ||
    event.senderFrame !== event.sender.mainFrame ||
    event.senderFrame.url.split('#')[0] !== documentUrl
  )
    throw Error('Invalid sender.');
}

export function openMainWindow(ctx: Context) {
  ctx.main = windowFor(ctx, false);
  nativeTheme.on('updated', () => {
    const color = themeColor();
    for (const w of [ctx.main, ctx.mini]) if (w && !w.isDestroyed()) w.setBackgroundColor(color);
  });
}

export function registerWindowIpc(ctx: Context) {
  ipcMain.on('show', (e, page) => {
    trusted(ctx, e);
    if (page === 'tray') showMini(ctx);
    else showMain(ctx, page);
  });
  ipcMain.on('hide', (e) => {
    trusted(ctx, e);
    const window = BrowserWindow.fromWebContents(e.sender);
    if (window === ctx.mini) hideMini(ctx);
    else window?.hide();
  });
}

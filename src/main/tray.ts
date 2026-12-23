import { app, Menu, nativeImage, Tray } from 'electron';
import { join } from 'node:path';
import { disconnectAll } from './assistants';
import { mac, type Context } from './context';
import { showMain, showMini } from './windows';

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
export function updateTray(ctx: Context, count: number) {
  // Coalesce rapid changes before updating the native status area.
  clearTimeout(queuedTray);
  if (count === previousCount) return;
  queuedTray = setTimeout(() => {
    const n = count;
    if (ctx.quitting || ctx.tray.isDestroyed()) return;
    if (!mac) ctx.tray.setImage(trayImage(n));
    ctx.tray.setToolTip(`Clockstitch · ${n} running`);
    if (mac) ctx.tray.setTitle(n ? ' ' + n : '');
    previousCount = n;
  }, 100);
}

export function createTray(ctx: Context) {
  ctx.tray = new Tray(trayImage(0));
  ctx.tray.on('click', () => showMini(ctx, true));
  ctx.tray.on('right-click', () =>
    ctx.tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Clockstitch', click: () => showMain(ctx, 'timers') },
        { label: 'Time entries', click: () => showMain(ctx, 'history') },
        { label: 'Settings', click: () => showMain(ctx, 'settings') },
        ...(ctx.service.snapshot().clients?.length
          ? [
              { type: 'separator' as const },
              { label: 'Disconnect all assistants', click: () => disconnectAll(ctx) },
            ]
          : []),
        { type: 'separator' },
        { label: 'Quit Clockstitch', click: () => app.quit() },
      ]),
    ),
  );
}

export function createMenu(ctx: Context) {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      mac
        ? [
            {
              label: app.name,
              submenu: [
                { role: 'about' },
                { type: 'separator' },
                { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => showMain(ctx, 'settings') },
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
                { label: 'Open timers', accelerator: 'CmdOrCtrl+1', click: () => showMain(ctx, 'timers') },
                { label: 'Mini timer', accelerator: 'CmdOrCtrl+Shift+T', click: () => showMini(ctx) },
                { type: 'separator' },
                { label: 'Disconnect all assistants', click: () => disconnectAll(ctx) },
              ],
            },
            { label: 'File', submenu: [{ role: 'close' }] },
            { role: 'editMenu' },
            { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
            {
              label: 'Help',
              submenu: [
                { label: 'What’s new', click: () => showMain(ctx, 'highlights') },
                { label: 'Local backups and integrations', click: () => showMain(ctx, 'settings') },
              ],
            },
            { role: 'windowMenu' },
          ]
        : [
            {
              label: 'Clockstitch',
              submenu: [
                { label: 'Open timers', accelerator: 'CmdOrCtrl+1', click: () => showMain(ctx, 'timers') },
                { label: 'Mini timer', accelerator: 'CmdOrCtrl+Shift+T', click: () => showMini(ctx) },
                { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => showMain(ctx, 'settings') },
                { type: 'separator' },
                { label: 'Disconnect all assistants', click: () => disconnectAll(ctx) },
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
                { label: 'What’s new', click: () => showMain(ctx, 'highlights') },
                { label: 'Local backups and integrations', click: () => showMain(ctx, 'settings') },
              ],
            },
            { role: 'windowMenu' },
          ],
    ),
  );
}

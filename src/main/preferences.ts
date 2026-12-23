import { app, clipboard, ipcMain, nativeTheme, shell } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDeviceSettings, saveDeviceSettings } from '../device-settings';
import type { Setup } from '../model';
import { mac, type Context } from './context';
import { trusted } from './windows';

// Appearance and device settings belong to this computer, independently of tracker backups.
const themePath = (ctx: Context) => join(ctx.dir, 'appearance.txt');
const devicePath = (ctx: Context) => join(ctx.dir, 'device-settings.json');
function isTheme(value: unknown): value is Electron.NativeTheme['themeSource'] {
  return value === 'system' || value === 'dark' || value === 'light';
}

const loginOptions = { args: ['--hidden'] };
function loginEnabled() {
  return app.isPackaged && app.getLoginItemSettings(loginOptions).openAtLogin;
}

function setup(ctx: Context): Setup {
  return {
    existingProfile: ctx.existingProfile,
    login: loginEnabled(),
    installed: app.isPackaged,
    moveToApplications: mac && app.isPackaged && !app.isInApplicationsFolder(),
    theme: nativeTheme.themeSource,
    device: ctx.device,
    path: ctx.dir,
  };
}

export function loadPreferences(ctx: Context) {
  ctx.device = loadDeviceSettings(devicePath(ctx));
  try {
    const saved = readFileSync(themePath(ctx), 'utf8').trim();
    if (isTheme(saved)) nativeTheme.themeSource = saved;
  } catch {
    // First launch or an unavailable preference file uses the system appearance.
    nativeTheme.themeSource = 'system';
  }
}

export function registerPreferenceIpc(ctx: Context) {
  ipcMain.handle('login', (e, enabled: unknown) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents || typeof enabled !== 'boolean' || !app.isPackaged)
      throw Error('Install Clockstitch first.');
    app.setLoginItemSettings({ ...loginOptions, openAtLogin: enabled });
    return loginEnabled();
  });
  ipcMain.handle('move-to-applications', (e) => {
    trusted(ctx, e);
    if (
      !mac ||
      e.sender !== ctx.main.webContents ||
      !app.isPackaged ||
      app.isInApplicationsFolder() ||
      ctx.transferring ||
      ctx.service.snapshot().pending
    )
      return false;
    return app.moveToApplicationsFolder();
  });
  ipcMain.handle('set-theme', (e, theme: unknown) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents || !isTheme(theme)) throw Error('Invalid appearance setting.');
    writeFileSync(themePath(ctx), theme, { mode: 0o600 });
    nativeTheme.themeSource = theme;
  });
  // Both windows can change these. Each receives the full settings after a change.
  ipcMain.handle('set-device', (e, patch: unknown) => {
    trusted(ctx, e);
    const next = saveDeviceSettings(devicePath(ctx), ctx.device, patch);
    if (next === ctx.device) return next;
    ctx.device = next;
    for (const w of [ctx.main, ctx.mini]) if (w && !w.isDestroyed()) w.webContents.send('device', next);
    return next;
  });
  ipcMain.handle('setup', (e) => {
    trusted(ctx, e);
    return setup(ctx);
  });
  ipcMain.handle('copy-diagnostics', (e) => {
    trusted(ctx, e);
    clipboard.writeText(ctx.diagnostics.text());
  });
  ipcMain.handle('open-data-folder', async (e) => {
    trusted(ctx, e);
    return (await shell.openPath(ctx.dir)) === '';
  });
}

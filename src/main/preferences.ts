import { app, ipcMain, nativeTheme, shell } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Setup } from '../model';
import { mac, type Context } from './context';
import { trusted } from './windows';

// Appearance belongs to this device, independently of tracker backups.
const themePath = (ctx: Context) => join(ctx.dir, 'appearance.txt');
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
    path: ctx.dir,
  };
}

export function loadTheme(ctx: Context) {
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
  ipcMain.handle('setup', (e) => {
    trusted(ctx, e);
    return setup(ctx);
  });
  ipcMain.handle('open-data-folder', async (e) => {
    trusted(ctx, e);
    return (await shell.openPath(ctx.dir)) === '';
  });
}

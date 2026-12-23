import { app, clipboard, dialog, ipcMain, shell } from 'electron';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import skill from '../../skills/clockstitch/SKILL.md';
import { installAssistant } from '../assistant-install';
import { assistantSetup, skillRequest } from '../assistant-setup';
import { LocalBridge } from '../bridge';
import { profileId, saveProfile } from '../helper-profiles';
import { mac, type Context } from './context';
import { trusted } from './windows';

export function disconnectAll(ctx: Context) {
  const s = ctx.service.snapshot();
  if (!s.clients?.length) return;
  try {
    ctx.service.dispatch(s.revision, { kind: 'disconnectAll' });
  } catch {
    /* A restore or concurrent change will sync connector state. The user can retry. */
  }
}

export function createBridge(ctx: Context) {
  ctx.bridge = new LocalBridge(ctx.dir, ctx.service, (error) => {
    disconnectAll(ctx);
    dialog.showErrorBox('Unable to enable local access', error.message);
  });
}

export function registerAssistantIpc(ctx: Context) {
  ipcMain.handle('check-helper', async (e, client: number) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to test an assistant.');
    const code = ctx.service.connectionCode(client);
    saveProfile(ctx.dir, code);
    const script = join(app.isPackaged ? process.resourcesPath : __dirname, 'connector.cjs');
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [script, '--profile', profileId(code), 'ping'],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLOCKSTITCH_DATA_DIR: ctx.dir },
        timeout: 8000,
        windowsHide: true,
      },
    );
    if (JSON.parse(stdout).ok !== true) throw Error('Invalid local response.');
  });
  ipcMain.handle('install-assistant', (e, client: number) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to set up an assistant.');
    const code = ctx.service.connectionCode(client);
    saveProfile(ctx.dir, code);
    const base = app.isPackaged ? process.resourcesPath : __dirname;
    return installAssistant(
      shell,
      ctx.dir,
      app.getVersion(),
      ctx.service.snapshot().clients!.find((c) => c.id === client)!,
      assistantSetup(mac, base, process.execPath, ctx.dir, code),
    );
  });
  ipcMain.handle('copy', (e, key: unknown, client: number) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to copy setup instructions.');
    const code = ctx.service.connectionCode(client);
    const assistant = ctx.service.snapshot().clients?.find((c) => c.id === client)?.assistant;
    // The window reports a failure, so it has to wait for the clipboard.
    if (key === 'skill') return clipboard.writeText(assistant === 'grok' ? skillRequest(skill) : skill);
    if (key === 'mcp' || key === 'prompt' || key === 'helper' || key === 'hook' || key === 'plugin') {
      saveProfile(ctx.dir, code);
      const base = app.isPackaged ? process.resourcesPath : __dirname;
      const instructions = assistantSetup(
        mac,
        base,
        process.execPath,
        ctx.dir,
        code,
        assistant,
        process.env.LOCALAPPDATA,
      );
      return clipboard.writeText(instructions[key]);
    }
    throw Error('Unknown setup option.');
  });
}

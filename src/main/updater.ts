import { app, dialog, ipcMain, shell } from 'electron';
import { promises as originalFs } from 'node:original-fs';
import { join } from 'node:path';
import { macUpdate, windowsUpdate } from '../install-update';
import { publicKeys } from '../update-key.json';
import { InstallError, ManualInstallError, Updates, releases } from '../updates';
import { scheduleBackups } from './backup-tasks';
import { mac, type Context } from './context';
import { closeResources, prepareToQuit } from './lifecycle';
import { trusted } from './windows';

export function enableUpdates(ctx: Context) {
  const updates = new Updates({
    current: app.getVersion(),
    restartFailed: process.argv.includes('--update-failed'),
    publicKeys,
    windows: !mac,
    cache: join(ctx.dir, 'Updates'),
    floorFile: join(ctx.dir, 'update-floor.json'),
    change(status) {
      if (ctx.quitting || ctx.main.isDestroyed()) return;
      ctx.main.webContents.send('update-status', status);
    },
    async install(file, version, expires) {
      const restart = async (options: { execPath: string; args: string[] }) => {
        // Recheck after staging. A connector or a transfer may have started during the download.
        if (
          ctx.quitting ||
          ctx.transferring ||
          ctx.choosingDestination ||
          ctx.confirmingDelete ||
          ctx.service.snapshot().pending
        )
          throw new InstallError('Finish the pending request, then try the update again.');
        try {
          await prepareToQuit(ctx);
          if (Date.now() >= expires) throw new InstallError('The update expired.');
          app.relaunch(options);
        } catch (error) {
          // No relaunch was armed. Resume normal operation and let the caller
          // remove the staged update and report the failure in the banner.
          ctx.quitting = false;
          scheduleBackups(ctx);
          ctx.bridge.sync(!!ctx.service.snapshot().clients?.length);
          throw error;
        }
        // An armed relaunch cannot be cancelled. Run the will-quit cleanup
        // explicitly, then exit even if a window would veto a normal quit.
        try {
          closeResources(ctx);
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
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window.');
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
      if (!ctx.quitting) void updates.run('check');
    };
    setTimeout(check, 30000).unref();
    setInterval(check, 6 * 3600000).unref();
  }
}

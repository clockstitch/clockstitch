import { dialog, ipcMain, shell } from 'electron';
import { BackupClient, folderResponds } from '../backup-client';
import type { BackupReply, BackupTask } from '../model';
import { restoreSelected } from '../restore';
import type { Context } from './context';
import { trusted } from './windows';

export function createBackups(ctx: Context) {
  ctx.backups = new BackupClient(ctx.dir);
  ctx.backups.onStatus = (status) => {
    if (!ctx.quitting && !ctx.main.isDestroyed()) ctx.main.webContents.send('backups', status);
  };
  ctx.backups.onFailure = ({ event, error, code }) =>
    ctx.diagnostics.recordError('worker', event, error, code);
}

export async function checkBackups(ctx: Context) {
  const { status, error } = await ctx.backups
    .run({ kind: 'automatic' })
    .catch(() => ({ error: 'Automatic backups unavailable.', status: undefined }));
  if ((status || error) && !ctx.quitting && !ctx.main.isDestroyed())
    ctx.main.webContents.send(
      'backups',
      error ? { items: status?.items ?? [], warning: error, destination: status?.destination } : status,
    );
}

export function scheduleBackups(ctx: Context) {
  ctx.backupTimer = setInterval(() => checkBackups(ctx), 30_000);
}

async function changeDestination(ctx: Context, stop: boolean): Promise<BackupReply> {
  if (ctx.choosingDestination) throw Error('Finish choosing a backup folder first.');
  ctx.choosingDestination = true;
  try {
    let folder: string | null = null;
    let cleanup = false;
    if (!stop) {
      const current = (await ctx.backups.run({ kind: 'list' })).status?.destination;
      const picked = await dialog.showOpenDialog(ctx.main, {
        title: 'Choose a private folder for backup copies',
        defaultPath: (await folderResponds(current?.folder)) ? current!.folder : undefined,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || !picked.filePaths.length || ctx.quitting) return {};
      folder = picked.filePaths[0];
      const { response, checkboxChecked } = await dialog.showMessageBox(ctx.main, {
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
      if (response !== 1 || ctx.quitting) return {};
      cleanup = checkboxChecked;
    }
    return await ctx.backups.run({ kind: 'destination', folder, cleanup });
  } finally {
    ctx.choosingDestination = false;
  }
}

async function handleBackup(ctx: Context, task: BackupTask): Promise<BackupReply> {
  try {
    switch (task.kind) {
      case 'chooseDestination':
      case 'stopCopies':
        return await changeDestination(ctx, task.kind === 'stopCopies');
      case 'list':
      case 'create':
        return await ctx.backups.run({ kind: task.kind });
      case 'delete': {
        if (ctx.confirmingDelete) throw Error('Finish the current deletion first.');
        ctx.confirmingDelete = true;
        try {
          const { status, error } = await ctx.backups.run({ kind: 'list' });
          if (error) return { error };
          const item = status?.items.find((row) => row.file === task.file);
          if (!item || item.kind === 'auto') throw Error('Choose a manual or safety backup.');
          const labels = {
            manual: 'Manual',
            safety: 'Before restore',
            import: 'Before import',
            upgrade: 'Before update',
          };
          const { clock } = ctx.device;
          const hourCycle = clock === 'system' ? undefined : clock === '12' ? 'h12' : 'h23';
          const { response } = await dialog.showMessageBox(ctx.main, {
            type: 'warning',
            message: 'Delete this backup?',
            detail:
              labels[item.kind] +
              ' · ' +
              new Date(item.created).toLocaleString(undefined, { hourCycle }) +
              '\n' +
              item.file +
              '\n\nThis permanently deletes the backup file. Your current projects and time entries stay in place.',
            buttons: ['Cancel', 'Delete backup'],
            defaultId: 0,
            cancelId: 0,
          });
          if (response !== 1 || ctx.quitting) return {};
          return await ctx.backups.run({ kind: 'delete', file: item.file });
        } finally {
          ctx.confirmingDelete = false;
        }
      }
      case 'folder': {
        const result = await ctx.backups.run({ kind: 'folder' });
        if (result.error) return result;
        if (await shell.openPath(ctx.backups.folder)) throw Error('Could not open the Backups folder.');
        return {};
      }
      case 'preview':
        return await ctx.backups.run({
          kind: 'preview',
          file: task.file,
          revision: ctx.service.snapshot().revision,
        });
      case 'browse': {
        const destination = (await ctx.backups.run({ kind: 'list' })).status?.destination?.folder;
        const result = await dialog.showOpenDialog(ctx.main, {
          title: 'Choose a Clockstitch backup',
          defaultPath: (await folderResponds(destination)) ? destination : ctx.backups.folder,
          properties: ['openFile'],
          filters: [{ name: 'Clockstitch backups', extensions: ['sqlite'] }],
        });
        if (result.canceled || !result.filePaths.length) return {};
        return await ctx.backups.run({
          kind: 'external',
          file: result.filePaths[0],
          revision: ctx.service.snapshot().revision,
        });
      }
      case 'restore':
        return await restoreSelected(ctx.service, ctx.backups, ctx.dir, task);
      default:
        throw Error('Unsupported backup operation.');
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Backup operation failed.',
    };
  }
}

export function registerBackupIpc(ctx: Context) {
  ipcMain.handle('backup', (e, task: BackupTask) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to manage backups.');
    if (ctx.quitting) return { error: 'Clockstitch is closing.' };
    return handleBackup(ctx, task).then((reply) => {
      if (reply.status && task.kind !== 'list' && !ctx.quitting && !ctx.main.isDestroyed())
        ctx.main.webContents.send('backups', reply.status);
      return reply;
    });
  });
}

import { dialog, ipcMain } from 'electron';
import type { BackupReply, TransferResult } from '../model';
import type { Context } from './context';
import { trusted } from './windows';

async function transfer(
  ctx: Context,
  op: 'import' | 'export',
  remote?: AbortSignal,
  clientId?: number,
): Promise<TransferResult> {
  if (ctx.transferring || ctx.quitting || ctx.service.snapshot().pending)
    return { error: 'Finish the current request first.' };
  const revoked = () => ctx.quitting || (!!remote && (remote.aborted || !ctx.service.canRequest(clientId)));
  if (revoked()) return { canceled: true };
  ctx.transferring = true;
  const filters = [{ name: 'CSV', extensions: ['csv'] }];
  try {
    if (op === 'export') {
      const result = await dialog.showSaveDialog(ctx.main, {
        title: 'Export projects and time entries including notes',
        defaultPath: 'Clockstitch.csv',
        filters,
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      if (revoked()) return { canceled: true };
      const reply = await ctx.backups.run({ kind: 'csv-write', file: result.filePath });
      return { counts: reply.transfer, error: reply.error };
    }
    const picked = await dialog.showOpenDialog(ctx.main, {
      title: 'Import projects and time entries',
      filters,
      properties: ['openFile'],
    });
    if (revoked() || picked.canceled || !picked.filePaths.length) return { canceled: true };
    const revision = ctx.service.snapshot().revision;
    const preview = await ctx.backups.run({ kind: 'csv-read', file: picked.filePaths[0] });
    if (revoked()) return { canceled: true };
    if (!preview.transfer) return { error: preview.error || 'Cannot read this file.' };
    const counts = preview.transfer;
    if (!counts.projects && !counts.sessions) return { counts };
    const confirm = await dialog.showMessageBox(ctx.main, {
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
      await ctx.service.restoreWith(async (current) => {
        if (current !== revision) throw Error('Clockstitch changed. Review the CSV again.');
        const result = await ctx.backups.run({ kind: 'csv-commit' });
        backupStatus = result.status;
        if (!result.transfer) throw Error(result.error || 'Import failed.');
      });
    } finally {
      if (backupStatus && !ctx.quitting && !ctx.main.isDestroyed())
        ctx.main.webContents.send('backups', backupStatus);
    }
    return { counts };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Could not complete transfer.' };
  } finally {
    ctx.transferring = false;
    if (op === 'import' && !ctx.quitting) await ctx.backups.run({ kind: 'csv-cancel' }).catch(() => {});
  }
}

export async function requestedTransfer(
  ctx: Context,
  op: 'import' | 'export',
  signal: AbortSignal,
  clientId?: number,
) {
  const result = await transfer(ctx, op, signal, clientId);
  if (result.error) {
    void dialog.showMessageBox(ctx.main, {
      type: 'error',
      message: 'CSV transfer failed',
      detail: result.error,
    });
    throw Error('CSV transfer failed. Check Clockstitch for details.');
  }
  return result.counts ?? { canceled: true };
}

export function registerCsvIpc(ctx: Context) {
  ipcMain.handle('transfer', (e, op) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents || (op !== 'import' && op !== 'export'))
      throw Error('Use the main window for CSV.');
    return transfer(ctx, op);
  });
}

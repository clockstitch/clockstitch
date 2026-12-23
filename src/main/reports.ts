import { dialog, ipcMain } from 'electron';
import { dateKey, hasBillingIn } from '../billing';
import { billingQuerySchema, reportExportSchema, type BillingQuery } from '../billing-model';
import type { TransferResult } from '../model';
import type { Context } from './context';
import { trusted } from './windows';

const fileDate = (query: BillingQuery) =>
  query.period === 'custom'
    ? query.from + (query.from === query.to ? '' : '-to-' + query.to)
    : query.period + '-' + dateKey(query.day);

export function registerReportIpc(ctx: Context) {
  ipcMain.handle('billing-report', async (e, request, revision) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents || ctx.quitting) throw Error('Use the main window for reports.');
    if (ctx.service.snapshot().revision !== revision) throw Error('History changed');
    const query = billingQuerySchema.parse(request);
    const reply = await ctx.backups.run({ kind: 'billing-report', query });
    if (ctx.service.snapshot().revision !== revision) throw Error('History changed');
    if (!reply.report) throw Error('Could not calculate this report.');
    return reply.report;
  });
  ipcMain.handle('billing-csv', async (e, request, revision): Promise<TransferResult> => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window for billing CSV.');
    const state = ctx.service.snapshot();
    if (ctx.transferring || ctx.quitting || state.pending)
      return { error: 'Finish the current request first.' };
    if (state.revision !== revision) return { error: 'The report changed. Try again.' };
    const { trackingOnly: requestedTime, notes = false, ...query } = reportExportSchema.parse(request);
    // Never expand the export chosen in the window if a policy changes at midnight.
    const trackingOnly = requestedTime || !hasBillingIn(state, query);
    const hidden = !!state.billing?.hideAmounts;
    ctx.transferring = true;
    try {
      const result = await dialog.showSaveDialog(ctx.main, {
        title:
          (trackingOnly
            ? 'Export tracked time'
            : hidden
              ? 'Export billing hours only'
              : 'Export billing hours, rates and amounts') + (notes ? ', with notes' : ''),
        defaultPath:
          'Clockstitch-' +
          (trackingOnly ? 'time-' : hidden ? 'hours-' : 'billing-') +
          fileDate(query) +
          '.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (result.canceled || !result.filePath || ctx.quitting) return { canceled: true };
      if (ctx.service.snapshot().revision !== revision)
        return { error: 'The report changed. Review it and try again.' };
      const reply = await ctx.backups.run({
        kind: 'billing-csv',
        query,
        file: result.filePath,
        hidden,
        trackingOnly,
        notes,
      });
      return reply.error ? { error: reply.error } : {};
    } catch {
      return { error: 'Could not export this report. Try another folder.' };
    } finally {
      ctx.transferring = false;
    }
  });
}

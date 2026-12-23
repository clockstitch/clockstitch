import { ipcMain } from 'electron';
import { searchSchema } from '../validation';
import type { Context } from './context';
import { trusted } from './windows';

// The backup worker reads the full history, so typing never delays timers.
export function registerSearchIpc(ctx: Context) {
  let latest = 0;
  let active: Promise<unknown> = Promise.resolve();
  ipcMain.handle('search', async (e, request, revision) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to search.');
    const query = searchSchema.parse(request);
    const turn = ++latest;
    const current = () => turn === latest && !ctx.quitting && ctx.service.snapshot().revision === revision;
    // Run one search at a time. Of those that arrive meanwhile, only the newest runs.
    await active;
    if (!current()) return;
    const job = ctx.backups.run({ kind: 'search', query });
    active = job.catch(() => {});
    const reply = await job;
    if (!current()) return;
    if (!reply.search) throw Error('Could not search time entries.');
    return reply.search;
  });
  ipcMain.handle('project-use', (e, projectId) => {
    trusted(ctx, e);
    return ctx.service.projectUse(projectId);
  });
}

import { ipcMain } from 'electron';
import { pruneProfiles } from '../helper-profiles';
import type { DataPatch, State, StateUpdate } from '../model';
import type { Context } from './context';
import { updateIdle } from './idle';
import { updateTray } from './tray';
import { trusted } from './windows';

let lastProfiles: string | undefined;
export function broadcast(ctx: Context, state: State, patch?: DataPatch) {
  const ids = (state.clients ?? []).map((c) => c.id);
  const profiles = ids.join(',');
  if (profiles !== lastProfiles) {
    try {
      pruneProfiles(
        ctx.dir,
        ids.map((id) => ctx.service.connectionCode(id)),
      );
      lastProfiles = profiles;
    } catch {
      // Authorization is revoked in SQLite first. Retry cleanup on the next change.
      console.error('Could not clean up inactive helper profiles.');
    }
  }
  const update: StateUpdate = patch
    ? {
        revision: state.revision,
        pending: state.pending,
        activity: state.activity,
        undo: state.undo,
        ...patch,
      }
    : state;
  for (const w of [ctx.main, ctx.mini]) if (w && !w.isDestroyed()) w.webContents.send('state', update);
  ctx.bridge.sync(ids.length > 0);
  if (!ctx.quitting) {
    void ctx.budgets.tick();
    ctx.reminders?.tick();
  }
  updateTray(ctx, state.entries.filter((e) => e.end === null).length);
  updateIdle(ctx);
  ctx.approvals.update(state);
}

export function registerStateIpc(ctx: Context) {
  ipcMain.handle('snapshot', (e, knownRevision) => {
    trusted(ctx, e);
    const state = ctx.service.snapshot();
    return state.revision === knownRevision ? undefined : state;
  });
  ipcMain.handle('history', (e, day, revision, format) => {
    trusted(ctx, e);
    const entries = ctx.service.history(day, revision);
    if (format !== 'blocks' || !entries.length) return entries;
    // Copy strings through the isolated preload instead of thousands of
    // individual objects. Bound each string, even on busy weeks.
    const blocks: string[] = [];
    for (let i = 0; i < entries.length; i += 512) blocks.push(JSON.stringify(entries.slice(i, i + 512)));
    return { blocks };
  });
  ipcMain.handle('edit-bounds', (e, projectId, entryId, start, end, revision) => {
    trusted(ctx, e);
    return ctx.service.editBounds(projectId, entryId, start, end, revision);
  });
  ipcMain.handle('entry', (e, id) => {
    trusted(ctx, e);
    return ctx.service.entry(id);
  });
  ipcMain.handle('activity', (e, limit) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to review activity.');
    return ctx.service.activityPage(limit);
  });
  ipcMain.handle('preview-undo', (e, scope, revision) => {
    trusted(ctx, e);
    if (e.sender !== ctx.main.webContents) throw Error('Use the main window to review activity.');
    return ctx.service.previewUndo(scope, revision);
  });
  ipcMain.handle('act', (e, rev, action) => {
    trusted(ctx, e);
    if (ctx.quitting) return { error: 'Clockstitch is closing.' };
    try {
      const undo = ctx.service.dispatch(rev, action);
      return undo ? { undo } : {};
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Could not save changes.' };
    }
  });
}

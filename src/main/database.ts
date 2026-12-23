import { dialog } from 'electron';
import { join } from 'node:path';
import { databasePath } from '../profile';
import { isDamagedDatabase, recoverDatabase } from '../recovery';
import { Service } from '../service';
import { Tracker } from '../store';
import { timeFormat } from './clock';
import type { Context } from './context';
import { requestedTransfer } from './csv';
import { broadcast } from './state';

function openTracker(ctx: Context) {
  const store = new Tracker(databasePath(ctx.dir));
  try {
    ctx.service = new Service(
      store,
      (state, patch) => broadcast(ctx, state, patch),
      undefined,
      (op, signal, clientId) => requestedTransfer(ctx, op, signal, clientId),
      undefined,
      async (now) => (await ctx.backups.run({ kind: 'meters', now })).meters,
    );
  } catch (e) {
    store.close();
    throw e;
  }
}

function recoverOnLaunch(ctx: Context) {
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    message: 'Clockstitch can’t read the local database.',
    detail:
      'You can choose a local backup and review it before restoring. Clockstitch will keep the damaged files in a separate Recovery folder.',
    buttons: ['Quit', 'Choose a backup…'],
    defaultId: 0,
    cancelId: 0,
  });
  if (choice !== 1) return false;
  const files = dialog.showOpenDialogSync({
    title: 'Choose a Clockstitch backup',
    defaultPath: join(ctx.dir, 'Backups'),
    properties: ['openFile'],
    filters: [{ name: 'Clockstitch backups', extensions: ['sqlite'] }],
  });
  if (!files?.length) return false;
  return recoverDatabase(ctx.dir, files[0], (source) => {
    const { projects } = source.data;
    const running = source.running.size;
    const result = dialog.showMessageBoxSync({
      type: 'warning',
      message:
        'Restore the backup from ' +
        timeFormat(ctx, { dateStyle: 'medium', timeStyle: 'medium' })(source.created) +
        '?',
      detail: [
        projects.length + ' projects · ' + source.sessions + ' time entries',
        'Clockstitch will keep the damaged database files in a new Recovery folder inside ' +
          ctx.dir +
          ' and restore your data with local connector access off.',
        running
          ? 'Running timers in the backup (' +
            running +
            ') will end at the backup time. “Restore and keep running” also counts all time since the backup.'
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      buttons: ['Cancel', 'Restore backup', ...(running ? ['Restore and keep running'] : [])],
      defaultId: 0,
      cancelId: 0,
    });
    return result === 1 ? 'stop' : result === 2 ? 'resume' : 'cancel';
  });
}

// Returns false when the user leaves a damaged database alone.
export function openDatabase(ctx: Context) {
  try {
    openTracker(ctx);
  } catch (error) {
    if (!isDamagedDatabase(error)) throw error;
    if (!recoverOnLaunch(ctx)) return false;
    openTracker(ctx);
  }
  return true;
}

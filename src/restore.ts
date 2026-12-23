import { existsSync } from 'node:fs';
import type { BackupClient } from './backup-client';
import type { BackupReply } from './model';
import { databasePath } from './profile';
import type { Service } from './service';
import { Tracker } from './store';

// Restore a reviewed backup and report what really happened to the database.
export async function restoreSelected(
  service: Service,
  backups: Pick<BackupClient, 'run'>,
  dir: string,
  { token, resume }: { token: string; resume: boolean },
): Promise<BackupReply> {
  let reply: BackupReply = {};
  const check = () => {
    if (!reply.restored) throw Error(reply.error || 'Restore failed.');
  };
  try {
    const confirmed = await service.restoreWith(async (revision) => {
      reply = await backups.run({ kind: 'restore', revision, token, resume });
      check();
    });
    if (confirmed) return reply;
  } catch (error) {
    if (!reply.damaged) throw error;
    await service.recoverWith(
      async () => {
        reply = await backups.run({ kind: 'recover' });
        check();
      },
      () => {
        const file = databasePath(dir);
        // Opening a missing file would create an empty database in its place.
        if (!existsSync(file)) throw Error('The database is missing. Reopen Clockstitch.');
        return new Tracker(file);
      },
    );
    return {
      ...reply,
      notice:
        'Backup restored. The damaged files are in a Recovery folder inside the data folder. Settings can open it.',
    };
  }
  return {
    restored: true,
    notice:
      'The backup was restored, but the backup process stopped before it could confirm. Check your projects and time entries.',
  };
}

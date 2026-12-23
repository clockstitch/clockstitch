import { Fragment, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  DatabaseBackup,
  FileClock,
  FolderOpen,
  HardDrive,
  History,
  ShieldCheck,
  TriangleAlert,
  Trash2,
} from 'lucide-react';
import type { BackupKind, BackupStatus, BackupTask, RestorePreview } from '../model';
import { dateFormatter, api, Heading, running, type UI } from './shared';
import { Dialog } from './Dialogs';

const labels: Record<BackupKind, string> = {
  auto: 'Automatic',
  manual: 'Manual',
  safety: 'Before restore',
  import: 'Before import',
  upgrade: 'Before update',
};
const when = dateFormatter({
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});

const size = (bytes: number) =>
  bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.ceil(bytes / 1024) + ' KB';

export function BackupDestination() {
  const [destination, setDestination] = useState<BackupStatus['destination']>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let pending = true;
    const off = api.onBackup((status) => {
      pending = false;
      setDestination(status.destination);
    });
    void api
      .backup({ kind: 'list' })
      .then((reply) => {
        if (pending) {
          setDestination(reply.status?.destination);
          if (!reply.status && reply.error) setError(reply.error);
        }
      })
      .catch(() => {
        if (pending) setError('Could not load the backup destination.');
      });
    return () => {
      pending = false;
      off();
    };
  }, []);
  async function choose(kind: 'chooseDestination' | 'stopCopies') {
    setBusy(true);
    setError('');
    try {
      const reply = await api.backup({ kind });
      if (reply.status) setDestination(reply.status.destination);
      if (reply.error) setError(reply.error);
    } catch {
      setError('Could not change the backup destination.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="setting">
      <div className="stack">
        <strong>Backup destination</strong>
        {destination?.folder ? (
          <>
            <p>{destination.folder}</p>
            <p>
              {destination.cleanup
                ? 'Automatic copies: newest five plus one per day for seven prior active days.'
                : 'Automatic cleanup is off.'}
            </p>
            <p role="status">
              {destination.copiedAt ? 'Last copied to folder on ' + when(destination.copiedAt) + '. ' : ''}
              Check your sync app for upload status. Stopping leaves existing files in place.
            </p>
          </>
        ) : (
          <p>
            Keep local backups and copy new ones to a private folder in OneDrive, Google Drive or another
            location.
          </p>
        )}
        {(error || destination?.warning) && (
          <p className="danger" role="alert">
            {error || destination?.warning}
          </p>
        )}
      </div>
      <div className="update-actions">
        <button className="outline" disabled={busy} onClick={() => void choose('chooseDestination')}>
          <FolderOpen />
          {destination?.folder ? 'Change folder' : 'Choose folder'}
        </button>
        {(destination?.folder || destination?.warning) && (
          <button className="ghost" disabled={busy} onClick={() => void choose('stopCopies')}>
            {destination?.folder ? 'Stop copying' : 'Clear setting'}
          </button>
        )}
      </div>
    </div>
  );
}

export function BackupSettings({ ui, back }: { ui: UI; back: () => void }) {
  const [status, setStatus] = useState<BackupStatus>({ items: [], warning: '' });
  const [loaded, setLoaded] = useState(false);
  const sequence = useRef(0);
  const inFlight = useRef(false);
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [resume, setResume] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const active = running(ui.state).length;
  const latest = status.items.find((i) => i.kind === 'auto');
  const [newest] = status.items;
  useEffect(() => {
    // Anything newer makes a reply that is still on its way out of date.
    const supersede = () => ++sequence.current;
    const refresh = () => {
      const request = supersede();
      void api
        .backup({ kind: 'list' })
        .then((reply) => {
          if (request === sequence.current) {
            setStatus(reply.status ?? { items: [], warning: reply.error || 'Cannot read backups.' });
            setLoaded(true);
          }
        })
        .catch(() => {
          if (request === sequence.current) {
            setStatus({ items: [], warning: 'Cannot read backups. Reopen this page to retry.' });
            setLoaded(true);
          }
        });
    };
    const off = api.onBackup((status) => {
      supersede();
      setStatus(status);
      setLoaded(true);
    });
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      supersede();
      off();
      window.removeEventListener('focus', refresh);
    };
  }, []);
  async function run(task: BackupTask) {
    // A second action can arrive before React commits the disabled buttons.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const request = sequence.current;
      const result = await api.backup(task);
      if (result.status && request === sequence.current) {
        sequence.current++;
        setStatus(result.status);
      } else if (result.status && task.kind !== 'list') {
        // A focus refresh or a pushed warning landed while the operation was running.
        setStatus((previous) => ({ ...previous, items: result.status!.items }));
      }
      if (task.kind === 'restore') setPreview(null);
      if (result.error) {
        setError(result.error);
        return;
      }
      if (result.preview) {
        setPreview(result.preview);
        setResume(false);
      }
      if (task.kind === 'delete' && result.status) setNotice('Backup deleted.');
      if (task.kind === 'create') setNotice('Backup saved on this computer.');
      if (result.restored)
        setNotice(
          result.notice ?? 'Backup restored. Choose the new “Before restore” copy to undo this change.',
        );
    } catch {
      setPreview(null);
      setError('Could not reach Clockstitch. Reopen the app and check your backups.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <button className="tlink back-settings" aria-label="Back to Settings" onClick={back}>
        <ArrowLeft />
        Settings
      </button>
      <Heading title="Local backups" sub="Saved on this computer">
        <button className="primary" disabled={busy} onClick={() => void run({ kind: 'create' })}>
          <DatabaseBackup />
          Back up now
        </button>
      </Heading>
      {!loaded ? (
        <p role="status">Checking backups…</p>
      ) : (
        <div className="backup-status">
          <div className="row">
            {status.warning ? <TriangleAlert className="danger" /> : <ShieldCheck className="on" />}
            <strong>
              {status.damaged
                ? 'Some of your saved data is damaged'
                : status.warning
                  ? 'Check automatic backups'
                  : 'Automatic backups are on'}
            </strong>
          </div>
          {status.damaged && (
            <div className="backup-damage" role="alert">
              <p>
                Clockstitch can’t read part of its database, so it has stopped making backups. Restore a
                recent backup to fix this. You can review it first. Clockstitch keeps the damaged files in a
                Recovery folder.
              </p>
              {newest ? (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() => void run({ kind: 'preview', file: newest.file })}
                >
                  Review latest backup
                </button>
              ) : (
                <p>There are no backups on this computer. Use Restore from file if you have a copy.</p>
              )}
            </div>
          )}
          <p>
            {latest ? 'Last automatic backup on ' + when(latest.created) + '. ' : ''}Clockstitch checks for
            changes every 30 seconds and backs up running timers every hour.
          </p>
          {status.destination?.folder && (
            <p className="copy-path">
              Extra copies go to {status.destination.folder}. Restore from file opens this folder.
            </p>
          )}
          {status.destination?.warning && (
            <p className="danger" role="alert">
              {status.destination.warning}
            </p>
          )}
          {status.warning && !status.damaged && (
            <p className="danger" role="alert">
              {status.warning}
            </p>
          )}
          <small>
            Clockstitch keeps the latest 10 automatic backups, one per hour for the last 48 hours and one per
            day for 30 active days.{' '}
            {status.items.some((item) => item.kind === 'upgrade')
              ? 'Manual copies and copies made before updates, imports and restores stay until you remove them.'
              : 'Manual and pre-restore copies stay until you remove them.'}
          </small>
        </div>
      )}
      <div className="toolbar backup-controls">
        <button className="outline" disabled={busy} onClick={() => void run({ kind: 'browse' })}>
          <FileClock />
          Restore from file
        </button>
        <button className="ghost" disabled={busy} onClick={() => void run({ kind: 'folder' })}>
          <FolderOpen />
          Open folder
        </button>
      </div>
      <div className="error" role="alert">
        {error}
      </div>
      <div className="on" role="status">
        {notice}
      </div>
      <div className="groupname">
        <span>Saved backups</span>
        <span>
          {status.items.length} {status.items.length === 1 ? 'file' : 'files'}
        </span>
      </div>
      {loaded && !status.warning && !status.items.length && (
        <div className="blank">
          <HardDrive />
          <h2>No backups yet</h2>
          <p>Your first project will be backed up automatically.</p>
        </div>
      )}
      {status.items.map((item) => {
        const Icon =
          item.kind === 'auto'
            ? History
            : item.kind === 'safety' || item.kind === 'import' || item.kind === 'upgrade'
              ? ShieldCheck
              : DatabaseBackup;
        return (
          <div className="entry backup-entry" key={item.file}>
            <span className={'tile ' + item.kind}>
              <Icon />
            </span>
            <div className="stack expand" title={item.file}>
              <strong>{when(item.created)}</strong>
              <small>
                {labels[item.kind]} · {size(item.size)}
              </small>
            </div>
            <button
              className="outline"
              aria-label={'Restore ' + labels[item.kind] + ' ' + when(item.created)}
              disabled={busy}
              onClick={() => void run({ kind: 'preview', file: item.file })}
            >
              Restore
            </button>
            {item.kind !== 'auto' && (
              <button
                className="iconbutton danger"
                title={'Delete ' + labels[item.kind] + ' backup ' + when(item.created)}
                disabled={busy}
                onClick={() => void run({ kind: 'delete', file: item.file })}
              >
                <Trash2 />
              </button>
            )}
          </div>
        );
      })}
      {preview && (
        <Dialog
          title="Restore this backup?"
          close={() => {
            if (!busy) setPreview(null);
          }}
        >
          <div className="stack note">
            <b>{when(preview.created)}</b>
            <span>
              {preview.projects} {preview.projects === 1 ? 'project' : 'projects'} · {preview.sessions}{' '}
              {preview.sessions === 1 ? 'entry' : 'entries'}
            </span>
          </div>
          <p className="dialogcopy">
            {status.damaged
              ? 'Clockstitch will move the damaged database to a Recovery folder, then restore your projects, time entries and preferences from this backup. Changes made after the backup are only in the damaged files. '
              : 'Clockstitch will save a safety copy, then replace your projects, time entries and preferences. '}
            Local access will turn off. {ui.state.clients?.length ? 'All assistants will disconnect.' : ''}
          </p>
          {active > 0 && (
            <p className="danger">
              This replaces{' '}
              {active === 1 ? 'your current running timer' : 'all ' + active + ' current running timers'}.
            </p>
          )}
          {!!preview.running.length && (
            <div className="stack backup-running">
              <p className="dialogcopy">
                <b>Running in the backup</b> ·{' '}
                {preview.running.map((name, i) => (
                  <Fragment key={i}>
                    {i > 0 && ', '}
                    <bdi>{name}</bdi>
                  </Fragment>
                ))}
              </p>
              <p>By default these entries end at the backup time.</p>
              <label className="check">
                <input type="checkbox" checked={resume} onChange={(e) => setResume(e.target.checked)} />
                Keep running and count the time since this backup
              </label>
            </div>
          )}
          {preview.revision !== ui.state.revision && (
            <p className="danger" role="alert">
              Data changed. Cancel and preview this backup again.
            </p>
          )}
          <div className="right">
            <button className="ghost" disabled={busy} data-initial onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button
              className="primary"
              disabled={busy || preview.revision !== ui.state.revision || !!ui.state.pending}
              onClick={() => void run({ kind: 'restore', token: preview.token, resume })}
            >
              Restore backup
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

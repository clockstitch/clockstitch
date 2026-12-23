import { useEffect, useState } from 'react';
import type { Project } from '../model';
import { Dialog } from './Dialogs';
import { api, type UI } from './shared';

// The window only holds recent entries, so ask the database about older ones.
export function DeleteProject({
  project,
  ui,
  close,
  archive,
  error,
}: {
  project: Project;
  ui: UI;
  close: () => void;
  archive: () => void;
  error: string;
}) {
  const { revision } = ui.state;
  const [used, setUsed] = useState<boolean>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    api.hasEntries(project.id).then(
      (used) => current && setUsed(used),
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [project.id, revision]);
  return (
    <Dialog title={used ? 'This project has time entries' : 'Delete ' + project.name + '?'} close={close}>
      <p className="dialogcopy" aria-live="polite">
        {used ? (
          <>
            Only projects without time entries can be deleted.{' '}
            {project.archived
              ? 'It stays in Archived, and its time stays in reports and exports.'
              : 'Archive it to hide it from Timers and keep its time in reports and exports.'}
          </>
        ) : failed ? (
          'Could not check this project. Close this and try again.'
        ) : used === undefined ? (
          'Checking for time entries…'
        ) : (
          'It has no time entries. Its billing and budget settings are deleted too. This cannot be undone.'
        )}
      </p>
      <div role="alert" className="error">
        {error}
      </div>
      <div className="right">
        <button type="button" className="ghost" data-initial onClick={close}>
          {used && project.archived ? 'Close' : 'Cancel'}
        </button>
        {used ? (
          !project.archived && (
            <button type="button" className="primary" onClick={archive}>
              Archive…
            </button>
          )
        ) : (
          <button
            type="button"
            className="primary destructive"
            disabled={used === undefined}
            onClick={() => void ui.act({ kind: 'deleteProject', id: project.id })}
          >
            Delete project
          </button>
        )}
      </div>
    </Dialog>
  );
}

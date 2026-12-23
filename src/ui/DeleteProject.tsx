import { useEffect, useState } from 'react';
import type { Project, ProjectUse } from '../model';
import { Dialog } from './Dialogs';
import { api, span, type UI } from './shared';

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
  // Only trust an answer about the data on screen.
  const [result, setResult] = useState<{ revision: number; use?: ProjectUse }>();
  const current = result?.revision === revision ? result : undefined;
  const use = current?.use;
  const used = !!use?.entries;
  useEffect(() => {
    let active = true;
    const show = (use?: ProjectUse) => {
      if (active) setResult({ revision, use });
    };
    api.projectUse(project.id).then(show, () => show());
    return () => {
      active = false;
    };
  }, [project.id, revision]);
  return (
    <Dialog title={used ? 'This project has time entries' : 'Delete ' + project.name + '?'} close={close}>
      <div className="dialogcopy delete-copy" aria-live="polite">
        {!current ? (
          <p>Checking for time entries…</p>
        ) : !use ? (
          <p>Could not check this project. Close this and try again.</p>
        ) : used ? (
          <p>
            Only projects without time entries can be deleted.{' '}
            {project.archived
              ? 'It stays in Archived, and its time stays in reports and exports.'
              : 'Archive it to hide it from Timers and keep its time in reports and exports.'}
          </p>
        ) : (
          <>
            <p>
              It has no time entries. Its billing and budget settings are deleted too. This cannot be undone.
            </p>
            {use.billed > 0 && (
              <p>
                <b>
                  This also deletes {span(use.billedMs)} of billed work from{' '}
                  {use.billed === 1 ? '1 billed period' : use.billed + ' billed periods'}.
                </b>{' '}
                It will no longer appear in reports or exports.
              </p>
            )}
          </>
        )}
      </div>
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
            disabled={!use}
            onClick={() => void ui.act({ kind: 'deleteProject', id: project.id })}
          >
            Delete project
          </button>
        )}
      </div>
    </Dialog>
  );
}

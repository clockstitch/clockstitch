import { useLayoutEffect, useRef, useState } from 'react';
import type { Action, Entry, Project } from '../model';

export type NoteDraft = ReturnType<typeof useNoteDraft>;

// Keep an unsaved note through clock ticks and changes from elsewhere. If the
// timer stops first, the draft stays with that entry until it is saved or
// canceled. It only goes away with the entry itself.
export function useNoteDraft(
  running: Entry | undefined,
  stopped: Entry | undefined,
  act: (action: Action) => Promise<boolean>,
) {
  const [draft, setDraft] = useState<{ id: number; text?: string }>();
  const [saving, setSaving] = useState(false);
  const target = draft && [running, stopped].find((e) => e?.id === draft.id);
  const text = draft?.text ?? target?.note ?? '';
  const changed = !!target && text.trim() !== target.note;
  async function save(stop = false) {
    if (!target || saving) return;
    if (!changed && !stop) return setDraft(undefined);
    setSaving(true);
    const { id, projectId, start, end } = target;
    const saved = await act({ kind: 'save', id, projectId, start, end: stop ? 'now' : end, note: text });
    setSaving(false);
    // Text typed while the save was in flight is not saved yet.
    if (saved) setDraft((current) => (current === draft ? undefined : current));
  }
  return {
    target,
    text,
    changed,
    finished: !!target && target.end !== null,
    save,
    edit: (e: Entry) => setDraft({ id: e.id }),
    type: (text: string) => setDraft((current) => current && { ...current, text }),
    cancel: () => setDraft(undefined),
  };
}

export function TimerNote({ p, current, draft }: { p: Project; current?: Entry; draft: NoteDraft }) {
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const editing = !!draft.target;
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (editing) {
      const el = field.current!;
      el.focus({ preventScroll: true });
      el.select();
    } else if (returnFocus.current) button.current?.focus({ preventScroll: true });
    returnFocus.current = false;
  }, [editing]);
  if (editing)
    return (
      <div className="timer-note editing">
        <textarea
          ref={field}
          rows={1}
          maxLength={500}
          aria-label={'Note for ' + p.name}
          aria-description={
            (draft.finished ? 'This timer stopped. ' : '') + 'Press Enter to save or Escape to cancel.'
          }
          placeholder="What are you working on?"
          value={draft.text}
          onChange={(e) => draft.type(e.target.value)}
          // Leaving the field keeps unsaved text in place.
          onBlur={() => !draft.changed && draft.cancel()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) {
              e.preventDefault();
              returnFocus.current = true;
              if (e.key === 'Escape') draft.cancel();
              else void draft.save();
            }
          }}
        />
        {draft.changed && (
          <button className="tlink" title={'Save note for ' + p.name} onClick={() => void draft.save()}>
            Save
          </button>
        )}
        {draft.finished && <small role="status">Timer stopped. Note not saved.</small>}
      </div>
    );
  if (!current) return null;
  return (
    <button
      ref={button}
      className={'timer-note' + (current.note ? '' : ' empty')}
      title={current.note || 'Add note'}
      aria-label={current.note ? current.note + ', edit note for ' + p.name : 'Add note for ' + p.name}
      onClick={() => draft.edit(current)}
    >
      <span className="cut">{current.note || 'Add note'}</span>
    </button>
  );
}

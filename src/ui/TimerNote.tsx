import { useLayoutEffect, useRef, useState } from 'react';
import type { Action, Entry, Project } from '../model';
import { draftChanged, dropDraft, openDraft, settleDraft, typeDraft, useDraft } from './note-drafts';

export type NoteDraft = ReturnType<typeof useNoteDraft>;

// Keep an unsaved note through clock ticks, other pages and changes from
// elsewhere. If the timer stops elsewhere first, the draft stays with that
// entry until it is saved or canceled. It only goes away with the entry itself.
export function useNoteDraft(
  running: Entry | undefined,
  stopped: Entry | undefined,
  act: (action: Action) => Promise<boolean>,
) {
  const [saving, setSaving] = useState(false);
  const live = useDraft(running?.id);
  const past = useDraft(stopped?.id);
  const draft = live ?? past;
  const target = live ? running : past && stopped;
  const text = draft?.text ?? target?.note ?? '';
  const changed = !!target && draftChanged(target, draft);
  async function save() {
    if (!target || saving) return;
    const { id, projectId, start, end } = target;
    if (!changed) return dropDraft(id);
    setSaving(true);
    const saved = await act({ kind: 'save', id, projectId, start, end, note: text });
    setSaving(false);
    // Text typed while the save was in flight is not saved yet.
    if (saved) settleDraft(id, text);
  }
  return {
    target,
    text,
    changed,
    finished: !!target && target.end !== null,
    save,
    edit: (e: Entry) => openDraft(e.id),
    type: (text: string) => target && typeDraft(target.id, text),
    cancel: () => target && dropDraft(target.id),
  };
}

export function TimerNote({ p, current, draft }: { p: Project; current?: Entry; draft: NoteDraft }) {
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const editing = !!draft.target;
  const returnFocus = useRef(false);
  const shown = useRef(editing);
  useLayoutEffect(() => {
    // A draft that was already open when the page appeared leaves the focus alone.
    if (editing === shown.current) return;
    shown.current = editing;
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
        {draft.finished && draft.changed && <small role="status">Timer stopped. Note not saved.</small>}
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

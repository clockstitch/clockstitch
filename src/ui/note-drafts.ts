import { useSyncExternalStore } from 'react';
import type { Action, Entry, State } from '../model';

// Notes being typed on timer rows, by entry. They outlive the page, so leaving
// Timers loses nothing. An opened field without edits has no text yet.
type Draft = { text?: string };
const drafts = new Map<number, Draft>();
const listeners = new Set<() => void>();
function update(id: number, draft?: Draft) {
  if (draft) drafts.set(id, draft);
  else if (!drafts.delete(id)) return;
  listeners.forEach((notify) => notify());
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export const openDraft = (id: number) => update(id, {});
export const typeDraft = (id: number, text: string) => update(id, { text });
export const dropDraft = (id: number) => update(id);
export const useDraft = (id?: number) =>
  useSyncExternalStore(subscribe, () => (id === undefined ? undefined : drafts.get(id)));
export const draftChanged = (e: Entry, draft = drafts.get(e.id)) =>
  draft?.text !== undefined && draft.text.trim() !== e.note;

// A field left open without edits closes with its page.
export function closeUnusedDrafts() {
  for (const [id, { text }] of drafts) if (text === undefined) update(id);
}

// A draft goes away with its entry. A full snapshot can replace the whole
// database, where the same ID may belong to other work.
export function pruneDrafts(before: State, after: State, replaced: boolean) {
  for (const id of drafts.keys()) {
    const old = before.entries.find((e) => e.id === id);
    const e = after.entries.find((e) => e.id === id);
    if (!e || (replaced && (e.start !== old?.start || e.projectId !== old.projectId))) update(id);
  }
}

// Add the notes being typed for the timers that this action stops, so that both
// are saved together. The drafts stay until settleDrafts confirms them.
export function withDrafts(action: Action, state: State): Action {
  const starts = action.kind === 'start' || (action.kind === 'create' && action.start);
  if (action.kind !== 'stop' && action.kind !== 'stopAll' && !(starts && action.mode === 'switch'))
    return action;
  const notes = state.entries
    .filter((e) => e.end === null && (action.kind !== 'stop' || e.projectId === action.id) && draftChanged(e))
    .map((e) => ({ id: e.id, note: drafts.get(e.id)!.text! }));
  return notes.length ? { ...action, notes } : action;
}
// Text typed while the save was in flight is not saved yet.
export function settleDraft(id: number, saved: string) {
  if (drafts.get(id)?.text === saved) update(id);
}
export function settleDrafts(action: Action) {
  if ('notes' in action) action.notes?.forEach(({ id, note }) => settleDraft(id, note));
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TriangleAlert, X } from 'lucide-react';
import { dayStart, type State, type UndoOffer } from '../model';
import { clock, compact, dateLabel } from './shared';

type Notice = { key: string; text: string; error: boolean };
type Message = { text: string; undo?: UndoOffer };

// Errors, clock warnings and budget alerts stay until they are dismissed. An error also goes
// away once the same kind of action works. Other messages replace each other.
export function useToasts() {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [message, setMessage] = useState<Message>();
  const add = useCallback(
    (next: Notice) => setNotices((old) => [...old.filter((n) => n.key !== next.key), next].slice(-3)),
    [],
  );
  const dismiss = useCallback(
    (key: string) =>
      setNotices((old) => (old.some((n) => n.key === key) ? old.filter((n) => n.key !== key) : old)),
    [],
  );
  return useMemo(
    () => ({
      notices,
      message,
      show: (text: string, undo?: UndoOffer) => setMessage({ text, undo }),
      clear: () => setMessage(undefined),
      fail: (key: string, text: string) => add({ key, text, error: true }),
      announce: (text: string) => add({ key: 'announcement', text, error: false }),
      warn: (text: string) => add({ key: 'clock', text, error: false }),
      dismiss,
    }),
    [notices, message, add, dismiss],
  );
}

const day = (time: number) => (dayStart(time) === dayStart(Date.now()) ? '' : dateLabel(time, true) + ', ');
const since = (time: number) => day(time) + clock(time);

export function changeMessage(offer: UndoOffer, state: State) {
  switch (offer.kind) {
    case 'start':
      return 'Timer started';
    case 'switch':
      return 'Switched to ' + (state.projects.find((p) => p.id === offer.projectId)?.name ?? 'the project');
    case 'stop':
    case 'stopAll':
      return offer.count > 1 ? offer.count + ' timers stopped' : 'Timer stopped';
    case 'add':
    case 'edit':
      return 'Time entry saved';
    case 'delete':
      return 'Time entry deleted';
    case 'discard':
      return 'Timer discarded';
    case 'removeAway':
      return 'Away time removed' + (offer.count > 1 ? ' from ' + offer.count + ' timers' : '');
    case 'stopAway':
      return (offer.count > 1 ? offer.count + ' timers' : 'Timer') + ' stopped at the time you left';
  }
}

// A resumed timer keeps its original start, so the gap counts. Say so first.
function undoEffect({ kind, resumes }: UndoOffer) {
  if (kind === 'removeAway') return 'Undo counts it again.';
  if (!resumes.length) return '';
  if (compact)
    return resumes.length > 1
      ? 'Undo keeps counting from their original starts.'
      : `Undo keeps counting from ${since(resumes[0])}.`;
  return resumes.length > 1
    ? 'Undo resumes them from their original starts, including the time since.'
    : `Undo resumes ${kind === 'switch' ? 'the previous timer' : 'it'} from ${since(resumes[0])}, including the time since.`;
}
export function undoneMessage({ kind, resumes }: UndoOffer) {
  if (kind === 'delete') return 'Time entry restored';
  if (kind === 'discard') return 'Timer restored';
  if (kind === 'removeAway') return 'Away time counted again';
  if (resumes.length === 1) return 'Timer running again from ' + since(resumes[0]);
  if (resumes.length) return resumes.length + ' timers running again';
  return 'Change undone';
}

export function Toasts({
  toasts: { notices, message, clear, dismiss },
  current,
  undo,
}: {
  toasts: ReturnType<typeof useToasts>;
  current?: UndoOffer;
  undo: (offer: UndoOffer) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [paused, pause] = useState(false);
  // Another change can make the offer stale while the message is showing.
  const offer = message?.undo && message.undo.id === current?.id ? message.undo : undefined;
  useEffect(() => {
    if (!message) return pause(false);
    if (paused) return;
    // Leave time to read what undo does and reach the button.
    const timer = setTimeout(clear, message.undo ? 10000 : 3600);
    return () => clearTimeout(timer);
  }, [message, paused, clear]);
  function leave(action: () => void) {
    const focused = box.current!.contains(document.activeElement);
    action();
    if (focused)
      document
        .querySelector<HTMLElement>(compact ? 'main .runinfo' : 'main h1')
        ?.focus({ preventScroll: true });
  }
  const persistent = (error: boolean) =>
    notices
      .filter((n) => n.error === error)
      .map((n) => (
        <div className={'toast' + (error ? ' failed' : '')} key={n.key}>
          {error && <TriangleAlert />}
          <span>{n.text}</span>
          <button className="iconbutton" title="Dismiss" onClick={() => leave(() => dismiss(n.key))}>
            <X />
          </button>
        </div>
      ));
  return (
    <div className="toasts" ref={box}>
      <div role="alert">{persistent(true)}</div>
      <div role="status" aria-live="polite">
        {persistent(false)}
        {message && (
          <div
            className="toast"
            onPointerEnter={() => pause(true)}
            onPointerLeave={(e) => pause(e.currentTarget.contains(document.activeElement))}
            onFocus={() => pause(true)}
            onBlur={(e) => pause(e.currentTarget.matches(':hover'))}
          >
            <span>
              {message.text}
              {offer && undoEffect(offer) && <small>{undoEffect(offer)}</small>}
            </span>
            {offer && (
              <button className="undo" onClick={() => leave(() => undo(offer))}>
                Undo
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

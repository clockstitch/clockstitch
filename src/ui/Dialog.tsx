import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { compact } from './shared';

export function Dialog({
  title,
  close,
  children,
  warning = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  warning?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const el = ref.current!;
    el.showModal();
    el.querySelector<HTMLElement>('[data-initial]')?.focus();
    return () => {
      el.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      queueMicrotask(() => {
        if (document.activeElement === document.body && !document.querySelector('dialog[open]')) {
          const fallback = compact ? 'main .runinfo' : 'main h1';
          document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true });
        }
      });
    };
  }, []);
  return (
    <dialog
      aria-label={title}
      ref={ref}
      className={'panel ' + (warning ? 'warning' : '')}
      onKeyDown={(e) => {
        // Chromium closes a dialog on a second Escape even if the first was
        // refused. Handle the key so unsaved changes always get the question.
        if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        close();
      }}
    >
      <div className="heading">
        <h2>{title}</h2>
        <button className="iconbutton" title="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function ErrorLine({ error }: { error: string }) {
  return (
    <div role="alert" className="error">
      {error}
    </div>
  );
}

// Use close for Cancel, Escape and the X, and leave for any other action that
// drops the edits. Render confirm inside the dialog, after its form.
export function useUnsaved(close: () => void, changed: () => boolean) {
  const [asking, ask] = useState<{ proceed: () => void }>();
  const leave = (proceed: () => void) => (changed() ? ask({ proceed }) : proceed());
  return {
    leave,
    close: () => leave(close),
    confirm: asking && (
      <Dialog title="Discard your changes?" close={() => ask(undefined)}>
        <p className="dialogcopy">What you entered hasn’t been saved.</p>
        <div className="right">
          <button
            className="ghost danger"
            onClick={() => {
              ask(undefined);
              asking.proceed();
            }}
          >
            Discard changes
          </button>
          <button className="primary" data-initial onClick={() => ask(undefined)}>
            Keep editing
          </button>
        </div>
      </Dialog>
    ),
  };
}

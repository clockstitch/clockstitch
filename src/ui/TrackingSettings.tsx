import { useEffect, useRef, useState } from 'react';
import type { DeviceSettings, ShortcutStatus } from '../model';
import { isModifier, shortcutFrom, shortcutLabel } from '../shortcut';
import { type UI, api } from './shared';
import { Setting } from './Views';

const mac = navigator.platform.startsWith('Mac');
const idleChoices = [0, 5, 10, 15, 30, 60] as const;

// Settings for this computer that change how timers start and what happens
// while nobody is at the keyboard.
export function TrackingSettings({ ui }: { ui: UI }) {
  return (
    <>
      <Setting
        label="When another timer is running"
        sub="Choose what happens when you start a second project. Requests from assistants always ask."
      >
        <select
          aria-label="When another timer is running"
          value={ui.device.onStart}
          onChange={(e) => void ui.setDevice({ onStart: e.target.value as DeviceSettings['onStart'] })}
        >
          <option value="ask">Ask every time</option>
          <option value="switch">Always switch</option>
          <option value="parallel">Always run together</option>
        </select>
      </Setting>
      <Setting
        label="Ask about idle time"
        sub="When you come back, choose whether to keep the time. While a timer runs, Clockstitch checks how long ago you last used the keyboard or mouse. It doesn’t record what you type, click or open. Calls and videos can count as idle."
      >
        <select
          aria-label="Ask about idle time"
          value={ui.device.idleMinutes}
          onChange={(e) =>
            void ui.setDevice({ idleMinutes: Number(e.target.value) as DeviceSettings['idleMinutes'] })
          }
        >
          {idleChoices.map((minutes) => (
            <option key={minutes} value={minutes}>
              {minutes ? 'After ' + (minutes === 60 ? '1 hour' : minutes + ' minutes') : 'Off'}
            </option>
          ))}
        </select>
      </Setting>
      <ShortcutSetting />
    </>
  );
}

function ShortcutSetting() {
  const [status, setStatus] = useState<ShortcutStatus>();
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState('');
  const field = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let current = true;
    void api.miniShortcut().then(
      (value) => {
        if (current) setStatus(value);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, []);
  async function change(keys: string | null) {
    setCapturing(false);
    try {
      const next = await api.miniShortcut(keys);
      setStatus(next);
      setError(next.error ?? '');
    } catch {
      setError('Could not change the shortcut. Try again.');
    }
    field.current?.focus();
  }
  const keys = status?.keys ?? null;
  const inactive = keys !== null && !status!.active;
  return (
    <>
      <Setting
        label="Mini timer shortcut"
        sub="Show or hide the mini timer while you use any other app. No shortcut is set until you choose one."
      >
        <div className="row shortcut">
          {keys !== null && !capturing && <kbd>{shortcutLabel(keys, mac)}</kbd>}
          <button
            ref={field}
            className={'outline' + (capturing ? ' listening' : '')}
            onClick={() => {
              setError('');
              setCapturing(true);
            }}
            onBlur={() => setCapturing(false)}
            onKeyDown={(e) => {
              if (!capturing || (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey)) return;
              // Keep the keys away from the menu, the page and the button itself.
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Escape') return setCapturing(false);
              if (e.repeat || isModifier(e.nativeEvent)) return;
              const next = shortcutFrom(e.nativeEvent);
              if (next) void change(next);
              else setError('Use a letter, a number or a function key.');
            }}
            onKeyUp={(e) => {
              // A button clicks when Space is released.
              if (capturing) e.preventDefault();
            }}
          >
            {capturing ? 'Press the keys…' : keys === null ? 'Set shortcut' : 'Change'}
          </button>
          {keys !== null && !capturing && (
            <button
              className="ghost"
              aria-label="Remove mini timer shortcut"
              onClick={() => void change(null)}
            >
              Remove
            </button>
          )}
        </div>
      </Setting>
      <div role="status" className="sr-only">
        {capturing && 'Press the new shortcut, or Escape to cancel.'}
      </div>
      <div role="alert" className="error shortcut-error">
        {error ||
          (inactive
            ? shortcutLabel(keys, mac) +
              ' isn’t working because your system or another app is using it. Choose different keys.'
            : '')}
      </div>
    </>
  );
}

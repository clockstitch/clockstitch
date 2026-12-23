import { Dialog } from './Dialogs';
import { shortcutLabel } from '../shortcut';
import type { UI } from './shared';

const mac = navigator.platform.startsWith('Mac');
const command = mac ? 'Command' : 'Ctrl';
type Group = [string, [string, string[]][]];
const groups: Group[] = [
  [
    'Anywhere in Clockstitch',
    [
      ['New project', [command, 'N']],
      ['Add time', [command, 'T']],
      ['Search time entries', [command, 'F']],
      ['Timers', [command, '1']],
      ['Time entries', [command, '2']],
      ['Projects', [command, '3']],
      ['Reports', [command, '4']],
      ['Settings', [command, ',']],
      ['Show or hide the mini timer', [command, 'Shift', 'T']],
      ['Keyboard shortcuts', [command, '/']],
    ],
  ],
  [
    'Timers',
    [
      ['Start or stop one of the first nine projects', ['1–9']],
      ['Save a note', ['Enter']],
      ['Cancel a note', ['Esc']],
    ],
  ],
  [
    'Lists and dialogs',
    [
      ['Move a project, with its handle selected', ['↑ or ↓']],
      ['Clear a search, then leave it', ['Esc']],
      ['Close a dialog or the mini timer', ['Esc']],
    ],
  ],
];
export function ShortcutsDialog({ ui, close }: { ui: UI; close: () => void }) {
  const { miniShortcut } = ui.device;
  const system: Group[] = miniShortcut
    ? [['In any app', [['Show or hide the mini timer', shortcutLabel(miniShortcut, mac).split(' + ')]]]]
    : [];
  return (
    <Dialog title="Keyboard shortcuts" close={close}>
      {[...groups, ...system].map(([title, rows]) => (
        <section key={title} className="shortcuts">
          <h3>{title}</h3>
          <dl>
            {rows.map(([label, keys]) => (
              <div key={label}>
                <dt>
                  {label}
                  {keys[0] === '1–9' && !ui.state.settings.shortcuts && <small> Off in Settings</small>}
                </dt>
                <dd>
                  {keys.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Dialog>
  );
}

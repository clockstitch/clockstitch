// Global shortcuts are stored as Electron accelerators. This part has no
// Electron imports, so the capture field and the main process share the rules.
type Keystroke = Pick<KeyboardEvent, 'keyCode' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>;

const named: Record<number, string> = {
  32: 'Space',
  33: 'PageUp',
  34: 'PageDown',
  35: 'End',
  36: 'Home',
  37: 'Left',
  38: 'Up',
  39: 'Right',
  40: 'Down',
  45: 'Insert',
  46: 'Delete',
};
const modifiers = ['Command', 'Control', 'Alt', 'Shift'];

// Key codes follow the keyboard layout and ignore characters typed with Option.
function keyName(code: number) {
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90)) return String.fromCharCode(code);
  if (code >= 112 && code <= 135) return 'F' + (code - 111);
  return named[code];
}
export const isModifier = ({ keyCode }: Keystroke) => [16, 17, 18, 91, 92, 93, 224, 225].includes(keyCode);

export function shortcutFrom(event: Keystroke) {
  const key = keyName(event.keyCode);
  if (!key) return;
  const held = [event.metaKey, event.ctrlKey, event.altKey, event.shiftKey];
  return [...modifiers.filter((_, i) => held[i]), key].join('+');
}

export function shortcutProblem(keys: string, mac: boolean) {
  const parts = keys.split('+');
  const key = parts.pop()!;
  const held = new Set(parts);
  if (
    held.size !== parts.length ||
    parts.some((part) => !modifiers.includes(part)) ||
    !(/^(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4]))$/.test(key) || Object.values(named).includes(key))
  )
    return 'Use a letter, a number or a function key.';
  // Windows keeps its own key for the system.
  if (!mac && held.has('Command')) return 'Use Ctrl, Alt or Shift instead of the Windows key.';
  // One modifier would take common keys such as copy and paste from every app.
  if (held.size < 2)
    return mac
      ? 'Hold at least two of Control, Option, Shift and Command with another key.'
      : 'Hold at least two of Ctrl, Alt and Shift with another key.';
  // The menu already uses this inside the app. Both would open and close the panel at once.
  if (key === 'T' && held.size === 2 && held.has('Shift') && held.has(mac ? 'Command' : 'Control'))
    return shortcutLabel(keys, mac) + ' already works while Clockstitch is in front. Choose different keys.';
}

const macNames: Record<string, string> = {
  Command: 'Command',
  Control: 'Control',
  Alt: 'Option',
};
const shown: Record<string, string> = { Control: 'Ctrl', PageUp: 'Page Up', PageDown: 'Page Down' };
export function shortcutLabel(keys: string, mac: boolean) {
  return keys
    .split('+')
    .map((part) => (mac && macNames[part]) || shown[part] || part)
    .join(' + ');
}

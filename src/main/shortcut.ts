import { globalShortcut, ipcMain } from 'electron';
import type { ShortcutStatus } from '../model';
import { shortcutLabel, shortcutProblem } from '../shortcut';
import { mac, type Context } from './context';
import { changeDevice } from './preferences';
import { showMini, trusted } from './windows';

let active: string | null = null;

const status = (ctx: Context): ShortcutStatus => ({
  keys: ctx.device.miniShortcut,
  active: active !== null && active === ctx.device.miniShortcut,
});

// Electron returns false when another app has the keys.
function register(ctx: Context, keys: string) {
  try {
    return globalShortcut.register(keys, () => {
      if (!ctx.quitting) showMini(ctx);
    });
  } catch {
    return false;
  }
}

export function stopShortcut() {
  if (active) globalShortcut.unregister(active);
  active = null;
}

function change(ctx: Context, keys: string | null): ShortcutStatus {
  const problem = keys === null ? undefined : shortcutProblem(keys, mac);
  if (problem) return { ...status(ctx), error: problem };
  const previous = active;
  if (keys !== null && keys !== previous && !register(ctx, keys))
    return {
      ...status(ctx),
      error:
        shortcutLabel(keys, mac) + ' is already in use by your system or another app. Choose different keys.',
    };
  try {
    changeDevice(ctx, { miniShortcut: keys });
  } catch {
    if (keys !== null && keys !== previous) globalShortcut.unregister(keys);
    return { ...status(ctx), error: 'Could not save this setting on this computer.' };
  }
  // Give up the old keys only once the new ones work and are saved.
  if (previous !== null && previous !== keys) globalShortcut.unregister(previous);
  active = keys;
  return status(ctx);
}

export function registerShortcut(ctx: Context) {
  const keys = ctx.device.miniShortcut;
  // Settings reports a failure. Another app may only hold the keys for now.
  if (keys !== null && !shortcutProblem(keys, mac) && register(ctx, keys)) active = keys;
  ipcMain.handle('mini-shortcut', (e, next: unknown) => {
    trusted(ctx, e);
    if (next === undefined) return status(ctx);
    if (e.sender !== ctx.main.webContents || (next !== null && typeof next !== 'string') || ctx.quitting)
      throw Error('Invalid shortcut.');
    return change(ctx, next);
  });
}

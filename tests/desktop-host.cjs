// Only loaded by the desktop edge tests. Keep system dialogs and files inside
// this launch's disposable profile, including during recovery before app.ready.
const { app, dialog, clipboard, globalShortcut, powerMonitor, shell, Tray } = require('electron');
const { join } = require('node:path');
const { writeFileSync } = require('node:fs');
const home = process.env.CLOCKSTITCH_DATA_DIR;
if (!home) throw Error('A temporary profile is required');
app.setPath('temp', join(home, 'temp'));
globalThis.prompts = [];
const exitAt = process.env.CLOCKSTITCH_TEST_EXIT;
if (exitAt) {
  app.once('will-quit', () => writeFileSync(join(home, 'prompts.json'), JSON.stringify(globalThis.prompts)));
}
dialog.showMessageBoxSync = (options) => {
  globalThis.prompts.push(options);
  if (options.type === 'error') return exitAt === 'prompt' ? 0 : 1;
  return Number(process.env.RECOVERY_DECISION);
};
dialog.showOpenDialogSync = () => (exitAt === 'picker' ? undefined : [process.env.RECOVERY_FILE]);
dialog.showErrorBox = (title, detail) => globalThis.prompts.push({ title, detail });
dialog.showMessageBox = async (_, options) => {
  globalThis.prompts.push(options);
  return { response: globalThis.answer ?? 0, checkboxChecked: false };
};
dialog.showOpenDialog = async (_, options) => {
  globalThis.picker = options;
  const path = globalThis.selection;
  return { canceled: !path, filePaths: path ? [path] : [] };
};
dialog.showSaveDialog = async () => ({ canceled: true });
clipboard.writeText = (text) => (globalThis.copied = text);
shell.openPath = async () => 'Unavailable';
// Never take keys from the person running the tests.
globalThis.hotkeys = new Map();
globalShortcut.register = (keys, press) => {
  if (keys === globalThis.takenKeys || globalThis.hotkeys.has(keys)) return false;
  globalThis.hotkeys.set(keys, press);
  return true;
};
globalShortcut.unregister = (keys) => globalThis.hotkeys.delete(keys);
powerMonitor.getSystemIdleTime = () => globalThis.idleSeconds ?? 0;
if (process.env.CLOCKSTITCH_TEST_STALL) {
  const threads = require('node:worker_threads');
  const { Worker } = threads;
  threads.Worker = class extends Worker {
    constructor(path, options) {
      super(path.endsWith('backup-worker.cjs') ? join(__dirname, 'stalled-worker.cjs') : path, options);
    }
  };
}
const now = Date.now;
Date.now = () => now() + (globalThis.advance ?? 0);
const originalTooltip = Tray.prototype.setToolTip;
Tray.prototype.setToolTip = function (text) {
  globalThis.tray = this;
  return originalTooltip.call(this, text);
};
Tray.prototype.popUpContextMenu = (menu) => (globalThis.menu = menu);
require('../build/main.cjs');

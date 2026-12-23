// Loaded with Electron's -r before the local test app creates any windows.
const { app, dialog, globalShortcut, Notification, shell } = require('electron');
app.setActivationPolicy('accessory');

// Nothing here may reach the person using this Mac. Tests can read these
// records, and can still replace a stub with their own.
globalThis.background = { notices: [], opened: [], badge: '' };
const record = globalThis.background;
Notification.prototype.show = function () {
  record.notices.push(this);
  setImmediate(() => this.emit('show'));
};
Notification.prototype.close = function () {
  this.closed = true;
};
for (const name of ['openExternal', 'openPath'])
  shell[name] = async (target) => {
    record.opened.push(target);
    return '';
  };
shell.showItemInFolder = (target) => record.opened.push(target);
shell.beep = () => {};
globalShortcut.register = () => true;
app.dock.bounce = () => 0;
app.dock.setBadge = (text) => (record.badge = text);
// Default to the safe answer. Every confirmation in Clockstitch puts it first.
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
dialog.showMessageBoxSync = () => 0;
dialog.showErrorBox = () => {};
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
dialog.showOpenDialogSync = () => undefined;
dialog.showSaveDialog = async () => ({ canceled: true });

app.on('browser-window-created', (_, win) => {
  // Keep native show/hide events and isVisible() for the tray and recovery
  // tests. Playwright can still send keys and capture the renderer surface.
  win.setFocusable(false);
  win.setIgnoreMouseEvents(true);
  win.setOpacity(0);
  win.setHiddenInMissionControl(true);
  win.webContents.setBackgroundThrottling(false);
  win.show = () => win.showInactive();
  win.focus = () => {};
  // The mini timer normally changes the app's activation policy across Spaces.
  win.setVisibleOnAllWorkspaces = () => {};
});

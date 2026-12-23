// Loaded with Electron's -r before the local test app creates any windows.
const { app, Notification, shell } = require('electron');
app.setActivationPolicy('accessory');
// Never reach the person using this Mac. Tests that check delivery replace these.
Notification.prototype.show = function () {
  this.emit('show', {});
};
shell.openExternal = async () => {};
shell.openPath = async () => '';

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

import { contextBridge, ipcRenderer } from 'electron';
import type { BudgetUpdate } from './budget';
import type { BackupStatus, Bridge, DeviceSettings, StateUpdate, UpdateStatus } from './model';
function subscribe<T>(channel: string, cb: (data: T) => void) {
  const listener = (_: unknown, data: T) => cb(data);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}
const api: Bridge = {
  billingReport: (query, revision) => ipcRenderer.invoke('billing-report', query, revision),
  billingCsv: (query, revision) => ipcRenderer.invoke('billing-csv', query, revision),
  budgets: () => ipcRenderer.invoke('budgets'),
  checkAlertPermission: () => ipcRenderer.invoke('check-alert-permission'),
  openNotificationSettings: () => ipcRenderer.invoke('open-notification-settings'),
  testBudgetAlert: () => ipcRenderer.invoke('test-budget-alert'),
  onBudgets: (fn) => subscribe<BudgetUpdate>('budget-update', fn),
  updates: (op) => ipcRenderer.invoke('updates', op),
  onUpdate: (fn) => subscribe<UpdateStatus>('update-status', fn),
  transfer: (op) => ipcRenderer.invoke('transfer', op),
  get: (knownRevision?: number) => ipcRenderer.invoke('snapshot', knownRevision),
  history: (day, revision, format?: 'blocks') => ipcRenderer.invoke('history', day, revision, format),
  editBounds: (projectId, entryId, start, end, revision) =>
    ipcRenderer.invoke('edit-bounds', projectId, entryId, start, end, revision),
  search: (query, revision) => ipcRenderer.invoke('search', query, revision),
  projectUse: (projectId) => ipcRenderer.invoke('project-use', projectId),
  entry: (id) => ipcRenderer.invoke('entry', id),
  setup: () => ipcRenderer.invoke('setup'),
  openDataFolder: () => ipcRenderer.invoke('open-data-folder'),
  copyDiagnostics: () => ipcRenderer.invoke('copy-diagnostics'),
  setLogin: (enabled) => ipcRenderer.invoke('login', enabled),
  moveToApplications: () => ipcRenderer.invoke('move-to-applications'),
  setTheme: (theme) => ipcRenderer.invoke('set-theme', theme),
  setDevice: (patch) => ipcRenderer.invoke('set-device', patch),
  miniShortcut: (keys) => ipcRenderer.invoke('mini-shortcut', keys),
  onDevice: (fn) => subscribe<DeviceSettings>('device', fn),
  checkHelper: (client) => ipcRenderer.invoke('check-helper', client),
  backup: (task) => ipcRenderer.invoke('backup', task),
  onBackup: (fn) => subscribe<BackupStatus>('backups', fn),
  activity: (limit) => ipcRenderer.invoke('activity', limit),
  previewUndo: (scope, revision) => ipcRenderer.invoke('preview-undo', scope, revision),
  installAssistant: (client) => ipcRenderer.invoke('install-assistant', client),
  dispatch: (revision, action) => ipcRenderer.invoke('act', revision, action),
  subscribe: (fn) => subscribe<StateUpdate>('state', fn),
  onShow: (fn) => subscribe<string>('page', fn),
  show: (view) => ipcRenderer.send('show', view),
  hide: () => ipcRenderer.send('hide'),
  quit: () => ipcRenderer.send('quit'),
  copy: (key, client) => ipcRenderer.invoke('copy', key, client),
};
contextBridge.exposeInMainWorld('clockstitch', api);

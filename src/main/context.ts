import type { BrowserWindow, Tray } from 'electron';
import type { ApprovalAlert } from '../approval-alert';
import type { BackupClient } from '../backup-client';
import type { LocalBridge } from '../bridge';
import type { BudgetMonitor } from '../budget-monitor';
import type { DeviceSettings } from '../device-settings';
import type { Diagnostics } from '../diagnostics';
import type { ReminderMonitor } from '../reminders';
import type { Service } from '../service';

export const mac = process.platform === 'darwin';

// State shared by the main process modules. main.ts creates one context and
// passes it to every module. State used by one module stays in that module.
export class Context {
  // Assigned in order by boot() in main.ts. Code that can run before or after
  // boot, such as the quit handlers, must still check for them.
  // Preferences for this computer. Replaced on change, so read it when needed.
  device!: DeviceSettings;
  service!: Service;
  backups!: BackupClient;
  budgets!: BudgetMonitor;
  bridge!: LocalBridge;
  approvals!: ApprovalAlert;
  main!: BrowserWindow;
  tray!: Tray;
  // Started after the windows, once sleep and lock events are watched.
  reminders?: ReminderMonitor;
  // Created on first use and again after it closes.
  mini?: BrowserWindow;
  // Set once startup finishes. Quitting waits for backups only after that.
  backupTimer?: ReturnType<typeof setInterval>;
  // Closing has started. Refuse new work and stop messaging the windows.
  quitting = false;
  // Backups are closed, so windows may close for good.
  flushed = false;
  // Each blocks a second dialog of its kind and an update restart.
  transferring = false;
  choosingDestination = false;
  confirmingDelete = false;

  constructor(
    readonly dir: string,
    readonly existingProfile: boolean,
    readonly diagnostics: Diagnostics,
  ) {}
}

import { dialog, shell, type MenuItemConstructorOptions } from 'electron';
import type { Context } from './context';
import { showMain } from './windows';

const repository = 'https://github.com/clockstitch/clockstitch';
const links = {
  guide: repository + '/blob/main/docs/guide.md',
  issues: repository + '/issues/new/choose',
};
// Only open these built-in pages, never an address from a window.
async function openLink(link: keyof typeof links) {
  const url = links[link];
  try {
    await shell.openExternal(url);
  } catch {
    dialog.showErrorBox('Could not open the page', 'Visit ' + url);
  }
}

export const fileMenu = (ctx: Context): MenuItemConstructorOptions => ({
  label: 'File',
  submenu: [
    { label: 'New project', accelerator: 'CmdOrCtrl+N', click: () => showMain(ctx, 'new') },
    { label: 'Add time', accelerator: 'CmdOrCtrl+T', click: () => showMain(ctx, 'add') },
    { type: 'separator' },
    { role: 'close' },
  ],
});

export const viewMenu = (ctx: Context): MenuItemConstructorOptions => ({
  label: 'View',
  submenu: [
    { label: 'Time entries', accelerator: 'CmdOrCtrl+2', click: () => showMain(ctx, 'history') },
    { label: 'Projects', accelerator: 'CmdOrCtrl+3', click: () => showMain(ctx, 'projects') },
    { label: 'Reports', accelerator: 'CmdOrCtrl+4', click: () => showMain(ctx, 'reports') },
    { type: 'separator' },
    { label: 'Search time entries', accelerator: 'CmdOrCtrl+F', click: () => showMain(ctx, 'search') },
    { type: 'separator' },
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
  ],
});

export const helpMenu = (ctx: Context): MenuItemConstructorOptions => ({
  label: 'Help',
  submenu: [
    { label: 'User guide', click: () => void openLink('guide') },
    { label: 'Keyboard shortcuts', accelerator: 'CmdOrCtrl+/', click: () => showMain(ctx, 'shortcuts') },
    { label: 'What’s new', click: () => showMain(ctx, 'highlights') },
    { label: 'Local backups and integrations', click: () => showMain(ctx, 'settings') },
    { type: 'separator' },
    { label: 'Report a problem', click: () => void openLink('issues') },
  ],
});

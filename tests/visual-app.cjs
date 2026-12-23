// Renderer fixtures only. Production Electron IPC is exercised by desktop.mjs.
const { app, BrowserWindow, ipcMain } = require('electron');
const { resolve } = require('node:path');
app.setPath('userData', process.env.CLOCKSTITCH_DATA_DIR);
app.commandLine.appendSwitch('lang', 'en-US');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const now = Number(process.env.FIXTURE_TIME);
const projects = ['Studio', 'Research', 'Planning', 'Operations'].map((name, i) => ({
  name,
  id: i + 1,
  pinned: i === 0,
  color: i,
  icon: i,
  archived: false,
}));
const entries = [
  [1, 42, null],
  [2, 21, null],
  [3, 168, 75],
  [1, 222, 178],
  [4, 285, 242],
].map(([projectId, a, b], i) => ({
  id: i + 1,
  projectId,
  start: now - a * 60000,
  end: b === null ? null : now - b * 60000,
  note: 'Working session',
}));
const state = {
  projects,
  entries,
  settings: { seconds: true, sundayStart: false, shortcuts: true },
  revision: 0,
  pending: null,
};
// The documentation gallery uses the same renderer with additional sample states.
const gallery = process.argv.includes('--gallery');
// The GPU draws a few edges differently each time. Draw on the CPU so that pictures only change with
// the app. The GPU still combines the layers. Without it the blur behind dialogs is wrong.
if (gallery) app.commandLine.appendSwitch('disable-gpu-rasterization');
const status = {
  items: ['manual', 'auto', gallery ? 'upgrade' : 'safety'].map((kind, i) => ({
    kind,
    file: 'fixture-' + i,
    created: now - (i + 1) * 3600000,
    size: 40960,
  })),
  warning: '',
};
function exampleState(state, now, variant) {
  const data = structuredClone(state);
  const notes = [
    'Reviewing the new homepage',
    'Customer interviews',
    'Sprint planning',
    'Typography and color',
    'Weekly check-in',
  ];
  data.entries.forEach((entry, i) => (entry.note = notes[i]));
  data.projects.push({ id: 5, name: 'Brand refresh', color: 4, icon: 4, pinned: false, archived: true });
  if (variant === 'week') {
    for (const [i, mins] of [350, 214, 300, 260, 195].entries()) {
      const start = now - (i + 1) * 86400000 - 300 * 60000;
      data.entries.push({
        id: 6 + i,
        projectId: (i % 4) + 1,
        start,
        end: start + mins * 60000,
        note: 'Design review',
      });
    }
  }
  if (variant === 'empty') {
    data.projects = [];
    data.entries = [];
  }
  if (variant === 'idle') for (const e of data.entries) e.end ??= now - 5 * 60000;
  if (variant === 'single') data.entries[1].end = now - 5 * 60000;
  if (['choose', 'grok', 'skill'].includes(variant)) {
    data.clients =
      variant === 'choose'
        ? []
        : [{ id: 1, name: 'Grok Bot', assistant: 'grok', access: 'ask', connected: variant === 'skill' }];
  }
  if (['connected', 'setup', 'activity'].includes(variant)) {
    data.clients = [
      {
        id: 1,
        name: 'Work assistant',
        access: variant === 'setup' ? 'ask' : 'routine',
        connected: variant !== 'setup',
      },
      { id: 2, name: 'Meeting notes', access: 'ask', connected: true },
      { id: 3, name: 'Weekly recap', access: 'read', connected: true },
    ].slice(0, variant === 'setup' ? 1 : 3);
    if (variant !== 'setup')
      data.activity = [
        {
          id: 4,
          source: 'Work assistant',
          op: 'add',
          project: 'Studio',
          start: new Date(2026, 11, 12, 9).getTime(),
          end: new Date(2026, 11, 12, 11).getTime(),
          at: now - 120000,
          automatic: true,
          canUndo: true,
        },
        {
          id: 3,
          source: 'Meeting notes',
          op: 'edit',
          project: 'Planning',
          at: now - 1800000,
          automatic: false,
        },
        {
          id: 2,
          source: 'Work assistant',
          op: 'start',
          project: 'Research',
          at: now - 2700000,
          automatic: true,
          canUndo: true,
        },
        {
          id: 1,
          source: 'Work assistant',
          op: 'create',
          project: 'Operations',
          at: now - 7200000,
          automatic: true,
          undone: true,
        },
      ];
  }
  if (variant === 'request')
    data.pending = {
      id: 'sample',
      source: 'Work assistant',
      expires: now + 41000,
      op: 'create',
      name: 'Website redesign',
    };
  if (variant === 'crowded') {
    data.entries.push({
      id: 6,
      projectId: 4,
      start: now - 240 * 60000,
      end: now - 238 * 60000,
      note: 'Daily review',
    });
    data.entries.push({
      id: 7,
      projectId: 4,
      start: now - 237 * 60000,
      end: now - 235 * 60000,
      note: 'Follow-up',
    });
  }
  return data;
}
const option = (event, name) => new URL(event.sender.getURL()).searchParams.get(name);
// These scenes run the app's own store, reports and search on a sample profile.
// Every page load starts from the same work.
let sample, sampleWork;
if (gallery) {
  const { sampleProfile } = require(process.env.GALLERY_DATA);
  sampleWork = (sender) => sampleProfile(now, (update) => sender.send('state', update));
  const read =
    (name) =>
    (event, ...args) => {
      if (!sample) throw Error('This scene has no sample profile.');
      return sample[name](...args);
    };
  for (const [channel, name] of [
    ['history', 'history'],
    ['entry', 'entry'],
    ['search', 'search'],
    ['billing-report', 'report'],
  ])
    ipcMain.handle(channel, read(name));
  ipcMain.handle('budgets', () => sample?.budgets());
  // An installed app that is allowed to send notifications.
  ipcMain.handle('check-alert-permission', () => 'allowed');
  ipcMain.handle('mini-shortcut', () => ({ keys: device.miniShortcut, active: false }));
}
ipcMain.handle('snapshot', (event, revision) => {
  if (!gallery) return state;
  const scene = option(event, 'scene');
  if (!['work', 'note-request'].includes(scene)) {
    sample = undefined;
    return exampleState(state, now, scene);
  }
  // The window asks again with its revision, and only needs a newer state.
  if (sample && revision !== undefined) {
    const current = sample.snapshot();
    return current.revision === revision ? undefined : current;
  }
  sample = sampleWork(event.sender);
  if (scene === 'note-request') sample.request();
  return sample.snapshot();
});
ipcMain.handle('updates', (event) => {
  const current = require('../package.json').version;
  if (gallery && new URL(event.sender.getURL()).searchParams.get('scene') === 'update') {
    const [major, minor, patch] = current.split('.');
    return { current, latest: [major, minor, Number(patch) + 1].join('.'), stage: 'ready' };
  }
  return { current, stage: 'idle' };
});
// Reproduce the ordering seen on Windows. Hold the first acknowledgement
// until the renderer sends its next action against the committed revision.
let acknowledge;
ipcMain.handle('act', async (event, revision, action) => {
  if (sample) return sample.act(revision, action);
  if (action.kind !== 'stop' || revision !== state.revision) throw Error('Unexpected timer action');
  state.entries = state.entries.map((e) =>
    e.projectId === action.id && e.end === null ? { ...e, end: now } : e,
  );
  state.revision++;
  event.sender.send('state', state);
  if (revision === 0) await new Promise((resolve) => (acknowledge = resolve));
  else acknowledge();
  return {};
});
let device = {
  // The reviewed images show 12-hour times on every computer.
  clock: '12',
  onStart: 'ask',
  idleMinutes: 0,
  miniShortcut: null,
  autoDownload: true,
  currency: null,
};
ipcMain.handle('set-device', (event, patch) => {
  device = { ...device, ...patch };
  event.sender.send('device', device);
  return device;
});
ipcMain.handle('setup', (event) =>
  gallery
    ? {
        path: 'Local storage',
        theme: option(event, 'theme') ?? 'dark',
        device,
        installed: true,
        login: false,
      }
    : { path: 'Local storage', theme: 'system', device },
);
ipcMain.handle('backup', (_, task) =>
  task.kind === 'preview'
    ? {
        preview: {
          created: status.items[0].created,
          revision: 0,
          projects: gallery ? 5 : 4,
          sessions: 5,
          running: ['Studio', 'Research'],
          token: 'example',
        },
      }
    : { status },
);
let window;
app.whenReady().then(() => {
  window = new BrowserWindow({
    show: false,
    width: 1024,
    height: 710,
    frame: false,
    useContentSize: true,
    webPreferences: {
      preload: resolve('build', 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  if (!gallery) window.show();
  window.loadURL('about:blank');
});

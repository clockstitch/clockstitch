// Run the actual main entry point with deterministic platform callbacks. The
// native Electron suites exercise the real window, worker and IPC boundaries.
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { compileFunction } from 'node:vm';
import { build } from 'esbuild';
import * as deviceSettings from '../src/device-settings.ts';
import * as diagnostics from '../src/diagnostics.ts';
import * as restore from '../src/restore.ts';
import * as timeZone from '../src/time-zone.ts';
import * as profiles from '../src/helper-profiles.ts';
import * as approvalAlert from '../src/approval-alert.ts';
import * as assistantInstall from '../src/assistant-install.ts';
import * as assistantSetup from '../src/assistant-setup.ts';
import * as installation from '../src/install-update.ts';
import { InstallError, ManualInstallError } from '../src/updates.ts';
import * as profile from '../src/profile.ts';
import * as recovery from '../src/recovery.ts';
import { Service } from '../src/service.ts';
import { Tracker } from '../src/store.ts';
import { awayHandler } from '../src/away.ts';
import * as shortcuts from '../src/shortcut.ts';
import * as timeFormat from '../src/time-format.ts';
import * as model from '../src/model.ts';
import * as billing from '../src/billing.ts';
import * as billingModel from '../src/billing-model.ts';
import * as validation from '../src/validation.ts';
import * as budgetMonitor from '../src/budget-monitor.ts';
import * as reminders from '../src/reminders.ts';

const entry = resolve('src/main.ts');
const load = createRequire(entry);
// Bundle the entry with src/main/ so that every split module sees the injected
// process, timers and console. Other modules stay external and are resolved by
// the modules map in desktop(), keyed by their path relative to src.
const split = {
  name: 'main-process',
  setup(builder) {
    builder.onResolve({ filter: /^\./ }, ({ path, importer }) => {
      const id = relative(dirname(entry), resolve(dirname(importer), path)).replaceAll('\\', '/');
      if (id.startsWith('main/')) return;
      return { path: id.startsWith('.') ? id : './' + id, external: true };
    });
  },
};
const bundled = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  plugins: [split],
});
const code = bundled.outputFiles[0].text;
const start = compileFunction(code, [
  'require',
  '__dirname',
  'process',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'console',
]);

// Keep separate clocks for callbacks and wall time. A queued callback may
// still arrive after its interval has been cleared or a window destroyed.
function scheduler() {
  const tasks = new Set();
  function schedule(callback, ms) {
    const timer = { ms, callback, unref() {} };
    tasks.add(timer);
    return timer;
  }
  function take(ms, { newest = false } = {}) {
    const pending = [...tasks];
    const task = (newest ? pending.reverse() : pending).find((task) => task.ms === ms);
    if (!task) throw Error('No timer scheduled at ' + ms + 'ms');
    tasks.delete(task);
    return task.callback;
  }
  return { schedule, take, clear: (task) => tasks.delete(task) };
}

export async function desktop(t, options = {}) {
  const { platform = 'win32', locked = false, login = false, failure, shortcut } = options;
  const home = mkdtempSync(join(tmpdir(), 'clockstitch-main-'));
  const paths = { appData: home, temp: home };
  const calls = { messages: [], errors: [], jobs: [], updates: [], launches: [], shortcuts: [], quits: 0 };
  const windows = [];
  const time = scheduler();
  const handlers = new Map();
  const clock = { now: Date.now(), ahead: 0 };
  const process = Object.assign(new EventEmitter(), {
    platform,
    argv: [],
    resourcesPath: join(home, 'Resources'),
    execPath: join(home, 'Clockstitch.exe'),
    env: { SystemRoot: join(home, 'Windows'), LOCALAPPDATA: join(home, 'Local') },
    umask() {},
    kill: (...args) => (calls.killed = args),
  });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    setName(name) {
      this.name = name;
    },
    setAppUserModelId() {},
    setPath(key, value) {
      paths[key] = value;
    },
    getPath(key) {
      return paths[key];
    },
    getVersion: () => '1.0.0',
    getLoginItemSettings: () => ({ wasOpenedAtLogin: login, openAtLogin: login }),
    requestSingleInstanceLock: () => !locked,
    isInApplicationsFolder: () => !!options.installed,
    whenReady: () => Promise.resolve(),
    relaunch(options) {
      calls.relaunch = options;
    },
    exit(code) {
      calls.exitCode = code;
    },
    quit() {
      calls.quits++;
    },
    dock: { bounce() {}, setBadge: (text) => (calls.badge = text) },
  });
  t.after(() => {
    if (calls.exitCode === undefined) app.emit('will-quit');
    rmSync(home, { recursive: true, force: true });
  });
  class BrowserWindow extends EventEmitter {
    visible = false;
    destroyed = false;
    minimized = false;
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      send: (...args) => calls.messages.push(args),
      setWindowOpenHandler(handler) {
        this.open = handler;
      },
      session: {
        setPermissionCheckHandler(handler) {
          this.check = handler;
        },
        setPermissionRequestHandler(handler) {
          this.request = handler;
        },
      },
    });
    constructor(config) {
      super();
      this.config = config;
      windows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return this.minimized;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return !!this.focused;
    }
    showInactive() {
      this.visible = true;
      calls.revealed = (calls.revealed ?? 0) + 1;
    }
    flashFrame(on) {
      calls.flashing = on;
    }
    isFullScreen() {
      return false;
    }
    restore() {
      this.minimized = false;
    }
    focus() {}
    show() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    loadURL(url) {
      this.webContents.mainFrame.url = url;
    }
    setBounds(value) {
      this.bounds = value;
    }
    setBackgroundColor(value) {
      this.color = value;
    }
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop() {}
  }
  class Tray extends EventEmitter {
    constructor(image) {
      super();
      calls.tray = this;
      this.image = image;
    }
    setImage(value) {
      this.image = value;
    }
    setToolTip(value) {
      this.tip = value;
    }
    setTitle(value) {
      this.title = value;
    }
    getBounds() {
      return { width: 0 };
    }
    isDestroyed() {
      return !!this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const dialog = {
    showErrorBox: (...args) => calls.errors.push(args),
    showOpenDialog: async () => ({ filePaths: ['input.csv'] }),
    showSaveDialog: async () => ({ filePath: 'output.csv' }),
    showMessageBox: async (_, options) => {
      calls.prompt = options;
      return { response: 1 };
    },
    showMessageBoxSync: (options) => {
      calls.prompt = options;
      return options.type === 'error' ? 1 : 0;
    },
    showOpenDialogSync: () => ['example.sqlite'],
  };
  const shell = {
    openExternal: async (url) => {
      calls.launches.push(url);
    },
    openPath: async (path) => {
      calls.launches.push(path);
      return '';
    },
    readShortcutLink: () => ({ target: shortcut ?? process.execPath.toUpperCase() }),
    writeShortcutLink: (...args) => calls.shortcuts.push(args),
  };
  const nativeTheme = new EventEmitter();
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleTime: () => calls.idle ?? 0 });
  const taken = new Set(options.taken);
  const hotkeys = new Map();
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, fn) => handlers.set(name, fn) });
  const electron = {
    app,
    Notification: class extends EventEmitter {
      static isSupported() {
        return options.notifications !== false;
      }
      constructor(value) {
        super();
        this.options = value;
      }
      show() {
        if (options.notifications === 'denied') throw Error('OS refusal');
        (calls.notifications ??= []).push(this);
      }
      close() {
        this.closed = true;
      }
    },
    clipboard: {
      async writeText(text) {
        if (calls.clipboardFailure) throw Error(calls.clipboardFailure);
        calls.copied = text;
      },
    },
    BrowserWindow,
    dialog,
    ipcMain,
    nativeTheme,
    powerMonitor,
    systemPreferences: { getUserDefault: (key) => key === options.macClock },
    globalShortcut: {
      register(keys, press) {
        if (taken.has(keys) || hotkeys.has(keys)) return false;
        hotkeys.set(keys, press);
        return true;
      },
      unregister: (keys) => hotkeys.delete(keys),
    },
    shell,
    Tray,
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    Menu: {
      buildFromTemplate: (menu) => menu,
      setApplicationMenu(menu) {
        calls.menu = menu;
      },
    },
    nativeImage: { createFromPath: (path) => ({ path, setTemplateImage() {} }) },
    screen: {
      getCursorScreenPoint: () => ({ x: 780, y: 890 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 900 } }),
    },
  };
  class BackupClient {
    constructor() {
      calls.worker = this;
    }
    async run(job) {
      calls.jobs.push(job.kind);
      return this.reply?.(job) ?? {};
    }
    terminate() {
      calls.terminated = true;
    }
  }
  class LocalBridge {
    constructor(_, service, error) {
      calls.service = service;
      calls.bridgeError = error;
    }
    sync(value) {
      calls.enabled = value;
    }
    stop() {
      calls.enabled = false;
    }
  }
  class Updates {
    constructor(options) {
      calls.updater = options;
    }
    status() {
      return { latest: '2.0.0' };
    }
    async run(op) {
      calls.updates.push(op);
      if (op === 'install') await calls.updater.install('verified.exe', '2.0.0', Date.now() + 60000);
    }
  }
  class TestTracker extends Tracker {
    constructor(file) {
      if (failure === 'corrupt') throw Object.assign(Error('damaged'), { errcode: 26 });
      super(file);
    }
    current() {
      if (failure === 'snapshot') throw Error('Unable to read history');
      return super.current();
    }
    close() {
      calls.storeClosed = true;
      super.close();
    }
  }
  const modules = {
    electron,
    './profile': profile,
    // Reuse the service's ESM instance. A fallback require compiles model.ts
    // a second time with different offsets under the same coverage URL.
    './model': model,
    './billing': billing,
    './device-settings': deviceSettings,
    './diagnostics': diagnostics,
    './restore': restore,
    './time-zone': {
      timeZoneWatcher: (change) => timeZone.timeZoneWatcher(change, options.zone ?? (() => 'UTC')),
    },
    './billing-model': billingModel,
    './validation': validation,
    './budget-monitor': budgetMonitor,
    './reminders': {
      ...reminders,
      // Time asleep passes for reminders too.
      ReminderMonitor: class extends reminders.ReminderMonitor {
        constructor(source, away) {
          super({ ...source, clock: () => Date.now() + clock.ahead }, away);
        }
      },
    },
    './helper-profiles': profiles,
    './assistant-setup': assistantSetup,
    './assistant-install': assistantInstall,
    './approval-alert': approvalAlert,
    '../skills/clockstitch/SKILL.md': readFileSync('skills/clockstitch/SKILL.md', 'utf8'),
    './recovery': recovery,
    './backup-client': { BackupClient, folderResponds: async (folder) => !!folder },
    './bridge': { LocalBridge },
    './updates': { Updates, InstallError, ManualInstallError },
    './install-update': installation,
    'node:original-fs': load('node:fs'),
    './store': { Tracker: TestTracker },
    './service': {
      Service: class extends Service {
        constructor(...args) {
          super(...args);
          calls.transfer = args[3];
        }
      },
    },
    './shortcut': shortcuts,
    './time-format': timeFormat,
    './away': {
      awayHandler: (review, _, threshold) => awayHandler(review, () => clock.now, threshold),
    },
    'node:module': {
      createRequire: () => () => (reply) => reply(options.macPermission ?? 'allowed'),
    },
    'node:child_process': {
      execFile(command, args, settings, done) {
        if (command.endsWith('powershell.exe')) {
          calls.permissionArgs = args;
          return done(null, { stdout: options.toastSetting ?? 'Enabled' });
        }
        calls.helper = { command, args, options: settings };
        done(null, { stdout: JSON.stringify({ running: 'invalid' }) });
      },
    },
  };
  if (failure === 'corrupt') {
    modules['./recovery'] = {
      isDamagedDatabase: recovery.isDamagedDatabase,
      recoverDatabase: (_, __, confirm) =>
        confirm({ created: clock.now, data: { projects: [] }, sessions: 0, running: new Set() }) !== 'cancel',
    };
  }
  if (options.profile) {
    const dir = join(platform === 'win32' ? process.env.LOCALAPPDATA : home, 'Clockstitch Time Tracker');
    mkdirSync(dir, { recursive: true });
    options.profile(dir);
  }
  start(
    (id) => modules[id] ?? load(id),
    resolve('build'),
    process,
    time.schedule,
    time.schedule,
    time.clear,
    time.clear,
    { error: (error) => calls.errors.push(error) },
  );
  await flush();
  const main = windows[0];
  const as = (web, name, ...args) => handlers.get(name)({ sender: web, senderFrame: web.mainFrame }, ...args);
  const invoke = Object.assign((name, ...args) => as(main.webContents, name, ...args), { as });
  function menu(label) {
    const item = calls.menu.flatMap((item) => item.submenu ?? []).find((item) => item.label === label);
    item.click();
  }
  function act(action) {
    const service = calls.service;
    service.dispatch(service.snapshot().revision, action);
  }
  async function sleep() {
    clock.now = Date.now();
    powerMonitor.emit('suspend');
    clock.now += 31 * 60000;
    clock.ahead += 31 * 60000;
    powerMonitor.emit('resume');
    await flush();
  }
  return {
    app,
    calls,
    dialog,
    shell,
    main,
    windows,
    paths,
    time,
    invoke,
    menu,
    act,
    process,
    sleep,
    nativeTheme,
    powerMonitor,
    hotkeys,
    clock,
    hasBounds: () => existsSync(join(paths.userData, 'window-state.json')),
  };
}

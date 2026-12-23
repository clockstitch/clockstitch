import { flipFuses, FuseV1Options as F, FuseVersion } from '@electron/fuses';
import headers from 'node-api-headers';
import { packager } from '@electron/packager';
import { mkdir, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { cache, runtime, version } from './runtime.mjs';
export async function bundleApp(platform, arch, out) {
  const meta = JSON.parse(await readFile('build/package.json', 'utf8'));
  const mac = platform === 'darwin';
  for (const cpu of arch === 'universal' ? ['arm64', 'x64'] : [arch]) await runtime(platform, cpu);
  const [dir] = await packager({
    dir: resolve('build'),
    name: 'Clockstitch',
    executableName: 'Clockstitch',
    out,
    arch,
    platform,
    overwrite: true,
    prune: false,
    asar: true,
    osxUniversal: { mergeASARs: true },
    appBundleId: 'app.clockstitch.timetracker',
    appCategoryType: 'public.app-category.productivity',
    electronVersion: version,
    electronZipDir: cache,
    appVersion: meta.version,
    icon: resolve('build/mark.' + (mac ? 'icns' : 'ico')),
    ignore: [
      // Keep command wrappers out of the app archive, including stale build outputs.
      /^\/(?:[^/.]+(?:\.cmd)?|connector\.cjs|mark\.icns)$/,
      mac ? /^\/tray-\d+\.(?:ico|png)$/ : /^\/trayTemplate(?:@2x)?\.png$/,
    ],
    extraResource: [
      resolve('build/connector.cjs'),
      ...(mac ? [resolve('build/clockstitch')] : []),
      resolve('build/NOTICES.txt'),
    ],
    win32metadata: { CompanyName: 'Clockstitch', FileDescription: 'Clockstitch time tracker' },
  });
  if (mac) {
    execFileSync('xcrun', [
      'clang',
      '-bundle',
      '-undefined',
      'dynamic_lookup',
      '-arch',
      'arm64',
      '-arch',
      'x86_64',
      '-mmacosx-version-min=12.0',
      '-O2',
      '-fobjc-arc',
      '-framework',
      'Foundation',
      '-framework',
      'UserNotifications',
      '-I',
      headers.include_dir,
      'scripts/notification-permission.m',
      '-o',
      resolve(dir, 'Clockstitch.app/Contents/Resources/notification-permission.node'),
    ]);
    const helpers = resolve(dir, 'Clockstitch.app/Contents/Helpers');
    await mkdir(helpers, { recursive: true });
    execFileSync('xcrun', [
      'clang',
      '-arch',
      'arm64',
      '-arch',
      'x86_64',
      '-mmacosx-version-min=12.0',
      '-O2',
      '-fobjc-arc',
      '-framework',
      'Foundation',
      '-lsqlite3',
      'scripts/installers/mac-update.m',
      '-o',
      resolve(helpers, 'ClockstitchUpdate'),
    ]);
  }
  // Keep the CLI/MCP entry point and Playwright's installed-binary inspector.
  // Runtime switches must be written before signing either platform.
  await flipFuses(resolve(dir, mac ? 'Clockstitch.app' : 'Clockstitch.exe'), {
    version: FuseVersion.V1,
    [F.RunAsNode]: true,
    [F.EnableCookieEncryption]: true,
    [F.EnableNodeOptionsEnvironmentVariable]: false,
    [F.EnableEmbeddedAsarIntegrityValidation]: true,
    [F.OnlyLoadAppFromAsar]: true,
    [F.GrantFileProtocolExtraPrivileges]: false,
  });
  return dir;
}

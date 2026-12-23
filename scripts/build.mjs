import { build } from 'esbuild';
import { mkdir, writeFile, readFile, copyFile, readdir, rm } from 'node:fs/promises';
import { icons } from './icons.mjs';
import { highlightDefines } from './highlights.mjs';
import { shippedPackages } from './audit-gate.mjs';
await mkdir('build', { recursive: true });
const release = JSON.parse(await readFile('package.json', 'utf8'));
const common = { bundle: true, metafile: true, minify: true, legalComments: 'inline' };
const jobs = await Promise.all([
  build({
    ...common,
    platform: 'node',
    loader: { '.md': 'text' },
    format: 'cjs',
    target: 'node22',
    entryPoints: ['src/main.ts', 'src/preload.ts', 'src/connector.ts', 'src/backup-worker.ts'],
    outdir: 'build',
    outExtension: { '.js': '.cjs' },
    external: ['electron'],
  }),
  build({
    ...common,
    platform: 'browser',
    target: 'chrome135',
    entryPoints: ['src/ui/App.tsx'],
    outfile: 'build/ui.js',
    define: { 'process.env.NODE_ENV': '"production"', ...highlightDefines() },
  }),
  build({
    entryPoints: ['src/ui/style.css'],
    outfile: 'build/style.css',
    bundle: true,
    external: ['*.woff2'],
    metafile: true,
    minify: true,
    target: 'chrome135',
  }),
]);
await copyFile('src/ui/index.html', 'build/index.html');
const fonts = ['sora', 'jetbrains-mono', 'mulish'];
for (const f of fonts)
  await copyFile(
    'node_modules/@fontsource-variable/' + f + '/files/' + f + '-latin-wght-normal.woff2',
    'build/' + f + '.woff2',
  );
const packages = new Set([
  ...jobs.flatMap((job) =>
    Object.keys(job.metafile.inputs)
      .map((file) => file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1])
      .filter(Boolean),
  ),
  ...fonts.map((f) => 'node_modules/@fontsource-variable/' + f),
]);
// Security checks read the lockfile to tell app code from build tools.
const { folders } = shippedPackages(JSON.parse(await readFile('package-lock.json', 'utf8')));
const unlisted = [...packages]
  .map((folder) => folder.slice(folder.indexOf('node_modules/')))
  .filter((folder) => !folders.has(folder));
if (unlisted.length)
  throw Error('The app bundles ' + unlisted.join(', ') + '. Move it from devDependencies to dependencies.');
let notices = '';
for (const folder of packages) {
  const license = (await readdir(folder)).find((f) => /^licen[cs]e(\.|$)/i.test(f));
  if (license) notices += folder + '\n' + (await readFile(folder + '/' + license, 'utf8')) + '\n\n';
}
await writeFile('build/NOTICES.txt', notices);
await writeFile(
  'build/package.json',
  JSON.stringify({
    name: 'clockstitch',
    productName: 'Clockstitch',
    version: release.version,
    main: 'main.cjs',
  }),
);
await copyFile('assets/mark.svg', 'build/mark.svg');
await icons();
await writeFile(
  'build/clockstitch',
  `#!/bin/sh
set -eu
here=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
binary="$here/../MacOS/Clockstitch"
if [ ! -x "$binary" ]; then binary="$here/../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"; fi
ELECTRON_RUN_AS_NODE=1 exec "$binary" "$here/connector.cjs" "$@"
`,
  { mode: 0o755 },
);
await rm('build/clockstitch.cmd', { force: true });

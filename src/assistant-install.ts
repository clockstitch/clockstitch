import { crc32 } from 'node:zlib';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LocalServer } from './assistant-setup';
import { bundleFile } from './helper-profiles';
import type { Assistant, InstallResult } from './model';

// Both links are documented by the app that receives them, and both apps show
// the server for review before adding it. They carry the profile reference and
// local paths, never the credential.
// https://cursor.com/docs/context/mcp/install-links
export function cursorLink(name: string, server: LocalServer) {
  const config = Buffer.from(JSON.stringify({ type: 'stdio', ...server })).toString('base64');
  return (
    'cursor://anysphere.cursor-deeplink/mcp/install?name=' +
    encodeURIComponent(name) +
    '&config=' +
    encodeURIComponent(config)
  );
}
// https://code.visualstudio.com/api/extension-guides/ai/mcp
export function codeLink(name: string, server: LocalServer) {
  return 'vscode:mcp/install?' + encodeURIComponent(JSON.stringify({ name, type: 'stdio', ...server }));
}

// A stored (uncompressed) zip archive with a fixed date, enough for two small text files.
function zip(files: Record<string, string>) {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(text);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // Version needed
    common.writeUInt16LE(0x800, 2); // UTF-8 names
    common.writeUInt16LE(0x21, 8); // 1 January 1980
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    common.copy(entry, 6);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name, data]);
    parts.push(local);
    offset += local.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, index, end]);
}

// Claude Desktop runs the launcher with its own Node.js. Loading the installed
// connector, instead of a copy, keeps it in step with app updates.
// https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md
export function claudeBundle(name: string, label: string, version: string, { args, env }: LocalServer) {
  const [script, ...rest] = args;
  const { CLOCKSTITCH_DATA_DIR, CLOCKSTITCH_PROFILE } = env;
  const manifest = {
    manifest_version: '0.3',
    name,
    display_name: label,
    version,
    description: 'Track project time in the Clockstitch app on this computer.',
    author: { name: 'Clockstitch' },
    server: {
      type: 'node',
      entry_point: 'server/index.cjs',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.cjs'],
        env: { CLOCKSTITCH_DATA_DIR, CLOCKSTITCH_PROFILE },
      },
    },
    compatibility: { platforms: ['darwin', 'win32'] },
  };
  const launcher = `const script = ${JSON.stringify(script)};
process.argv = [process.execPath, script, ...${JSON.stringify(rest)}];
if (require('node:fs').existsSync(script)) require(script);
else {
  console.error('Clockstitch was moved or removed. Set up Claude Desktop again from Clockstitch.');
  process.exitCode = 1;
}
`;
  return zip({ 'manifest.json': JSON.stringify(manifest, null, 2), 'server/index.cjs': launcher });
}

type Shell = {
  openExternal: (url: string) => Promise<void>;
  openPath: (path: string) => Promise<string>;
  showItemInFolder: (path: string) => void;
};
// Hands the setup to the other app. Clockstitch never edits its configuration.
export async function installAssistant(
  shell: Shell,
  dir: string,
  version: string,
  client: { name: string; assistant?: Assistant },
  setup: { name: string; server: LocalServer },
): Promise<InstallResult> {
  if (client.assistant === 'claudeDesktop') {
    const file = join(dir, bundleFile(setup.server.env.CLOCKSTITCH_PROFILE));
    const temp = file.replace(/\.mcpb$/, '.tmp');
    writeFileSync(
      temp,
      claudeBundle(setup.name, 'Clockstitch (' + client.name + ')', version, setup.server),
      {
        mode: 0o600,
      },
    );
    renameSync(temp, file);
    if (!(await shell.openPath(file))) return 'opened';
    shell.showItemInFolder(file);
    return 'folder';
  }
  const link = { cursor: cursorLink, vscode: codeLink }[client.assistant as string];
  if (!link) throw Error('Unknown setup option.');
  try {
    await shell.openExternal(link(setup.name, setup.server));
    return 'opened';
  } catch {
    return 'failed';
  }
}

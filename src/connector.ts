import { readProfile } from './helper-profiles';
import { connectorRoot, profileDir } from './profile';
import { request } from './connector-client';
import { homedir } from 'node:os';
import { parseCommand } from './commands';

const dataDir = profileDir(
  connectorRoot(process.platform, process.env, homedir()),
  process.env.CLOCKSTITCH_DATA_DIR,
);
const args = process.argv.slice(2);
async function main() {
  const profile = args[0] === '--profile' ? (args.splice(0, 2)[1] ?? '') : process.env.CLOCKSTITCH_PROFILE;
  // An obsolete configuration must never fall through to unnamed app access.
  const obsolete =
    process.env.CLOCKSTITCH_CONNECTION !== undefined ||
    args[0] === '--connection' ||
    !!args[0]?.startsWith('--connection=');
  // Read again for each request. A connection can be revoked or restored while
  // an MCP client keeps this process running.
  const connection = () => {
    if (obsolete)
      throw Error(
        'Remove the old connection code and copy fresh setup instructions from Clockstitch Settings → Integrations.',
      );
    if (profile === undefined)
      throw Error(
        'Connect an assistant in Clockstitch Settings → Integrations and copy fresh setup instructions.',
      );
    return readProfile(dataDir, profile);
  };
  // Start the server even without a usable connection. A client only reports
  // that a server failed to start, while a tool can say how to fix it.
  if (args.at(-1) === 'mcp' && (args.length === 1 || obsolete)) {
    // One-shot desktop commands don't need the MCP server or transport.
    const { serve } = await import('./connector-tools');
    return serve((input, signal) => {
      let code;
      try {
        code = connection();
      } catch (e) {
        throw Error('This assistant is not connected to Clockstitch. ' + (e as Error).message, {
          cause: e,
        });
      }
      return request(dataDir, input, signal, code);
    });
  }
  const code = connection();
  const input = await parseCommand(args);
  if (input === 'mcp') return;
  console.log(
    JSON.stringify(await request(dataDir, input, undefined, code)).replace(
      /[^\x20-\x7e]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    ),
  );
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});

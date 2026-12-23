import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { clientWaitMs } from './approval';
import { validAddress } from './commands';
import type { Tool } from './model';

export function request(
  dataDir: string,
  input: Tool,
  signal?: AbortSignal,
  connection?: string,
): Promise<unknown> {
  // Only connected assistants have a local profile, so without an endpoint the
  // app itself is closed.
  const unavailable = 'Clockstitch is not running. Open Clockstitch on this computer, then try again.';
  return new Promise((resolve, reject) => {
    let descriptor;
    try {
      descriptor = JSON.parse(readFileSync(join(dataDir, 'local-access.json'), 'utf8'));
    } catch {
      return reject(Error(unavailable));
    }
    const { address, token } = descriptor;
    if (!validAddress(address)) return reject(Error(unavailable));
    if (signal?.aborted) return reject(Error('Clockstitch closed the connection.'));
    const socket = createConnection(address);
    const abort = () => socket.destroy();
    socket.on('error', () => reject(Error(unavailable)));
    socket.once('close', () => {
      signal?.removeEventListener('abort', abort);
      reject(Error('Clockstitch closed the connection.'));
    });
    socket.setTimeout(clientWaitMs(input.op), abort);
    signal?.addEventListener('abort', abort, { once: true });
    socket.setEncoding('utf8');
    socket.on('connect', () =>
      socket.write(
        JSON.stringify({ token, connection, input, source: signal ? 'Local MCP' : 'Desktop helper' }) + '\n',
      ),
    );
    let buffer = '';
    socket.on('data', (chunk: string) => {
      // Only scan the new text. Searching the entire prefix after every read
      // repeatedly copies large, fragmented replies.
      if (buffer.length + chunk.length > 4 * 1024 * 1024) return abort();
      const end = chunk.indexOf('\n');
      if (end < 0) {
        buffer += chunk;
        return;
      }
      try {
        const reply = JSON.parse(buffer + chunk.slice(0, end));
        if (reply.error) reject(Error(reply.error));
        else resolve(reply.result);
      } catch {
        reject(Error('Invalid response from Clockstitch.'));
      }
      socket.destroy();
    });
  });
}

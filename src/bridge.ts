import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { bridgeWaitMs } from './approval';
import { bridgeAddress } from './commands';
import { type Service } from './service';

function validToken(actual: unknown, expected: string) {
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/.test(actual)) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

// One random endpoint per app session. No HTTP port or public listener.
export class LocalBridge {
  private server?: Server;
  private descriptor: string;
  private sockets = new Set<Socket>();
  constructor(
    dir: string,
    private service: Service,
    private onError: (e: Error) => void,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.descriptor = join(dir, 'local-access.json');
    rmSync(this.descriptor, { force: true });
  }
  sync(enabled: boolean) {
    if (!enabled) {
      this.stop();
      return;
    }
    if (this.server) return;
    const token = randomBytes(32).toString('hex');
    const suffix = randomBytes(18).toString('hex');
    const address = bridgeAddress(this.platform, suffix);
    const server = createServer((socket) => this.accept(socket, token));
    server.maxConnections = 32;
    this.server = server;
    const fail = (error: Error) => {
      if (this.server === server) {
        this.stop();
        this.onError(error);
      }
    };
    server.on('error', fail);
    server.listen(address, () => {
      if (this.server !== server) {
        server.close();
        return;
      }
      try {
        if (this.platform !== 'win32') chmodSync(address, 0o600);
        const tmp = this.descriptor + '.' + suffix;
        writeFileSync(tmp, JSON.stringify({ token, address }), { flag: 'wx', mode: 0o600 });
        renameSync(tmp, this.descriptor);
      } catch (e) {
        fail(e as Error);
      }
    });
  }
  private accept(socket: Socket, token: string) {
    this.sockets.add(socket);
    const controller = new AbortController();
    // Bound total pre-auth time even if an unauthenticated peer drips bytes slowly.
    const preAuth = setTimeout(() => socket.destroy(), 5000);
    preAuth.unref();
    let linger: NodeJS.Timeout | undefined;
    socket.on('close', () => {
      clearTimeout(preAuth);
      if (linger) clearTimeout(linger);
      this.sockets.delete(socket);
      controller.abort();
    });
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    const finish = (reply: unknown) => {
      clearTimeout(preAuth);
      if (socket.destroyed) return;
      linger = setTimeout(() => socket.destroy(), 1000);
      linger.unref();
      socket.end(JSON.stringify(reply) + '\n');
    };
    const receive = async (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > 4096) {
        socket.destroy();
        return;
      }
      if (!buffer.includes('\n')) return;
      const line = buffer.slice(0, buffer.indexOf('\n'));
      socket.removeListener('data', listen);
      try {
        if (buffer !== line + '\n') throw Error('Unexpected trailing data.');
        const msg = JSON.parse(line);
        if (!validToken(msg.token, token) || !['Local MCP', 'Desktop helper'].includes(msg.source))
          throw Error('Unauthorized.');
        clearTimeout(preAuth);
        socket.setTimeout(bridgeWaitMs(msg.input?.op));
        const result = await this.service.tool(msg.source, msg.input, controller.signal, msg.connection);
        finish({ result });
      } catch (e) {
        finish({ error: e instanceof Error ? e.message : 'Invalid request' });
      }
    };
    const listen = (chunk: string) => void receive(chunk);
    socket.on('data', listen);
  }
  stop() {
    if (!this.server) return;
    rmSync(this.descriptor, { force: true });
    this.server.close();
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
  }
}

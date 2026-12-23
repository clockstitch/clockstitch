import { net, protocol } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const documentUrl = 'app://clockstitch/index.html';

export function registerAssets() {
  const files = new Map(
    [
      'index.html',
      'style.css',
      'ui.js',
      'mark.svg',
      'sora.woff2',
      'mulish.woff2',
      'jetbrains-mono.woff2',
    ].map((name) => ['app://clockstitch/' + name, pathToFileURL(join(__dirname, name)).href]),
  );
  protocol.handle('app', (request) => {
    const file = files.get(request.url.split('#')[0]);
    return file && request.method === 'GET' ? net.fetch(file) : new Response(null, { status: 404 });
  });
}

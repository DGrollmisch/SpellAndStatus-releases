/**
 * WA1: shows `dist-web` below the same subfolder as GitHub Pages, on this machine only.
 *
 *   node tools/web/serve.mjs [--port 5199] [--dir dist-web]
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BASE = '/SpellAndStatus-releases/';
/** Put before the worker's code: a stored CryptoKey comes back empty there, as Safari does it (WA2, 2026-12-29). */
export const BLIND = `
const get_ = IDBObjectStore.prototype.get;
IDBObjectStore.prototype.get = function (...args) {
  const request = get_.apply(this, args);
  const result = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'result').get;
  Object.defineProperty(request, 'result', { get() { const v = result.call(this); return v && v.key instanceof CryptoKey ? null : v; } });
  return request;
};
`;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/**
 * @param {string} folder @param {number} port 0 picks a free one
 * @param {(path: string) => boolean} passes false cuts the connection, as a lost network does
 * @param {(path: string, body: Buffer) => Buffer | string} change what a check slips into a page
 */
export function serve(folder, port, passes = () => true, change = (_path, body) => body) {
  const dir = resolve(folder);
  const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname);
    if (!passes(path.slice(BASE.length))) return request.socket.destroy();
    const file = resolve(dir, path.slice(BASE.length) || 'index.html');
    try {
      if (!path.startsWith(BASE) || !file.startsWith(dir + sep)) throw new Error('outside');
      const body = change(path.slice(BASE.length) || 'index.html', await readFile(file));
      // ten minutes, like GitHub Pages: what must be fresh has to ask for it
      response.writeHead(200, {
        'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'max-age=600',
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((done) => server.listen(port, 'localhost', () => done(server)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = (name, fallback) => {
    const at = process.argv.indexOf(name);
    return at < 0 ? fallback : process.argv[at + 1];
  };
  const port = Number(option('--port', '5199'));
  await serve(option('--dir', 'dist-web'), port);
  console.log(`http://localhost:${port}${BASE}`);
}

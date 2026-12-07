import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
  '/viewer.css': ['viewer.css', 'text/css; charset=utf-8'],
};

export function adapterFrame(readEndpoint, fetchImpl = fetch) {
  return async () => {
    const { port, token } = await readEndpoint();
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token)
      throw Error('Invalid local adapter configuration');
    const response = await fetchImpl(`http://127.0.0.1:${port}/frame`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const frame = Buffer.from(await response.arrayBuffer());
    if (frame.length < 4 || frame.length > 2 * 1024 * 1024 || frame.readUInt16BE(0) !== 0xffd8)
      throw Error('Invalid adapter frame');
    return frame;
  };
}

export function createViewer({ frame, key = randomBytes(32).toString('hex') }) {
  const expected = Buffer.from(`Bearer ${key}`);
  let pending;
  const server = createServer(async (req, res) => {
    const host = `127.0.0.1:${server.address().port}`;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; media-src blob:; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), display-capture=(self)');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        req.headers['sec-fetch-site'] === 'cross-site') {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    const asset = Object.hasOwn(assets, req.url) ? assets[req.url] : null;
    if (asset) {
      try {
        res.writeHead(200, { 'Content-Type': asset[1] });
        res.end(await readFile(new URL(asset[0], import.meta.url)));
      } catch {
        res.destroy();
      }
      return;
    }
    if (req.url !== '/frame') {
      res.writeHead(404).end();
      return;
    }
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(401).end();
      return;
    }
    try {
      pending ??= Promise.resolve().then(frame).finally(() => { pending = undefined; });
      const jpeg = await pending;
      if (!jpeg) res.writeHead(503).end();
      else res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(jpeg);
    } catch {
      res.writeHead(503).end();
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const endpoint = process.argv[2];
  if (!endpoint) {
    console.error('Usage: node viewer/server.mjs <adapter-endpoint.json>');
    process.exit(1);
  }
  const key = randomBytes(32).toString('hex');
  const server = createViewer({ key, frame: adapterFrame(async () => JSON.parse(await readFile(endpoint, 'utf8'))) });
  server.listen(0, '127.0.0.1', () => {
    console.log(`Open locally: http://127.0.0.1:${server.address().port}/#${key}`);
  });
}

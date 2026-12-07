import { createServer } from 'node:http';
import { equal, fail, record } from './guards.mjs';

export async function listen(pool, { grants, host = '127.0.0.1', port = 0 } = {}) {
  if (!Array.isArray(grants) || !grants.length || grants.some(g =>
    typeof g.token !== 'string' || g.token.length < 32 || typeof g.owner !== 'string' || !g.owner ||
    typeof g.account !== 'string' || !g.account || !Array.isArray(g.consoles))) throw fail('invalid service grants');
  // Exactly one grant per owner; credential sharing would defeat connection isolation.
  if (new Set(grants.map(g => g.owner)).size !== grants.length || new Set(grants.map(g => g.token)).size !== grants.length)
    throw fail('duplicate service grants');
  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.origin) throw fail('browser origin forbidden', 403);
      if (req.method === 'GET' && req.url === '/healthz') {
        const ok = !pool.draining && pool.cleanupFailures.size === 0;
        return reply(ok ? 200 : 503, { ok, mode: pool.provider.synthetic ? 'synthetic' : 'xbox' });
      }
      const header = req.headers.authorization;
      const grant = grants.find(g => equal(header, 'Bearer ' + g.token));
      if (!grant) throw fail('unauthorized', 401);
      if (req.method !== 'POST') throw fail('method not allowed', 405);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail('JSON required', 415);
      let size = 0; const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) throw fail('request too large', 413);
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw fail('invalid JSON'); }
      const route = /^\/v1\/(consoles|sessions)(?:\/([a-f0-9-]{36})\/(status|screenshot|hold|release|close))?$/.exec(req.url);
      if (!route) throw fail('not found', 404);
      let output;
      if (route[1] === 'consoles' && !route[2]) { record(input, []); output = await pool.consoles(grant); }
      else if (route[1] === 'sessions' && !route[2]) output = pool.create(grant, input);
      else if (route[1] === 'sessions' && route[2]) {
        const s = pool.get(grant, route[2]);
        if (route[3] !== 'hold') record(input, []);
        switch (route[3]) {
          case 'status': output = pool.status(s); break;
          case 'screenshot': output = pool.frame(s); break;
          case 'hold': output = pool.hold(s, input); break;
          case 'release': output = pool.release(s); break;
          case 'close': output = await pool.close(s); break;
        }
      } else throw fail('not found', 404);
      reply(200, output);
    } catch (error) { reply(error.status || 500, { error: error.status ? error.message : 'operation failed' }); }
  });
  server.requestTimeout = 5000; server.headersTimeout = 3000; server.maxHeadersCount = 32;
  server.timeout = 5000; server.keepAliveTimeout = 1000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { server, url: `http://${host}:${server.address().port}`, async close() {
    pool.draining = true;
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeIdleConnections(); await pool.shutdown(); await stopped;
  } };
}

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { adapterFrame, createViewer } from '../viewer/server.mjs';

test('local viewer serves only authenticated frames and has no control route', async t => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let reads = 0;
  const frame = adapterFrame(async () => ({ port: 12345, token: 'adapter-test-token' }), async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:12345/frame');
    assert.equal(options.headers.authorization, 'Bearer adapter-test-token');
    ++reads;
    return new Response(jpeg);
  });
  const server = createViewer({ key: 'viewer-test-key', frame });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer viewer-test-key' };
  assert.match(await (await fetch(base)).text(), /Watch Xbox/);
  assert.equal((await fetch(base + '/frame')).status, 401);
  assert.equal((await fetch(base + '/frame', { headers: { ...headers, origin: 'https://example.test' } })).status, 403);
  assert.equal((await fetch(base + '/connect', { method: 'POST', headers })).status, 405);
  assert.equal(reads, 0);
  const response = await fetch(base + '/frame', { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  assert.equal(reads, 1);
});

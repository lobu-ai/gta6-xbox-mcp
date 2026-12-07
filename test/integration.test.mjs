import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, rm } from 'node:fs/promises';
import { build } from 'esbuild';
import { SyntheticProvider } from '../src/synthetic.mjs';
import { XboxPool } from '../src/pool.mjs';
import { listen } from '../src/http.mjs';
import { XboxProvider } from '../src/xbox-provider.mjs';
import { RTCPeerConnection, MediaStreamTrack, H264Packetizer, useH264 } from 'werift';

let XboxConnector, provider;
before(async () => {
  await mkdir(new URL('../.build/', import.meta.url), { recursive: true });
  await build({ entryPoints: [new URL('../connector/synthetic.connector.ts', import.meta.url).pathname],
    outfile: new URL('../.build/connector.mjs', import.meta.url).pathname, bundle: true,
    packages: 'external', platform: 'neutral', format: 'esm' });
  XboxConnector = (await import('../.build/connector.mjs')).default;
  provider = await SyntheticProvider.create();
});
after(async () => { await rm(new URL('../.build/', import.meta.url), { recursive: true, force: true }); });

const grant = (owner, consoles = ['synthetic-console']) => ({ owner, account: 'synthetic-account', consoles,
  token: randomBytes(32).toString('hex') });
async function until(fn, ms = 12000) {
  const start = Date.now();
  while (!await fn()) { if (Date.now() - start > ms) throw Error('condition timed out'); await sleep(25); }
}
async function setup(t, options = {}, grants = [grant('owner-a'), grant('owner-b', ['other-console'])], source = provider) {
  const pool = new XboxPool({ provider: source, ...options });
  const api = await listen(pool, { grants });
  t.after(() => api.close());
  async function raw(path, token = grants[0].token, body = {}, status = 200, extraHeaders = {}) {
    const r = await fetch(api.url + path, { method: 'POST', headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json', ...extraHeaders }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const output = await r.json(); assert.equal(r.status, status, JSON.stringify(output)); return output;
  }
  async function action(actionKey, input = {}, owner = 0, requestId = 'synthetic-run') {
    // A new instance on EVERY call proves no connector process/session affinity.
    return new XboxConnector().execute({ actionKey, input, run: { id: requestId }, credentials: null,
      config: { service_url: api.url, XBOX_RUNTIME_TOKEN: grants[owner].token } });
  }
  async function connect(consoleId = 'synthetic-console', owner = 0, requestId = 'synthetic-run') {
    const r = await action('connect', { console_id: consoleId }, owner, requestId);
    assert.equal(r.success, true, r.error); const id = r.output.session_id;
    await until(() => pool.sessions.get(id)?.ready); return id;
  }
  return { pool, api, raw, action, connect, grants };
}

test('stateless Lobu connector → HTTP → persistent Werift/H264/FFmpeg → JPEG + controller', async t => {
  const { pool, action, connect } = await setup(t);
  assert.deepEqual(await action('health'), { success: true, output: { ok: true, mode: 'synthetic' } });
  const listed = await action('consoles'); assert.equal(listed.success, true);
  assert.equal(listed.output.consoles[0].id, 'synthetic-console');
  const id = await connect(); const s = pool.sessions.get(id), decoder = s.video;
  const remote = provider.remotes.get(id);
  await until(() => decoder.frames > 0);
  const image = await action('screenshot', { session_id: id });
  assert.equal(image.success, true); assert.equal(image.output.mime, 'image/jpeg');
  assert.equal(Buffer.from(image.output.base64, 'base64').readUInt16BE(0), 0xffd8);
  assert.equal((await action('status', { session_id: id })).output.ready, true);
  assert.equal((await action('hold', { session_id: id, controls: { A: 1, LeftThumbXAxis: 0.5 }, duration_ms: 150 })).success, true);
  const packets = () => remote.messages.filter(m => m.label === 'input' && m.raw.length === 38);
  await until(() => packets().some(m => m.raw.readUInt16LE(16) === 16));
  await sleep(240); assert.equal(packets().at(-1).raw.readUInt16LE(16), 0);
  assert.equal(packets().at(-1).raw.readInt16LE(18), 0);
  assert.equal((await action('release', { session_id: id })).output.released, true);
  const closed = await action('disconnect', { session_id: id });
  assert.deepEqual(closed.output, { closed: true, cleanup_ok: true });
  assert.equal(pool.sessions.size, 0); assert.equal(pool.locks.size, 0);
  assert.equal(provider.remotes.has(id), false); assert.equal(decoder.latest, null);
  assert.ok(decoder.proc.exitCode !== null || decoder.proc.signalCode !== null);
  assert.equal(packets().at(-1).raw.readUInt16LE(16), 0);
});

test('correlated holds reject stale, reused and changed requests and never extend a retry', async t => {
  const { pool, action, raw, connect } = await setup(t);
  const id = await connect();
  const session = pool.sessions.get(id);
  await until(() => session.video.frames > 0);
  const first = (await action('screenshot', { session_id: id })).output;
  const second = (await action('screenshot', { session_id: id })).output;
  const hold = { controls: { A: 1 }, duration_ms: 200, observation_id: first.observation_id, action_id: 'first' };
  const path = '/v1/sessions/' + id + '/hold';
  const status = (input, code) => raw(path, undefined, input, code);
  await status(hold, 409);
  hold.observation_id = second.observation_id;
  const sent = await action('hold', { session_id: id, ...hold });
  assert.equal(sent.success, true);
  assert.equal(sent.output.dispatch, 'queued_to_peer');
  const expiry = session.holdUntil;
  const replay = await action('hold', { session_id: id, ...hold });
  assert.deepEqual(replay.output, { ...sent.output, replayed: true });
  assert.equal(session.holdUntil, expiry);
  await status({ ...hold, duration_ms: 201 }, 409);
  await status({ ...hold, action_id: 'second' }, 409);
  const third = (await action('screenshot', { session_id: id })).output;
  session.observation.issuedAt = performance.now() - 3001;
  await status({ ...hold, observation_id: third.observation_id, action_id: 'third' }, 409);
  const released = await action('release', { session_id: id });
  assert.equal(released.output.released, true);
});

test('observation-only sessions decode video and never announce or send a controller', async t => {
  const { pool, raw, connect } = await setup(t, { observeOnly: true });
  const id = await connect();
  const remote = provider.remotes.get(id);
  await until(() => pool.sessions.get(id)?.video.frames > 0);
  await raw(`/v1/sessions/${id}/hold`, undefined, { controls: { A: 1 }, duration_ms: 100 }, 403);
  await raw(`/v1/sessions/${id}/release`, undefined, {}, 403);
  assert.deepEqual(await raw(`/v1/sessions/${id}/close`), { closed: true, cleanup_ok: true });
  assert.ok(remote.messages.every(message => message.label !== 'input' && !message.raw.includes('gamepadChanged')));
});

test('ownership, input validation, no raw signaling/audio/streaming and safe error boundaries', async t => {
  const { raw, action, connect, grants } = await setup(t);
  const id = await connect();
  for (const op of ['status', 'screenshot', 'hold', 'release', 'close'])
    await raw(`/v1/sessions/${id}/${op}`, grants[1].token, {}, 404);
  await raw(`/v1/sessions/${id}/status`, 'invalid-token', {}, 401);
  await raw('/v1/sessions', grants[0].token, { console_id: 'other-console', request_id: 'denied' }, 403);
  for (const key of ['owner', 'iceServers', 'service_url', 'audio', 'sdp'])
    await raw('/v1/sessions', grants[0].token, { console_id: 'synthetic-console', request_id: 'bad', [key]: 'injected' }, 400);
  for (const op of ['answer', 'candidate', 'channel', 'send', 'audio', 'sendAudio', 'stream'])
    await raw(`/v1/sessions/${id}/${op}`, grants[0].token, {}, 404);
  for (const controls of [{ A: 0.5 }, { Evil: 1 }, { LeftThumbXAxis: 2 }, { LeftTrigger: -1 }, []])
    await raw(`/v1/sessions/${id}/hold`, grants[0].token, { controls, duration_ms: 100 }, 400);
  await raw(`/v1/sessions/${id}/hold`, grants[0].token, { controls: { A: 1 }, duration_ms: 2501 }, 400);
  await raw('/v1/consoles', grants[0].token, '{', 400);
  await raw('/v1/consoles', grants[0].token, { padding: 'x'.repeat(9000) }, 413);
  await raw('/v1/consoles', grants[0].token, {}, 403, { origin: 'https://evil.invalid' });
  const forged = await action('connect', { console_id: 'synthetic-console', owner: 'owner-b' }); assert.equal(forged.success, false);
  const unsafe = await new XboxConnector().execute({ actionKey: 'consoles', input: {}, run: { id: 'x' },
    config: { service_url: 'http://169.254.169.254', XBOX_RUNTIME_TOKEN: grants[0].token } });
  assert.equal(unsafe.success, false); assert.equal(JSON.stringify(unsafe).includes(grants[0].token), false);
});

test('concurrent sessions, capacity, console exclusivity, and retry-safe session creation', async t => {
  const grants = [grant('owner-a'), grant('owner-b', ['other-console']), grant('owner-c')];
  const { raw, action, connect, pool } = await setup(t, { maxSessions: 2 }, grants);
  const [a, duplicate] = await Promise.all([
    raw('/v1/sessions', grants[0].token, { console_id: 'synthetic-console', request_id: 'retry' }),
    raw('/v1/sessions', grants[0].token, { console_id: 'synthetic-console', request_id: 'retry' }),
  ]);
  assert.equal(a.session_id, duplicate.session_id); assert.equal(pool.sessions.size, 1);
  await raw('/v1/sessions', grants[2].token, { console_id: 'synthetic-console', request_id: 'busy' }, 409);
  const b = await connect('other-console', 1, 'parallel');
  await raw('/v1/sessions', grants[2].token, { console_id: 'synthetic-console', request_id: 'full' }, 429);
  await until(() => pool.sessions.get(a.session_id)?.ready);
  await action('hold', { session_id: a.session_id, controls: { B: 1 }, duration_ms: 100 });
  await sleep(80);
  const input = provider.remotes.get(b).messages.filter(m => m.label === 'input' && m.raw.length === 38);
  assert.ok(input.length); assert.ok(input.every(m => m.raw.readUInt16LE(16) === 0));
  await raw(`/v1/sessions/${a.session_id}/close`);
  await raw('/v1/sessions', grants[0].token, { console_id: 'synthetic-console', request_id: 'retry' }, 410);
});

test('idle/absolute/connect watchdogs, stale screenshots, and missing decoder cleanup', async t => {
  await t.test('idle expiry removes peer, child, and console lock', async t => {
    const { pool, connect } = await setup(t, { idleMs: 900 }); const id = await connect();
    const s = pool.sessions.get(id); await until(() => !pool.sessions.has(id), 5000);
    assert.equal(s.reason, 'watchdog'); assert.equal(provider.remotes.has(id), false); assert.equal(pool.locks.size, 0);
  });
  await t.test('absolute lifetime applies even with status polling', async t => {
    const { pool, raw, grants } = await setup(t, { maxAgeMs: 400, connectMs: 5000 });
    const s = await raw('/v1/sessions', grants[0].token, { console_id: 'synthetic-console', request_id: 'absolute' });
    await until(() => { const current = pool.sessions.get(s.session_id); if (current) current.touched = Date.now(); return !current; }, 5000);
  });
  await t.test('stalled connection is cancelled and closed', async t => {
    const source = { synthetic: true, policy: () => provider.policy(), consoles: g => provider.consoles(g),
      connect: async (_s, signal) => { await sleep(60000, undefined, { signal }); }, close: async () => {} };
    const { raw, pool } = await setup(t, { connectMs: 100 }, undefined, source);
    const created = await raw('/v1/sessions', undefined, { console_id: 'synthetic-console', request_id: 'stalled' });
    await until(() => !pool.sessions.has(created.session_id));
  });
  await t.test('stale screenshots fail closed', async t => {
    const { connect, pool, raw } = await setup(t, { frameStaleMs: 100 }); const id = await connect();
    const s = pool.sessions.get(id); await until(() => s.video.latest);
    clearInterval(provider.remotes.get(id).video); await sleep(300);
    await raw(`/v1/sessions/${id}/screenshot`, undefined, {}, 409);
  });
  await t.test('FFmpeg startup failure cannot leave a reserved session', async t => {
    const { raw, pool } = await setup(t, { ffmpeg: '/nonexistent/synthetic-ffmpeg' });
    const created = await raw('/v1/sessions', undefined, { console_id: 'synthetic-console', request_id: 'decoder-fail' });
    await until(() => !pool.sessions.has(created.session_id)); assert.equal(pool.locks.size, 0);
  });
});

test('shutdown drains all sessions and rejects admission', async t => {
  const { connect, pool, action } = await setup(t); const id = await connect(); const s = pool.sessions.get(id);
  await action('hold', { session_id: id, controls: { A: 1 }, duration_ms: 2500 });
  await pool.shutdown(); assert.equal(pool.sessions.size, 0); assert.equal(provider.remotes.size, 0);
  assert.equal(s.closed, true); assert.equal(s.video.latest, null);
  const attempt = await action('connect', { console_id: 'synthetic-console' }, 0, 'after-drain');
  assert.equal(attempt.success, false);
});

test('video stall, decoder death, transport backpressure and failed cleanup are contained', async t => {
  await t.test('media starvation closes a connected peer', async t => {
    const { connect, pool } = await setup(t, { videoIdleMs: 1200 }); const id = await connect();
    const s = pool.sessions.get(id); await until(() => s.video.latest);
    clearInterval(provider.remotes.get(id).video);
    await until(() => !pool.sessions.has(id), 4000); assert.equal(s.reason, 'watchdog');
  });
  await t.test('decoder crash releases a held controller and reaps the peer', async t => {
    const { connect, pool, action } = await setup(t); const id = await connect(); const s = pool.sessions.get(id);
    await action('hold', { session_id: id, controls: { A: 1 }, duration_ms: 2500 });
    s.video.proc.kill('SIGKILL'); await until(() => !pool.sessions.has(id));
    assert.equal(s.reason, 'decoder_failure'); assert.equal(provider.remotes.has(id), false);
  });
  await t.test('backpressure cannot queue held input beyond its lease', async t => {
    const { connect, pool } = await setup(t); const id = await connect(); const s = pool.sessions.get(id);
    Object.defineProperty(s.channels.get('input'), 'bufferedAmount', { value: 70000 });
    await until(() => !pool.sessions.has(id)); assert.equal(s.reason, 'channel_backpressure');
  });
  await t.test('failed remote deletion quarantines console and reports degraded health', async t => {
    const source = Object.create(provider);
    source.close = async s => { await provider.close(s); throw Error('synthetic cleanup failure'); };
    const grants = [grant('owner-a'), grant('owner-b')];
    const { connect, action, raw, pool, api } = await setup(t, {}, grants, source); const id = await connect();
    const result = await action('disconnect', { session_id: id });
    assert.equal(result.output.cleanup_ok, false); assert.ok(pool.cleanupFailures.has(id));
    await raw('/v1/sessions', grants[1].token, { console_id: 'synthetic-console', request_id: 'quarantine' }, 409);
    assert.equal((await fetch(api.url + '/healthz')).status, 503);
  });
  await t.test('hung cleanup is bounded and quarantined while local media is reaped', async t => {
    const source = Object.create(provider);
    source.close = async s => { await provider.close(s); await new Promise(() => {}); };
    const { connect, pool, action } = await setup(t, { closeMs: 100 }, undefined, source);
    const id = await connect(); const s = pool.sessions.get(id);
    assert.equal((await action('disconnect', { session_id: id })).output.cleanup_ok, false);
    assert.ok(pool.cleanupFailures.has(id)); assert.equal(provider.remotes.has(id), false);
    assert.equal(s.video.latest, null);
  });
});

test('Xbox signaling provider uses a synthetic API/peer: provisioning, SDP/ICE, screenshots, remote deletion', async t => {
  let released = 0, authorized = false, deleted = false, p, answer, video;
  const broker = { acquire: async () => ({ streamToken: 'synthetic-stream-token', userToken: 'synthetic-user-token',
    expiresAt: Date.now() + 60000 }), release: async () => { released++; } };
  const source = new XboxProvider({ broker, apiHost: 'unused.xboxlive.com', apiAddress: '8.8.8.8', peerAddresses: ['8.8.8.8'],
    apiFactory: () => ({ clear() {}, async request(method, path, body) {
      if (path === '/v6/servers/home') return { results: [{ serverId: 'synthetic-console', deviceName: 'Fake API', powerState: 'On' }] };
      if (path.endsWith('/play')) return { sessionId: 'synthetic-session', sessionPath: 'v5/sessions/home/synthetic-session' };
      if (path.endsWith('/state')) return { state: authorized ? 'Provisioned' : 'ReadyToConnect' };
      if (path.endsWith('/connect')) { assert.equal(body.userToken, 'synthetic-user-token'); authorized = true; return {}; }
      if (path.endsWith('/sdp') && method === 'POST') {
        p = new RTCPeerConnection({ ...provider.policy().peerConfig(), iceInterfaceAddresses: { udp4: '127.0.0.1' },
          codecs: { video: [useH264()], audio: [] } });
        const track = new MediaStreamTrack({ kind: 'video' }); p.addTrack(track);
        p.onDataChannel.subscribe(c => c.onMessage.subscribe(raw => {
          if (c.label === 'message' && JSON.parse(raw.toString()).type === 'Handshake') c.send(JSON.stringify({ type: 'HandshakeAck' }));
        }));
        await p.setRemoteDescription({ type: 'offer', sdp: body.sdp });
        await p.setLocalDescription(await p.createAnswer()); answer = p.localDescription;
        const packetizer = new H264Packetizer({ inputFormat: 'annexb' }); let sequence = 0;
        video = setInterval(() => {
          if (p.connectionState === 'connected') for (const packet of packetizer.packetize(provider.h264, 9000 * ++sequence)) track.writeRtp(packet);
        }, 100);
        return {};
      }
      if (path.endsWith('/sdp')) return { exchangeResponse: JSON.stringify(answer) };
      if (path.endsWith('/ice')) return method === 'POST' ? {} : { exchangeResponse: '[]' };
      if (method === 'DELETE') { deleted = true; clearInterval(video); await p.close(); return {}; }
      throw Error('Unexpected synthetic API request');
    } }) });
  // Only this in-process fixture uses loopback; the live provider constructor rejects it.
  source.ice = provider.policy();
  source.synthetic = true;
  t.after(async () => { clearInterval(video); await p?.close(); });
  const { connect, action, pool } = await setup(t, {}, undefined, source);
  const id = await connect(); await until(() => pool.sessions.get(id).video.latest);
  assert.equal((await action('screenshot', { session_id: id })).success, true);
  assert.equal((await action('disconnect', { session_id: id })).output.cleanup_ok, true);
  assert.equal(deleted, true); assert.equal(released, 1);
});

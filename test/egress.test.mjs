import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IcePolicy } from '../src/guards.mjs';
import { PinnedXboxApi, XboxProvider } from '../src/xbox-provider.mjs';

test('ICE rejects private, metadata, mDNS, IPv6, TCP, unpinned peers and unsafe SDP before transport', () => {
  const policy = new IcePolicy(['8.8.8.8']);
  const line = (ip, proto = 'UDP', port = 9002) => `candidate:1 1 ${proto} 100 ${ip} ${port} typ host`;
  assert.equal(policy.candidate(line('8.8.8.8')), line('8.8.8.8'));
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '240.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '198.18.0.1', '192.88.99.1', '8.8.4.4', 'peer.local', '::1', '::ffff:8.8.8.8']) {
    assert.throws(() => policy.candidate(line(ip)));
    if (ip !== '8.8.4.4') assert.throws(() => new IcePolicy([ip]));
  }
  assert.throws(() => policy.candidate(line('8.8.8.8', 'TCP')));
  assert.throws(() => policy.candidate(line('8.8.8.8', 'UDP', 53)));
  for (const port of ['9e3', '0x232a', '+9002', '9002junk'])
    assert.throws(() => policy.candidate(line('8.8.8.8', 'UDP', port)));
  assert.throws(() => policy.description({ type: 'answer', sdp: 'v=0\r\na=' + line('169.254.169.254') }));
  assert.throws(() => policy.description({ type: 'answer', sdp: 'v=0\r\na=remote-candidates:1 169.254.169.254 80' }));
  const config = policy.peerConfig();
  assert.deepEqual(config.iceServers, []); assert.equal(config.iceUseDefaultStunServer, false);
  assert.equal(config.iceFilterCandidatePair({ remoteCandidate: { host: '169.254.169.254', port: 9002 } }), false);
  assert.equal(config.iceFilterStunResponse({}, ['8.8.4.4', 9002]), false);
  assert.equal(config.iceFilterStunResponse({}, ['8.8.8.8', 9002]), true);
});

test('Xbox API has a fixed TLS host/IP, no redirects or arbitrary paths and bounded provider leases', () => {
  for (const hostname of ['evil.invalid', 'xboxlive.com.evil.invalid', 'a.xboxlive.com/evil', 'a@b.xboxlive.com'])
    assert.throws(() => new PinnedXboxApi({ hostname, address: '8.8.8.8', token: 'synthetic-token', expiresAt: Date.now() + 1000 }));
  assert.throws(() => new PinnedXboxApi({ hostname: 'test.xboxlive.com', address: '169.254.169.254', token: 'test', expiresAt: 0 }));
  const api = new PinnedXboxApi({ hostname: 'test.xboxlive.com', address: '8.8.8.8', token: 'synthetic-token', expiresAt: Date.now() - 1 });
  for (const path of ['//evil.invalid', '/v5/sessions/home/a/../play', '/commands', '/v5/sessions/home/a?next=evil'])
    assert.throws(() => api.request('GET', path));
  assert.throws(() => api.request('GET', '/v6/servers/home'), /expired/);
  api.clear(); assert.equal(api.token, null);
  assert.throws(() => new XboxProvider({ peerAddresses: ['8.8.8.8'] }), /broker required/);
});

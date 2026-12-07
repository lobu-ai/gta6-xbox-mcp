import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { iceRequest, iceServersFrom, internetPeers, publicAddress, relayMissing, signalingPayload, teredoMapping, videoOfferSdp }
  from '../src/native-xbox-stream.mjs';

test('Xbox signaling unwraps nested JSON and recognizes an empty exchange', () => {
  const wrap = exchangeResponse => JSON.stringify({ exchangeResponse });
  assert.equal(signalingPayload(wrap(null)), null);
  assert.equal(signalingPayload(wrap('')), null);
  assert.deepEqual(signalingPayload(wrap(JSON.stringify({ candidates: [] }))), { candidates: [] });
  assert.deepEqual(signalingPayload('["candidate"]'), ['candidate']);
  assert.deepEqual(signalingPayload(wrap(JSON.stringify(JSON.stringify(['candidate'])))), ['candidate']);
});

test('only public IPv4 addresses count as reachable from the internet', () => {
  for (const address of ['81.2.69.160', '8.8.4.4', '100.63.255.255', '172.32.0.1', '198.20.0.1'])
    assert.equal(publicAddress(address), true, address);
  for (const address of ['10.1.2.3', '192.168.1.8', '100.64.0.1', '172.16.5.4', '127.0.0.1', '169.254.1.1', '0.1.2.3',
    '224.0.0.1', '255.255.255.255', '198.18.0.1', '203.0.113.9', '192.0.2.10', '::1', '2001:db8::1', 'example.com'])
    assert.equal(publicAddress(address), false, address);
});

test('a Teredo address yields the public IPv4 mapping it carries', () => {
  assert.deepEqual(teredoMapping('2001:0:4136:e378:8000:f3fd:aefd:ba5f'), { address: '81.2.69.160', port: 3074 });
  assert.deepEqual(teredoMapping('2001::4136:e378:8000:3caf:aefd:ba5f'), { address: '81.2.69.160', port: 50000 });
  assert.equal(teredoMapping('2002:0:4136:e378:8000:f3fd:aefd:ba5f'), null);
  assert.equal(teredoMapping('81.2.69.160'), null);
});

test('the console candidates checked over the internet are its public UDP ones, Teredo mappings included', () => {
  const candidate = (text, sdpMid = '0') => ({ candidate: 'a=candidate:' + text, sdpMid, sdpMLineIndex: 0 });
  const peers = internetPeers([
    candidate('1 1 UDP 2130706431 192.168.1.8 9002 typ host'),
    candidate('2 1 UDP 1694498815 81.2.69.160 3074 typ srflx raddr 192.168.1.8 rport 9002'),
    candidate('3 1 UDP 1694498815 81.2.69.160 3074 typ srflx raddr 192.168.1.8 rport 9002'),
    candidate('4 1 UDP 1 2001:0:4136:e378:8000:3caf:aefd:ba5f 9002 typ host'),
    candidate('5 1 UDP 1 fe80::1 9002 typ host'),
    candidate('6 1 TCP 1 81.2.69.161 3074 typ host'),
    candidate('7 1 UDP 1 81.2.69.162 443 typ host'),
    candidate('8 1 UDP 1 81.2.69.163 3074 typ relay'),
    candidate('9 2 UDP 1 81.2.69.164 3074 typ host'),
    { candidate: 'nonsense' }, null, 'candidate:1 1 UDP 1 81.2.69.165 3074 typ host',
  ]);
  assert.deepEqual(peers, [
    { address: '81.2.69.160', port: 3074, foundation: 'candidate:2', priority: '1694498815', teredo: false, sdpMid: '0', sdpMLineIndex: 0 },
    { address: '81.2.69.160', port: 50000, foundation: 'candidate:4', priority: '1', teredo: true, sdpMid: '0', sdpMLineIndex: 0 },
  ]);
  assert.deepEqual(internetPeers([candidate('1 1 UDP 1 192.168.1.8 9002 typ host')]), []);
});

test('ICE servers come from the deployment, and a shared TURN secret mints a time-limited credential', () => {
  assert.deepEqual(iceServersFrom(undefined), []);
  assert.deepEqual(iceServersFrom({ urls: 'stun:stun.example.com:3478' }), [{ urls: ['stun:stun.example.com:3478'] }]);
  assert.deepEqual(iceServersFrom([{ urls: ['turn:turn.example.com:3478?transport=udp'], username: 'u', credential: 'p' }]),
    [{ urls: ['turn:turn.example.com:3478?transport=udp'], username: 'u', credential: 'p' }]);
  const [minted] = iceServersFrom({ urls: 'turn:turn.example.com:3478', secret: 's3cret' }, { now: 1_000_000, ttlS: 60 });
  assert.equal(minted.username, '1060:xbox');
  assert.equal(minted.credential, createHmac('sha1', 's3cret').update('1060:xbox').digest('base64'));
  assert.throws(() => iceServersFrom({ urls: 'http://turn.example.com' }), /invalid ICE server URL/);
  assert.throws(() => iceServersFrom({ urls: 'turn:turn.example.com', username: 'u' }), /invalid ICE server credential/);
  assert.throws(() => iceServersFrom(Array(5).fill({ urls: 'stun:a.example' })), /too many ICE servers/);
});

test('Xbox Web ICE POST encodes each candidate as a JSON string', () => {
  const candidate = { candidate: 'candidate:1 1 UDP 1 10.0.0.1 6000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
  assert.deepEqual(iceRequest([candidate]), { candidates: [JSON.stringify(candidate)] });
});

test('video bitrate offer changes only the video media bandwidth', () => {
  const offer = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'b=AS:80',
    'm=video 9 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 0.0.0.0', 'b=AS:8000', 'a=recvonly', ''].join('\r\n');
  assert.equal(videoOfferSdp(offer, 0), offer);
  assert.equal(videoOfferSdp(offer, 4500), offer.replace('b=AS:8000', 'b=AS:4500'));
  assert.throws(() => videoOfferSdp(offer, 0.1), /invalid video bitrate/);
});

test('a connect that asked for a relay and got none fails at once instead of timing out', () => {
  const host = { candidate: 'candidate:1 1 udp 2122260223 10.42.0.180 50000 typ host' };
  const relay = { candidate: 'candidate:2 1 udp 41885439 203.0.113.9 49170 typ relay raddr 10.42.0.180 rport 50000' };
  const turn = [{ urls: 'turn:relay.example:3478?transport=udp', username: 'u', credential: 'c' }];
  assert.equal(relayMissing(turn, [host]), true);
  assert.equal(relayMissing(turn, [host, relay]), false);
  // Without a relay server the receiver's own candidates are all there is.
  assert.equal(relayMissing([], [host]), false);
  assert.equal(relayMissing([{ urls: ['stun:stun.example:3478'] }], [host]), false);
});

import { createHmac, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { RTCPeerConnection, useH264, useOPUS } from 'werift';
import { VideoDecoder } from './video.mjs';

const version = (maxVersion = 1, minVersion = 1) => ({ minVersion, maxVersion });
const configuration = {
  chatConfiguration: { bytesPerSample: 2, expectedClipDurationMs: 20,
    format: { codec: 'opus', container: 'webm' }, numChannels: 1, sampleFrequencyHz: 24000 },
  chat: version(), control: version(3), input: version(9), message: version(),
  reliableinput: version(9, 9), unreliableinput: version(9, 9),
};

export function signalingPayload(body) {
  for (let layer = 0; layer < 4; layer++) {
    if (typeof body === 'string') {
      if (!body.trim()) return null;
      body = JSON.parse(body);
    } else if (body && Object.hasOwn(body, 'exchangeResponse')) {
      body = body.exchangeResponse;
    } else return body;
  }
  return body;
}

export function iceRequest(candidates) {
  return { candidates: candidates.map(candidate => JSON.stringify(candidate)) };
}

// IPv4 ranges a console's internet candidate can never be in. The receiver sends no connectivity check into private,
// shared, loopback, link-local, documentation, benchmark, multicast or reserved space, whatever the signaling says.
const unroutable = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]];
const ipv4Number = address => address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
const blocks = unroutable.map(([base, bits]) => [ipv4Number(base), 2 ** (32 - bits)]);

export function publicAddress(address) {
  if (isIP(address) !== 4) return false;
  const value = ipv4Number(address);
  return !blocks.some(([base, size]) => value >= base && value < base + size);
}

function ipv6Groups(address) {
  if (isIP(address) !== 6 || address.includes('.')) return null;
  const [head, tail] = address.split('::');
  const groups = text => text ? text.split(':').map(group => parseInt(group, 16)) : [];
  if (tail === undefined) return groups(head);
  const start = groups(head), end = groups(tail);
  return [...start, ...Array(8 - start.length - end.length).fill(0), ...end];
}

// A Teredo address (2001:0::/32) carries the console's public IPv4 mapping, each bit inverted (RFC 4380, section 4).
export function teredoMapping(address) {
  const groups = ipv6Groups(address);
  if (!groups || groups[0] !== 0x2001 || groups[1] !== 0) return null;
  const octets = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].map(octet => octet ^ 0xff);
  return { address: octets.join('.'), port: groups[5] ^ 0xffff };
}

// The console's candidates worth checking from the internet: UDP on a public IPv4 address, and the public mapping a
// Teredo candidate carries. Its LAN addresses are useless from here and are dropped with everything unroutable.
export function internetPeers(candidates) {
  const peers = new Map();
  for (const item of candidates) {
    if (typeof item?.candidate !== 'string') continue;
    const [foundation, component, protocol, priority, address, port, marker, kind] = item.candidate.trim().replace(/^a=/, '').split(/\s+/);
    if (!/^candidate:[a-zA-Z0-9+/]{1,32}$/.test(foundation) || component !== '1' || !/^udp$/i.test(protocol) ||
        !/^\d{1,10}$/.test(priority) || !/^\d{1,5}$/.test(port) || marker !== 'typ' || !['host', 'srflx', 'prflx'].includes(kind)) continue;
    const teredo = isIP(address) === 6;
    const endpoint = teredo ? teredoMapping(address) : { address, port: Number(port) };
    if (!endpoint || !publicAddress(endpoint.address) || endpoint.port < 1024 || endpoint.port > 65535) continue;
    const key = endpoint.address + ':' + endpoint.port;
    if (!peers.has(key)) peers.set(key, { ...endpoint, foundation, priority, teredo,
      sdpMid: String(item.sdpMid ?? '0'), sdpMLineIndex: Number(item.sdpMLineIndex ?? 0) });
  }
  return [...peers.values()].slice(0, 16);
}

// STUN and TURN servers for the receiver's side. A coturn-style shared secret ({urls, secret}) mints a credential
// valid for ttlS (the TURN REST convention: username "<expiry>:xbox", password HMAC-SHA1 of it, base64).
export function iceServersFrom(config, { now = Date.now(), ttlS = 6 * 3600 } = {}) {
  if (config === undefined || config === null) return [];
  const entries = Array.isArray(config) ? config : [config];
  if (entries.length > 4) throw Error('too many ICE servers');
  return entries.map(entry => {
    const urls = [entry?.urls].flat();
    if (!urls.length || urls.some(url => typeof url !== 'string' || !/^(stun|turns?):[A-Za-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/.test(url)))
      throw Error('invalid ICE server URL');
    if (typeof entry.secret === 'string') {
      const username = Math.floor(now / 1000 + ttlS) + ':xbox';
      return { urls, username, credential: createHmac('sha1', entry.secret).update(username).digest('base64') };
    }
    if (entry.username === undefined) return { urls };
    if (typeof entry.username !== 'string' || typeof entry.credential !== 'string') throw Error('invalid ICE server credential');
    return { urls, username: entry.username, credential: entry.credential };
  });
}

// True when a relay was asked for and none answered. Every stream that worked ran through the relay, and every
// connect without a relay candidate timed out 30 s later (live 2026-11-30 and 2026-12-05: the relay's allocation
// quota was full of streams that had just died).
export const relayMissing = (iceServers, locals) =>
  iceServers.some(server => [server.urls].flat().some(url => /^turns?:/.test(url))) && !kindCounts(locals).relay;

const candidateKind = candidate => /\btyp (host|srflx|prflx|relay)\b/.exec(candidate ?? '')?.[1] ?? 'unknown';
const kindCounts = candidates => candidates.reduce((counts, item) => {
  const kind = candidateKind(item?.candidate);
  return { ...counts, [kind]: (counts[kind] ?? 0) + 1 };
}, {});

export function videoOfferSdp(sdp, maxKbps) {
  if (!maxKbps) return sdp;
  if (!Number.isInteger(maxKbps) || maxKbps < 1000 || maxKbps > 10000) throw new Error('invalid video bitrate');
  const lines = sdp.split(/\r?\n/);
  const video = lines.findIndex(line => line.startsWith('m=video '));
  if (video < 0) throw new Error('video media missing');
  let insertion = video + 1;
  while (/^(i|c)=/.test(lines[insertion] ?? '')) insertion++;
  while (lines[insertion]?.startsWith('b=')) lines.splice(insertion, 1);
  lines.splice(insertion, 0, 'b=AS:' + maxKbps);
  return lines.join('\r\n');
}


const reasons = new Set(['signaling_rejected', 'invalid_answer', 'too_many_candidates', 'invalid_candidates',
  'peer_failed', 'decoder_failed', 'bad_video_rtp', 'server_disconnect', 'no_public_candidate']);

// Opens the WebRTC stream of a provisioned xHome session over the internet and resolves once the first video frame
// decodes. Connectivity checks go only to public addresses the console itself signaled through Xbox Home; iceServers
// (STUN, TURN) serve the receiver's side, whose own NAT may not let the console in. The handle keeps the session
// alive with keepalives until close(); onFailure reports a stream that dies after that.
// onIdleWarning answers the console's warning that the stream carried no input for too long (true: answered).
export async function openStream({ sessionUrl, headers, iceServers = [], report = () => {}, onFailure = () => {}, onIdleWarning = () => false,
  videoMaxKbps = 4500, snapshotFps = 8, connectMs = 30_000, gatherMs = 8000, tap = null }) {
  const signal = AbortSignal.timeout(connectMs);
  const peers = new Set();
  const allowed = host => peers.has(host);
  const pc = new RTCPeerConnection({
    iceServers, iceUseDefaultStunServer: false, iceUseIpv6: false, iceUseTcp: false,
    filterProbePaddingOnReceiveRtp: true,
    iceFilterCandidatePair: pair => allowed(pair.remoteCandidate.host),
    iceFilterStunResponse: (_message, address) => allowed(address[0]),
    codecs: { video: [useH264({ parameters: 'profile-level-id=4d001f;packetization-mode=1;level-asymmetry-allowed=1' }), useH264()],
      audio: [useOPUS()] },
  });
  const startedAt = performance.now();
  const mark = (stage, values = {}) => report({ stage, stream_ms: Math.round(performance.now() - startedAt), ...values });
  let phase = 'local_offer';
  let decoder, failure, keyframeTimer, keepalive, videoSsrc, firstPacketAt, firstVideoTrack;
  let packets = 0, handshaken = false, mediaConfigured = false, opened = false, closed = false;
  let lastKeyframeRequest = -Infinity, idleWarnings = 0, lastWarningId;
  const seenTargets = new Set();
  const fail = (reason, detail) => {
    if (failure || closed) return;
    failure = reason;
    mark('stream_failed', { reason, detail });
    if (opened) onFailure(reason);
  };
  const metrics = () => ({ ...decoder?.metrics, frames: decoder?.frames ?? 0, packets,
    lastFrameAgeMs: decoder?.latest ? Math.round(performance.now() - decoder.latest.readyMs) : null });
  const locals = [];
  const exchange = async (suffix, data) => {
    const method = data ? 'POST' : 'GET';
    for (;;) {
      const res = await fetch(new URL(sessionUrl.pathname + suffix, sessionUrl), {
        method, headers, redirect: 'error', signal, ...(data ? { body: JSON.stringify(data) } : {}),
      });
      if (!res.ok || data) {
        await res.body?.cancel();
        if (!res.ok) throw new Error('signaling_rejected');
        return;
      }
      if (res.status !== 204) {
        const payload = signalingPayload((await res.text()).trim());
        const value = suffix === '/ice' ? (payload?.candidates ?? payload?.iceCandidates ?? payload) : payload;
        if (suffix === '/ice' ? Array.isArray(value) && value.length > 0 : typeof value?.sdp === 'string') return value;
      }
      await sleep(250, undefined, { signal });
    }
  };
  const send = (channel, value) => {
    if (channel.readyState === 'open') channel.send(JSON.stringify(value));
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(keyframeTimer);
    clearInterval(keepalive);
    if (decoder) await decoder.close();
    await pc.close();
  };
  try {
    decoder = new VideoDecoder(() => fail('decoder_failed'), {
      reorderRtp: true, snapshotFps, rawSnapshots: true, onPacketLoss: () => requestKeyframe(), tap,
    });
    // There is no audio sender or capture. Incoming Xbox audio is never decoded or exported.
    pc.addTransceiver('audio', { direction: 'recvonly' });
    const video = pc.addTransceiver('video', { direction: 'recvonly' });
    pc.onIceCandidate.subscribe(candidate => { if (candidate && locals.length < 32) locals.push(candidate.toJSON()); });
    pc.connectionStateChange.subscribe(state => {
      mark('peer_state', { state });
      if (opened && (state === 'failed' || state === 'closed')) fail('peer_failed', state);
    });
    pc.onTrack.subscribe(track => {
      if (track.kind !== 'video' || firstVideoTrack) return;
      firstVideoTrack = track;
      track.onReceiveRtp.subscribe(packet => {
        videoSsrc = packet.header.ssrc;
        if (!packets++) firstPacketAt = performance.now();
        if (!failure) {
          try { decoder.push(packet); } catch { fail('bad_video_rtp'); }
        }
      });
    });

    pc.createDataChannel('chat', { ordered: true, protocol: 'chatV1' });
    const control = pc.createDataChannel('control', { ordered: true, protocol: 'controlV1' });
    const input = pc.createDataChannel('input', { ordered: true, protocol: '1.0' });
    const message = pc.createDataChannel('message', { ordered: true, protocol: 'messageV1' });
    const requestKeyframe = () => {
      const now = performance.now();
      if (now - lastKeyframeRequest < 500 || control.readyState !== 'open') return;
      lastKeyframeRequest = now;
      send(control, { message: 'videoKeyframeRequested', ifrRequested: true });
      if (videoSsrc !== undefined) void video.receiver.sendRtcpPLI(videoSsrc).catch(() => {});
    };
    const configureMedia = () => {
      if (!handshaken || mediaConfigured || control.readyState !== 'open') return;
      mediaConfigured = true;
      send(control, { message: 'authorizationRequest', accessKey: '4BDB3609-C1F1-4195-9B37-FEFF45DA8B8E' });
      for (const [target, value] of [
        ['/streaming/systemUi/configuration', { version: [0, 2, 0], systemUis: [] }],
        ['/streaming/characteristics/touchinputenabledchanged', { touchInputEnabled: false }],
        ['/streaming/characteristics/dimensionschanged', { horizontal: 1280, vertical: 720,
          preferredWidth: 1280, preferredHeight: 720, safeAreaLeft: 0, safeAreaTop: 0,
          safeAreaRight: 1280, safeAreaBottom: 720, supportsCustomResolution: true }],
      ]) send(message, { type: 'Message', content: JSON.stringify(value), id: randomUUID(), target, cv: '' });
      requestKeyframe();
      keyframeTimer = setInterval(requestKeyframe, 5000);
    };
    control.stateChanged.subscribe(state => { if (state === 'open') configureMedia(); });
    message.stateChanged.subscribe(state => {
      if (state === 'open') send(message, { type: 'Handshake', version: 'messageV1', id: randomUUID(), cv: '0' });
    });
    message.onMessage.subscribe(raw => {
      if (Buffer.byteLength(raw) > 16384) return;
      let value;
      try { value = JSON.parse(raw.toString()); } catch { return; }
      if (typeof value.target === 'string' && /^[/A-Za-z0-9_]{1,100}$/.test(value.target) &&
          !seenTargets.has(value.target) && seenTargets.size < 24) {
        seenTargets.add(value.target);
        mark('message_target', { target: value.target });
      }
      if (value.type === 'HandshakeAck') {
        handshaken = true;
        configureMedia();
      }
      if (value.target === '/streaming/sessionLifetimeManagement/serverInitiatedDisconnect') {
        let detail;
        try {
          const content = JSON.parse(value.content ?? 'null');
          const code = content?.reason ?? content?.disconnectReason ?? content?.code;
          if (/^[A-Za-z0-9_.-]{1,60}$/.test(String(code))) detail = String(code);
        } catch { /* keep the generic reason */ }
        // The xbox.com player completes this transaction before acting on it. Left uncompleted, the console sent the
        // idle warning again 1.5 s later (live 2026-12-05).
        if (typeof value.id === 'string' && value.id.length <= 64)
          send(message, { type: 'TransactionComplete', content: '""', id: value.id, cv: '' });
        // A warning is not a disconnect. The console sends it when the stream itself carried no input for about 10
        // minutes (live: 611 s and 600 s, while the agent only watched). onIdleWarning answers with input the game
        // does not see. If that does not count the console ends the stream itself, with another reason or by
        // stopping the video; the receiver used to end it here on the second warning, a minute early at best.
        if (detail === 'WarningForBeingIdle') {
          const answered = onIdleWarning();
          if (++idleWarnings <= 3 || idleWarnings % 20 === 0)
            mark('idle_warning', { answered, count: idleWarnings, repeated: value.id !== undefined && value.id === lastWarningId });
          lastWarningId = value.id;
          return;
        }
        fail('server_disconnect', detail);
      }
    });

    await pc.setLocalDescription(await pc.createOffer());
    phase = 'offer_post';
    await exchange('/sdp', { messageType: 'offer', sdp: videoOfferSdp(pc.localDescription.sdp, videoMaxKbps),
      requestId: '1', configuration });
    phase = 'answer_get';
    const sdp = (await exchange('/sdp'))?.sdp;
    if (typeof sdp !== 'string' || sdp.length > 65536) throw new Error('invalid_answer');
    const lines = sdp.split(/\r?\n/);
    if (lines.filter(line => line.startsWith('a=candidate:')).length > 64) throw new Error('too_many_candidates');
    phase = 'answer_apply';
    // Embedded candidates are dropped: the console's trickled ones are filtered below.
    await pc.setRemoteDescription({ type: 'answer', sdp: lines.filter(line =>
      !/^a=(candidate:|remote-candidates:|ice-server:|end-of-candidates)/.test(line)).join('\r\n') });
    // TURN and STUN candidates arrive after the host ones; the console gets them all in one POST.
    phase = 'ice_gather';
    for (const until = performance.now() + gatherMs; pc.iceGatheringState !== 'complete' && performance.now() < until;)
      await sleep(50, undefined, { signal });
    mark('ice_gathered', { complete: pc.iceGatheringState === 'complete', local: kindCounts(locals) });
    if (relayMissing(iceServers, locals)) throw new Error('relay_unavailable');
    phase = 'ice_post';
    await exchange('/ice', iceRequest(locals));
    phase = 'ice_get';
    const candidates = await exchange('/ice');
    if (!Array.isArray(candidates) || candidates.length > 64) throw new Error('invalid_candidates');
    phase = 'console_candidates';
    const reachable = internetPeers(candidates);
    mark(phase, { offered: kindCounts(candidates), reachable: reachable.length, teredo: reachable.filter(peer => peer.teredo).length });
    if (!reachable.length) throw new Error('no_public_candidate');
    for (const peer of reachable) {
      peers.add(peer.address);
      await pc.addIceCandidate({ candidate: [peer.foundation, 1, 'udp', peer.priority, peer.address, peer.port, 'typ', 'host'].join(' '),
        sdpMid: peer.sdpMid, sdpMLineIndex: peer.sdpMLineIndex });
    }
    await pc.addIceCandidate({ candidate: '' });

    phase = 'first_frame';
    while (!decoder.latest) {
      if (failure) throw new Error(failure);
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') throw new Error('peer_failed');
      await sleep(15, undefined, { signal });
    }
    let pair;
    try { pair = pc.iceTransports[0]?.getSelectedCandidatePair(); } catch { /* reported as unknown */ }
    mark(phase, { accepted: true, first_rtp_to_frame_ms: Math.round(performance.now() - firstPacketAt),
      frame_format: decoder.latest.format, pair: { local: candidateKind(pair?.local?.candidate), remote: candidateKind(pair?.remote?.candidate) } });
    keepalive = setInterval(async () => {
      try {
        const response = await fetch(new URL(sessionUrl.pathname + '/keepalive', sessionUrl), {
          method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(4000),
        });
        await response.body?.cancel();
        if (!response.ok) fail('keepalive_rejected', String(response.status));
      } catch { fail('keepalive_failed'); }
    }, 20_000);
    opened = true;
    return {
      pc, input, control, decoder, requestKeyframe, metrics, close,
      get failure() { return failure; },
      healthy: () => !failure && !closed && mediaConfigured && pc.connectionState === 'connected',
    };
  } catch (error) {
    const reason = signal.aborted ? 'deadline' : reasons.has(error.message) ? error.message : 'operation_failed';
    mark(phase, { accepted: false, reason, state: pc.connectionState, ice_state: pc.iceConnectionState, metrics: metrics() });
    await close();
    throw Object.assign(new Error(reason), { phase });
  }
}

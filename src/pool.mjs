import { randomUUID } from 'node:crypto';
import { RTCPeerConnection, useH264 } from 'werift';
import { controls, fail, identifier, record, xboxPacket } from './guards.mjs';
import { VideoDecoder } from './video.mjs';

const CONTROL_OBSERVATION_MAX_AGE_MS = 3000;
const CONTROL_ACTIONS_PER_SESSION = 1024;

async function bounded(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail('cleanup timed out', 504)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export class XboxPool {
  constructor({ provider, maxSessions = 4, perOwner = 1, idleMs = 60000, maxAgeMs = 600000,
    connectMs = 15000, disconnectMs = 3000, frameStaleMs = 5000, videoIdleMs = 10000,
    closeMs = 6000, ffmpeg = 'ffmpeg', observeOnly = false }) {
    Object.assign(this, { provider, maxSessions, perOwner, idleMs, maxAgeMs, connectMs, disconnectMs,
      frameStaleMs, videoIdleMs, closeMs, ffmpeg, observeOnly });
    this.sessions = new Map(); this.requests = new Map(); this.locks = new Map(); this.closing = new Set();
    this.cleanupFailures = new Set();
    this.sweep = setInterval(() => {
      const now = Date.now();
      for (const s of this.sessions.values()) {
        if (now - s.touched > idleMs || now - s.created > maxAgeMs ||
          (!s.ready && now - s.created > connectMs) ||
          (s.ready && now - (s.video?.latest?.at || s.readyAt) > videoIdleMs) ||
          (s.disconnectedAt && now - s.disconnectedAt > disconnectMs)) void this.close(s, 'watchdog');
      }
      for (const [key, req] of this.requests) if (now > req.expires && !this.sessions.has(req.id)) this.requests.delete(key);
    }, 50);
    this.sweep.unref();
  }
  async consoles(grant) {
    const consoles = await this.provider.consoles(grant);
    return { consoles: consoles.filter(console => grant.consoles.includes(console.id)) };
  }
  create(grant, input) {
    record(input, ['console_id', 'request_id']);
    const consoleId = identifier(input.console_id), requestId = identifier(input.request_id);
    if (!grant.consoles.includes(consoleId)) throw fail('console unavailable', 403);
    const key = JSON.stringify([grant.owner, requestId]);
    const previous = this.requests.get(key);
    if (previous) {
      if (previous.consoleId !== consoleId) throw fail('request id reused with different input', 409);
      const existing = this.sessions.get(previous.id);
      if (!existing || existing.closed) throw fail('request already ended; use a new request id', 410);
      return this.status(existing);
    }
    if (this.draining) throw fail('service draining', 503);
    if (this.sessions.size >= this.maxSessions ||
        [...this.sessions.values()].filter(s => s.owner === grant.owner).length >= this.perOwner ||
        this.requests.size >= 1024) throw fail('session capacity', 429);
    const lock = JSON.stringify([grant.account, consoleId]);
    if (this.locks.has(lock)) throw fail('console busy', 409);
    const policy = this.provider.policy(grant, consoleId);
    const pc = new RTCPeerConnection({ ...policy.peerConfig(), codecs: { video: [useH264()], audio: [] },
      ...(this.provider.synthetic ? { iceInterfaceAddresses: { udp4: '127.0.0.1' } } : {}) });
    const s = { id: randomUUID(), owner: grant.owner, consoleId, lock, pc, policy, grant,
      created: Date.now(), touched: Date.now(), channels: new Map(), sequence: 1, value: {}, holdUntil: 0,
      ready: false, closed: false, abort: new AbortController(), candidates: [], videoPackets: 0, reason: null, actions: new Map() };
    this.sessions.set(s.id, s); this.locks.set(lock, s.id);
    s.fail = reason => { void this.close(s, reason); };
    this.requests.set(key, { id: s.id, consoleId, expires: s.created + this.maxAgeMs });
    try {
      s.video = new VideoDecoder(() => { void this.close(s, 'decoder_failure'); }, { executable: this.ffmpeg });
      pc.addTransceiver('video', { direction: 'recvonly' });
      // Xbox may require an audio m-line; this MVP intentionally negotiates none.
      // A console requiring it must be resolved at the separately reviewed live gate.
      pc.onTrack.subscribe(track => {
        if (track.kind !== 'video') return;
        track.onReceiveRtp.subscribe(packet => {
          if (s.closed) return;
          s.videoPackets++;
          try { s.video.push(packet); } catch { void this.close(s, 'invalid_media'); }
        });
      });
      pc.onIceCandidate.subscribe(c => { if (c && s.candidates.length < 64) s.candidates.push(c.toJSON()); });
      pc.onDataChannel.subscribe(() => { void this.close(s, 'unexpected_channel'); });
      pc.connectionStateChange.subscribe(state => {
        if (state === 'failed' || state === 'closed') void this.close(s, 'peer_lost');
        if (state === 'disconnected') s.disconnectedAt ??= Date.now();
        if (state === 'connected') s.disconnectedAt = null;
      });
      for (const [label, protocol] of [['control', 'controlV1'], ['input', '1.0'], ['message', 'messageV1']]) {
        const channel = pc.createDataChannel(label, { ordered: true, protocol });
        s.channels.set(label, channel);
        channel.stateChanged.subscribe(state => {
          if (state === 'open') {
            if (label === 'message') this.send(s, 'message', { type: 'Handshake', version: 'messageV1', id: randomUUID(), cv: '0' });
            this.tryReady(s);
          } else if (state === 'closed') void this.close(s, 'channel_lost');
        });
        if (label === 'message') channel.onMessage.subscribe(raw => {
          if (s.closed) return;
          if (Buffer.byteLength(raw) > 16384) { void this.close(s, 'invalid_message'); return; }
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'HandshakeAck') { s.handshake = true; this.tryReady(s); }
            if (msg.target === '/streaming/sessionLifetimeManagement/serverInitiatedDisconnect') void this.close(s, 'server_disconnect');
            // No automatic acknowledgement of arbitrary system UI dialogs.
          } catch { void this.close(s, 'invalid_message'); }
        });
      }
      s.connectTask = this.provider.connect(s, s.abort.signal).catch(() => { void this.close(s, 'connect_failed'); });
      return this.status(s);
    } catch (error) { void this.close(s, 'initialization_failed'); throw error; }
  }
  send(s, label, data) {
    const channel = s.channels.get(label);
    if (s.closed || channel?.readyState !== 'open') return false;
    if (channel.bufferedAmount > 65536) { void this.close(s, 'channel_backpressure'); return false; }
    try { channel.send(Buffer.isBuffer(data) ? data : JSON.stringify(data)); return true; }
    catch { void this.close(s, 'channel_failure'); return false; }
  }
  tryReady(s) {
    if (s.closed || s.ready || !s.handshake || ![...s.channels.values()].every(c => c.readyState === 'open')) return;
    s.ready = true;
    s.readyAt = Date.now();
    this.send(s, 'control', { message: 'authorizationRequest', accessKey: '4BDB3609-C1F1-4195-9B37-FEFF45DA8B8E' });
    if (!this.observeOnly) {
      for (const wasAdded of [true, false, true]) this.send(s, 'control', { message: 'gamepadChanged', gamepadIndex: 0, wasAdded });
      const meta = Buffer.alloc(15); meta.writeUInt16LE(8); meta.writeDoubleLE(performance.now(), 6); meta[14] = 1;
      this.send(s, 'input', meta);
      s.tick = setInterval(() => {
        if (performance.now() >= s.holdUntil) s.value = {};
        this.send(s, 'input', xboxPacket(s.sequence++, s.value));
      }, 50);
    }
    for (const [target, data] of [
      ['/streaming/systemUi/configuration', { version: [0, 2, 0], systemUis: [] }],
      ['/streaming/characteristics/touchinputenabledchanged', { touchInputEnabled: false }],
      ['/streaming/characteristics/dimensionschanged', { horizontal: 1280, vertical: 720,
        preferredWidth: 1280, preferredHeight: 720, safeAreaLeft: 0, safeAreaTop: 0,
        safeAreaRight: 1280, safeAreaBottom: 720, supportsCustomResolution: true }],
    ]) this.send(s, 'message', { type: 'Message', content: JSON.stringify(data), id: randomUUID(), target, cv: '' });
    const keyframe = () => this.send(s, 'control', { message: 'videoKeyframeRequested', ifrRequested: true });
    keyframe(); s.keyframe = setInterval(keyframe, 5000);
  }
  get(grant, id) {
    const s = this.sessions.get(id);
    if (!s || s.owner !== grant.owner || s.closed) throw fail('session unavailable', 404);
    if (!grant.consoles.includes(s.consoleId)) throw fail('session unavailable', 404);
    s.touched = Date.now(); return s;
  }
  status(s) {
    return { session_id: s.id, state: s.closed ? 'closed' : s.ready ? 'ready' : 'connecting',
      ready: s.ready && !s.closed, video_packets: s.videoPackets, frames: s.video?.frames || 0,
      created_at: s.created, expires_at: Math.min(s.created + this.maxAgeMs, s.touched + this.idleMs) };
  }
  hold(s, input) {
    if (this.observeOnly) throw fail('controller disabled for observation-only sessions', 403);
    record(input, ['controls', 'duration_ms', 'observation_id', 'action_id']);
    if (!Number.isInteger(input.duration_ms) || input.duration_ms < 0 || input.duration_ms > 2500) throw fail('duration_ms must be 0..2500');
    const value = controls(input.controls);
    const correlated = !this.provider.synthetic || input.observation_id !== undefined || input.action_id !== undefined;
    let actionId;
    let fingerprint;
    if (correlated) {
      actionId = identifier(input.action_id);
      const observationId = identifier(input.observation_id);
      fingerprint = JSON.stringify([observationId, input.duration_ms, Object.entries(value).sort(([a], [b]) => a.localeCompare(b))]);
      const previous = s.actions.get(actionId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw fail('action id reused with different input', 409);
        return { ...previous.receipt, replayed: true };
      }
      if (s.actions.size >= CONTROL_ACTIONS_PER_SESSION) throw fail('control action capacity', 429);
      const observed = s.observation;
      if (!observed || observed.id !== observationId || observed.used ||
          performance.now() - observed.issuedAt > CONTROL_OBSERVATION_MAX_AGE_MS ||
          Date.now() - observed.frameAt > this.frameStaleMs) throw fail('fresh observation required', 409);
    }
    if (!s.ready || s.pc.connectionState !== 'connected') throw fail('controller unavailable', 409);
    s.value = input.duration_ms === 0 ? {} : value;
    s.holdUntil = performance.now() + input.duration_ms;
    if (!this.send(s, 'input', xboxPacket(s.sequence++, s.value))) {
      s.value = {};
      s.holdUntil = 0;
      throw fail('controller send failed', 503);
    }
    const receipt = { expires_at: Date.now() + input.duration_ms };
    if (correlated) {
      s.observation.used = true;
      Object.assign(receipt, { action_id: actionId, observation_id: input.observation_id, dispatch: 'queued_to_peer' });
      s.actions.set(actionId, { fingerprint, receipt });
    }
    return receipt;
  }
  release(s) {
    if (this.observeOnly) throw fail('controller disabled for observation-only sessions', 403);
    s.value = {}; s.holdUntil = 0;
    this.send(s, 'input', xboxPacket(s.sequence++, {})); return { released: true };
  }
  frame(s) {
    const f = s.video?.latest;
    if (!f || Date.now() - f.at > this.frameStaleMs) throw fail('fresh frame unavailable', 409);
    const observation = { id: randomUUID(), issuedAt: performance.now(), frameAt: f.at, used: false };
    s.observation = observation;
    return { mime: 'image/jpeg', at: f.at, base64: f.data.toString('base64'), observation_id: observation.id };
  }
  close(s, reason = 'requested') {
    if (s.closeTask) return s.closeTask;
    if (s.closing) return Promise.resolve({ closed: true, cleanup_ok: false });
    s.closing = true;
    if (!this.observeOnly) {
      this.release(s);
      this.send(s, 'control', { message: 'gamepadChanged', gamepadIndex: 0, wasAdded: false });
    }
    s.closed = true; s.ready = false; s.reason = reason; s.abort.abort();
    clearInterval(s.tick); clearInterval(s.keyframe);
    const closing = (async () => {
      const results = await Promise.allSettled([s.video?.close(), s.pc.close(), this.provider.close(s)]
        .map(operation => bounded(operation, this.closeMs)));
      const clean = results.every(result => result.status === 'fulfilled');
      if (clean) { this.sessions.delete(s.id); this.locks.delete(s.lock); }
      else this.cleanupFailures.add(s.id); // Keep capacity + console lock quarantined for review.
      return { closed: true, cleanup_ok: clean };
    })();
    s.closeTask = closing; this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
    return closing;
  }
  async shutdown() {
    this.draining = true; clearInterval(this.sweep);
    await Promise.all([...this.sessions.values()].map(s => this.close(s, 'shutdown')));
    await Promise.all([...this.closing]);
  }
}

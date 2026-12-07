import { request } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { IcePolicy, fail, identifier } from './guards.mjs';

// Not loaded by main.mjs. A reviewed trusted lease broker and fixed egress pins
// must be supplied by an operator before any future live-console smoke test.
export class PinnedXboxApi {
  constructor({ hostname, address, token, expiresAt }) {
    if (typeof hostname !== 'string' || !/^[a-z0-9.-]+\.xboxlive\.com$/.test(hostname)) throw fail('Xbox API host denied');
    new IcePolicy([address]); // Reject private/reserved IPs; never resolve provider-controlled DNS.
    if (typeof token !== 'string' || !token || !Number.isFinite(expiresAt)) throw fail('invalid provider lease');
    Object.assign(this, { hostname, address, token, expiresAt });
  }
  request(method, path, body, signal) {
    if (!['GET', 'POST', 'DELETE'].includes(method) ||
      !/^\/v(?:6\/servers\/home|5\/sessions\/home\/(?:play|[a-zA-Z0-9_-]+(?:\/(?:state|connect|sdp|ice|keepalive))?))$/.test(path))
      throw fail('Xbox API path denied');
    if (!this.token || Date.now() >= this.expiresAt) throw fail('provider lease expired', 401);
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(5000);
      const req = request({ hostname: this.hostname, servername: this.hostname, path, method, port: 443,
        // The TLS certificate is still verified for hostname, while the socket is pinned to address.
        lookup: (_host, options, cb) => cb(null, options.all ? [{ address: this.address, family: 4 }] : this.address, 4),
        family: 4, agent: false, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { authorization: 'Bearer ' + this.token, accept: 'application/json',
          'content-type': 'application/json', 'X-Gssv-Client': 'XboxComBrowser',
          ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) } }, res => {
        let size = 0; const chunks = [];
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 1024 * 1024) { res.destroy(); reject(fail('Xbox response too large', 502)); }
          else chunks.push(chunk);
        });
        res.on('error', () => reject(fail('Xbox API response failed', 502)));
        res.on('end', () => {
          if (res.statusCode === 204) return resolve({ status: 204 });
          if (res.statusCode < 200 || res.statusCode >= 300) return reject(fail('Xbox API request rejected', 502));
          try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
          catch { reject(fail('Invalid Xbox API response', 502)); }
        });
      });
      req.on('error', () => reject(fail('Xbox API request failed', 502)));
      req.end(data);
    });
  }
  clear() { this.token = null; }
}

export class XboxProvider {
  synthetic = false;
  constructor({ broker, apiHost, apiAddress, peerAddresses, apiFactory = lease => new PinnedXboxApi(lease) }) {
    if (!broker?.acquire || !broker?.release) throw fail('trusted short-lived lease broker required');
    this.ice = new IcePolicy(peerAddresses);
    Object.assign(this, { broker, apiHost, apiAddress, apiFactory });
  }
  policy() { return this.ice; }
  async acquire(grant, signal) {
    const lease = await this.broker.acquire(grant.owner, signal);
    if (signal.aborted) { await this.broker.release(lease); signal.throwIfAborted(); }
    try {
      if (lease.expiresAt < Date.now() + 30000 || !lease.userToken) throw fail('provider lease too short');
      return { lease, api: this.apiFactory({ hostname: this.apiHost, address: this.apiAddress,
        token: lease.streamToken, expiresAt: lease.expiresAt }) };
    } catch (error) { await this.broker.release(lease); throw error; }
  }
  async consoles(grant) {
    const { lease, api } = await this.acquire(grant, AbortSignal.timeout(5000));
    try {
      const response = await api.request('GET', '/v6/servers/home');
      return (response.results || []).filter(c => grant.consoles.includes(c.serverId))
        .map(c => ({ id: c.serverId, name: c.deviceName, power_state: c.powerState }));
    } finally { api.clear(); await this.broker.release(lease); }
  }
  async connect(s, signal) {
    const remote = { acquiring: this.acquire(s.grant, signal) }; s.remote = remote;
    const { lease, api } = await remote.acquiring;
    Object.assign(remote, { lease, api }); signal.throwIfAborted();
    const send = (method, suffix, body) => api.request(method, remote.path + suffix, body, signal);
    const response = await api.request('GET', '/v6/servers/home', undefined, signal);
    const console = response.results?.find(c => c.serverId === s.consoleId);
    // There is intentionally no wake/power operation.
    if (!console || console.powerState !== 'On') throw fail('console must already be on', 409);
    remote.provisioning = true;
    const started = await api.request('POST', '/v5/sessions/home/play', {
      clientSessionId: s.id, titleId: '', systemUpdateGroup: '', serverId: s.consoleId, fallbackRegionNames: [],
      settings: { nanoVersion: 'V3;WebrtcTransport.dll', enableOptionalDataCollection: false,
        enableTextToSpeech: false, highContrast: 0, locale: 'en-US', useIceConnection: false,
        timezoneOffsetMinutes: 0, sdkType: 'web', osName: 'windows' },
    }, signal);
    const id = identifier(started.sessionId);
    const expectedPath = '/v5/sessions/home/' + id;
    if ('/' + String(started.sessionPath).replace(/^\//, '') !== expectedPath) throw fail('untrusted provider session path');
    remote.path = expectedPath; remote.provisioning = false; signal.throwIfAborted();
    let sentAuth = false;
    for (;;) {
      const state = await send('GET', '/state');
      if (['Failed', 'Error'].includes(state.state)) throw fail('Xbox provisioning failed', 502);
      if (state.state === 'Provisioned') break;
      if (state.state === 'ReadyToConnect' && !sentAuth) {
        await send('POST', '/connect', { userToken: lease.userToken }); sentAuth = true;
      }
      await sleep(250, undefined, { signal });
    }
    await s.pc.setLocalDescription(await s.pc.createOffer()); signal.throwIfAborted();
    await send('POST', '/sdp', { messageType: 'offer', requestId: '1', sdp: s.pc.localDescription.sdp,
      configuration: { control: { minVersion: 1, maxVersion: 3 }, input: { minVersion: 1, maxVersion: 8 },
        message: { minVersion: 1, maxVersion: 1 } } });
    const poll = async suffix => {
      for (;;) { const r = await send('GET', suffix); if (r.status !== 204) return r;
        await sleep(250, undefined, { signal }); }
    };
    const answer = await poll('/sdp');
    const description = typeof answer.exchangeResponse === 'string' ? JSON.parse(answer.exchangeResponse) : answer;
    await s.pc.setRemoteDescription(this.ice.description({ type: 'answer', sdp: description.sdp })); signal.throwIfAborted();
    await send('POST', '/ice', { candidates: s.candidates });
    const ice = await poll('/ice');
    const candidates = typeof ice.exchangeResponse === 'string' ? JSON.parse(ice.exchangeResponse) : ice;
    if (!Array.isArray(candidates) || candidates.length > 64) throw fail('invalid provider candidates');
    for (const candidate of candidates) {
      await s.pc.addIceCandidate({ candidate: this.ice.candidate(candidate.candidate),
        sdpMid: candidate.sdpMid, sdpMLineIndex: Number(candidate.sdpMLineIndex) });
      signal.throwIfAborted();
    }
    const keepalive = async () => {
      try {
        await send('POST', '/keepalive');
        if (!signal.aborted) remote.keepalive = setTimeout(keepalive, 20000);
      } catch { if (!signal.aborted) s.fail('provider_keepalive_failed'); }
    };
    remote.keepalive = setTimeout(keepalive, 20000);
  }
  async close(s) {
    const remote = s.remote;
    if (!remote) return;
    clearTimeout(remote.keepalive);
    // Acquire must honor cancellation. A late returned lease is released by acquire().
    const acquired = await remote.acquiring.catch(() => null);
    if (!acquired) return;
    const { lease, api } = acquired;
    try {
      if (remote.provisioning) throw fail('remote creation outcome unknown; operator reconciliation required', 502);
      if (remote.path) await api.request('DELETE', remote.path, undefined, AbortSignal.timeout(5000));
    } finally { api.clear(); await this.broker.release(lease); lease.streamToken = lease.userToken = null; }
  }
}

import { timingSafeEqual } from 'node:crypto';
import { isIPv4 } from 'node:net';

export const fail = (message, status = 400) => Object.assign(new Error(message), { status });
export function equal(a, b) {
  return typeof a === 'string' && typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
export function record(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) throw fail('invalid request');
  return value;
}
export function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw fail('invalid identifier');
  return value;
}
export const BUTTONS = ['Nexus', 'Menu', 'View', 'A', 'B', 'X', 'Y', 'DPadUp', 'DPadDown',
  'DPadLeft', 'DPadRight', 'LeftShoulder', 'RightShoulder', 'LeftThumb', 'RightThumb'];
export const AXES = ['LeftThumbXAxis', 'LeftThumbYAxis', 'RightThumbXAxis', 'RightThumbYAxis'];
export const TRIGGERS = ['LeftTrigger', 'RightTrigger'];
export function controls(value) {
  record(value, [...BUTTONS, ...AXES, ...TRIGGERS]);
  for (const [key, v] of Object.entries(value)) {
    if (!Number.isFinite(v) || !(BUTTONS.includes(key) ? v === 0 || v === 1 :
      v >= (AXES.includes(key) ? -1 : 0) && v <= 1)) throw fail('invalid controller value');
  }
  return { ...value };
}
export function xboxPacket(seq, value = {}) {
  const b = Buffer.alloc(38);
  b.writeUInt16LE(2); b.writeUInt32LE(seq >>> 0, 2); b.writeDoubleLE(performance.now(), 6); b[14] = 1;
  let mask = 0;
  BUTTONS.forEach((key, i) => { if (value[key]) mask |= 1 << (i + 1); });
  b.writeUInt16LE(mask, 16);
  AXES.forEach((key, i) => b.writeInt16LE(Math.trunc((value[key] || 0) * 32767 * (i % 2 ? -1 : 1)), 18 + i * 2));
  TRIGGERS.forEach((key, i) => b.writeUInt16LE(Math.trunc((value[key] || 0) * 65535), 26 + i * 2));
  b.writeUInt32LE(1, 30); b.writeUInt32BE(1, 34);
  return b;
}

// No hostnames, mDNS, TCP, IPv6, caller-supplied STUN/TURN, or DNS resolution.
// Pins come from trusted service configuration, never action input or signaling.
export class IcePolicy {
  constructor(addresses, { synthetic = false, portRange = [1024, 65535] } = {}) {
    if (!Array.isArray(addresses) || !addresses.length || addresses.some(ip => !isIPv4(ip)))
      throw fail('explicit IPv4 peer pins required');
    this.addresses = new Set(addresses);
    this.portRange = portRange;
    for (const ip of addresses) {
      const [a, b] = ip.split('.').map(Number);
      if (synthetic ? ip !== '127.0.0.1' :
        a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || b === 0 || (b === 88 && ip.split('.')[2] === '99'))) ||
        ip.startsWith('192.0.2.') || ip.startsWith('198.51.100.') || ip.startsWith('203.0.113.') ||
        (a === 198 && (b === 18 || b === 19)))
        throw fail('peer address forbidden');
    }
  }
  allows(ip, port) {
    return this.addresses.has(ip) && Number.isInteger(port) && port >= this.portRange[0] && port <= this.portRange[1];
  }
  candidate(value) {
    if (typeof value !== 'string' || value.length > 1024) throw fail('invalid ICE candidate');
    const parts = value.trim().replace(/^a=/, '').split(/\s+/);
    if (!/^candidate:[a-zA-Z0-9+/]+$/.test(parts[0]) || parts[1] !== '1' ||
        parts[2].toLowerCase() !== 'udp' || !/^\d+$/.test(parts[3]) ||
        !/^\d+$/.test(parts[5]) || !this.allows(parts[4], Number(parts[5])) || parts[6] !== 'typ' ||
        !['host', 'srflx', 'relay'].includes(parts[7])) throw fail('ICE egress denied', 403);
    // Drop optional related addresses: they are not dial targets and are unnecessary here.
    return parts.slice(0, 8).join(' ');
  }
  description(description) {
    if (description?.type !== 'answer' || typeof description.sdp !== 'string' || description.sdp.length > 65536)
      throw fail('invalid SDP answer');
    const lines = description.sdp.split(/\r?\n/);
    if (lines.filter(line => line.startsWith('a=candidate:')).length > 64) throw fail('too many candidates');
    return { type: 'answer', sdp: lines.map(line => {
      if (line.startsWith('a=candidate:')) return 'a=' + this.candidate(line);
      if (line.startsWith('a=remote-candidates:') || line.startsWith('a=ice-server:')) throw fail('SDP egress denied', 403);
      return line;
    }).join('\r\n') };
  }
  peerConfig() {
    return {
      iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, iceUseTcp: false,
      iceFilterCandidatePair: pair => this.allows(pair.remoteCandidate.host, pair.remoteCandidate.port),
      iceFilterStunResponse: (_message, address) => this.allows(address[0], address[1]),
    };
  }
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { RTCPeerConnection, MediaStreamTrack, H264Packetizer, useH264 } from 'werift';
import { IcePolicy } from './guards.mjs';

// Local test source only. There is no Microsoft auth import or physical-console path.
export class SyntheticProvider {
  synthetic = true;
  constructor(h264) { this.h264 = h264; this.remotes = new Map(); }
  static async create({ ffmpeg = 'ffmpeg' } = {}) {
    const { stdout } = await promisify(execFile)(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x180:rate=10', '-frames:v', '1', '-c:v', 'libx264', '-profile:v', 'baseline',
      '-tune', 'zerolatency', '-f', 'h264', 'pipe:1'], { encoding: 'buffer', maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C' } });
    return new SyntheticProvider(stdout);
  }
  async consoles(grant) { return grant.consoles.map(id => ({ id, name: 'Synthetic Xbox', power_state: 'synthetic' })); }
  policy() { return new IcePolicy(['127.0.0.1'], { synthetic: true }); }
  async connect(s, signal) {
    const p = new RTCPeerConnection({ ...this.policy().peerConfig(),
      iceInterfaceAddresses: { udp4: '127.0.0.1' }, codecs: { video: [useH264()], audio: [] } });
    const remote = { pc: p, messages: [], packets: 0 }; s.remote = remote; this.remotes.set(s.id, remote);
    const vt = new MediaStreamTrack({ kind: 'video' }); p.addTrack(vt);
    p.onDataChannel.subscribe(channel => channel.onMessage.subscribe(raw => {
      if (remote.messages.length >= 128) remote.messages.shift();
      remote.messages.push({ label: channel.label, raw: Buffer.from(raw) });
      if (channel.label === 'message') {
        try { if (JSON.parse(raw.toString()).type === 'Handshake') channel.send(JSON.stringify({ type: 'HandshakeAck' })); } catch {}
      }
    }));
    const check = () => { signal.throwIfAborted(); if (s.closed) throw Error('closed'); };
    check(); await s.pc.setLocalDescription(await s.pc.createOffer()); check();
    await p.setRemoteDescription(s.pc.localDescription); check();
    await p.setLocalDescription(await p.createAnswer()); check();
    await s.pc.setRemoteDescription(s.policy.description(p.localDescription)); check();
    while (p.connectionState !== 'connected') { check(); await sleep(10, undefined, { signal }); }
    const packetizer = new H264Packetizer({ inputFormat: 'annexb' });
    const send = () => {
      if (s.closed || p.connectionState !== 'connected') return;
      for (const packet of packetizer.packetize(this.h264, 9000 * ++remote.packets)) vt.writeRtp(packet);
    };
    send(); remote.video = setInterval(send, 100);
  }
  async close(s) {
    const remote = s.remote;
    if (!remote) return;
    clearInterval(remote.video); await remote.pc.close(); this.remotes.delete(s.id);
  }
}

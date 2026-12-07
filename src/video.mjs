import { spawn } from 'node:child_process';
import { dePacketizeRtpPackets } from 'werift';
import { JitterBufferBase } from 'werift/nonstandard';
import { altitudeStrip, minimapStrip, promptStrip, subtitleStrip } from './flight-hud.mjs';

export { subtitleStrip };
const LIMIT = 2 * 1024 * 1024;
export const rawSnapshotBytes = 640 * 360 * 3;
// Raw frames also carry native-scale crops (altitude box, minimap corner, bottom-centre subtitle/objective
// band and bottom-right prompt band) stacked under the 640x360 frame and split off here.
const rawOutputBytes = rawSnapshotBytes +
  640 * (altitudeStrip.height + minimapStrip.height + subtitleStrip.height + promptStrip.height) * 3;
const rawFilter = `split=5[full][box][corner][sub][hint];[full]scale=640:360[frame];` +
  `[box]crop=iw/10:ih*7/180:iw*3/160:ih*167/180,scale=${altitudeStrip.width}:${altitudeStrip.height},` +
  `pad=640:${altitudeStrip.height}:0:0[altitude];` +
  `[corner]crop=iw/5:ih*3/10:0:ih*7/10,scale=${minimapStrip.width}:${minimapStrip.height},` +
  `pad=640:${minimapStrip.height}:0:0[minimap];` +
  `[sub]crop=iw*7/10:ih*21/100:iw*3/20:ih*19/25,scale=${subtitleStrip.width}:${subtitleStrip.height}[subtitle];` +
  `[hint]crop=iw*7/20:ih/12:iw*13/20:ih*9/10,scale=${promptStrip.width}:${promptStrip.height},` +
  `pad=640:${promptStrip.height}:0:0[prompt];` +
  `[frame][altitude][minimap][subtitle][prompt]vstack=inputs=5`;
const strip = (raw, top, { width, height }) => {
  const out = Buffer.allocUnsafe(width * height * 3);
  for (let row = 0; row < height; row++) raw.copy(out, row * width * 3, (top + row) * 640 * 3, (top + row) * 640 * 3 + width * 3);
  return out;
};
export class VideoDecoder {
  constructor(onError, { executable = 'ffmpeg', reorderRtp = false, onPacketLoss, snapshotFps = 2,
    rawSnapshots = false, tap = null } = {}) {
    if (![2, 8].includes(snapshotFps)) throw new Error('unsupported snapshot rate');
    this.latest = null; this.frames = 0; this.pending = Buffer.alloc(0);
    this.onPacketLoss = onPacketLoss;
    // The flight recorder (src/recorder.mjs), or a replay reading every frame: video(chunk) and frame(latest).
    this.tap = tap;
    this.jitter = reorderRtp ? new JitterBufferBase(90_000, { latency: 75, bufferSize: 192 }) : null;
    this.metrics = { rtpLost: 0, sequenceGaps: 0, lostMarkers: 0, keyframes: 0, awaitingKeyframe: 0,
      decoderWrites: 0, backpressureDrops: 0, decoderErrorChunks: 0, maxFrameGapMs: 0 };
    this.batch = []; this.batchSize = 0; this.lastSeq = null; this.timestamp = null; this.waitKey = true;
    this.proc = spawn(executable, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1',
      '-probesize', '32768', '-analyzeduration', '0', '-f', 'h264', '-i', 'pipe:0', '-an',
      '-vf', 'fps=' + snapshotFps + ',' + (rawSnapshots ? rawFilter : 'scale=640:-2'),
      '-filter_threads', '1', '-threads', '1',
      ...(rawSnapshots ? ['-pix_fmt', 'rgb24', '-f', 'rawvideo'] : ['-c:v', 'mjpeg', '-f', 'image2pipe']),
      'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C' } });
    this.exited = new Promise(resolve => this.proc.once('close', resolve));
    this.proc.stderr.on('data', () => { this.metrics.decoderErrorChunks++; });
    const failed = () => { if (!this.closed) onError(); };
    this.proc.on('error', failed); this.proc.on('exit', failed); this.proc.stdin.on('error', failed);
    let rawFrame = rawSnapshots ? Buffer.allocUnsafe(rawOutputBytes) : null;
    let rawOffset = 0;
    this.proc.stdout.on('data', chunk => {
      if (this.closed) return;
      if (rawSnapshots) {
        for (let offset = 0; offset < chunk.length;) {
          const copied = chunk.copy(rawFrame, rawOffset, offset, offset + rawOutputBytes - rawOffset);
          offset += copied;
          rawOffset += copied;
          if (rawOffset === rawOutputBytes) {
            const subtitleTop = 360 + altitudeStrip.height + minimapStrip.height;
            this.publish(rawFrame.subarray(0, rawSnapshotBytes), 'rgb24', strip(rawFrame, 360, altitudeStrip),
              strip(rawFrame, 360 + altitudeStrip.height, minimapStrip), strip(rawFrame, subtitleTop, subtitleStrip),
              strip(rawFrame, subtitleTop + subtitleStrip.height, promptStrip));
            rawFrame = Buffer.allocUnsafe(rawOutputBytes);
            rawOffset = 0;
          }
        }
        return;
      }
      this.pending = Buffer.concat([this.pending, chunk]);
      if (this.pending.length > LIMIT) { failed(); return; }
      for (;;) {
        const start = this.pending.indexOf(Buffer.from([255, 216]));
        if (start < 0) { this.pending = this.pending.subarray(-1); break; }
        const end = this.pending.indexOf(Buffer.from([255, 217]), start + 2);
        if (end < 0) { this.pending = this.pending.subarray(start); break; }
        this.publish(Buffer.from(this.pending.subarray(start, end + 2)), 'jpeg');
        this.pending = this.pending.subarray(end + 2);
      }
    });
  }
  publish(data, format, altitude, minimap, subtitle, prompt) {
    const readyMs = performance.now();
    if (this.latest) this.metrics.maxFrameGapMs = Math.max(this.metrics.maxFrameGapMs, readyMs - this.latest.readyMs);
    this.latest = { data, format, altitude, minimap, subtitle, prompt, at: Date.now(), readyMs, id: ++this.frames };
    this.tap?.frame(this.latest);
  }
  push(packet) {
    if (this.closed || !packet.payload.length) return;
    if (!this.jitter) {
      this.consume(packet);
      return;
    }
    for (const { rtp, isPacketLost } of this.jitter.processInput({ rtp: packet })) {
      if (isPacketLost) {
        this.metrics.rtpLost += ((isPacketLost.to - isPacketLost.from) & 65535) + 1;
        this.onPacketLoss?.();
      }
      if (rtp) this.consume(rtp);
    }
  }
  consume(packet) {
    const { sequenceNumber: seq, timestamp: ts, marker } = packet.header;
    const startsAccessUnit = this.timestamp !== ts;
    if (startsAccessUnit) {
      if (this.batch.length) { this.waitKey = true; this.metrics.lostMarkers++; }
      this.batch = []; this.batchSize = 0; this.timestamp = ts; this.bad = false;
    }
    if (this.lastSeq !== null && ((this.lastSeq + 1) & 65535) !== seq) {
      // An explicit H.264 access unit delimiter puts the loss before this unit.
      const startsWithDelimiter = startsAccessUnit && packet.payload.length === 2 && packet.payload[0] === 9;
      this.bad = !startsWithDelimiter; this.waitKey = true; this.metrics.sequenceGaps++;
    }
    this.lastSeq = seq;
    this.batchSize += packet.payload.length;
    if (this.batchSize > LIMIT || this.batch.length >= 2048) { this.bad = true; this.waitKey = true; this.batch = []; }
    if (!this.bad) this.batch.push(packet.clone());
    if (!marker) return;
    try {
      if (!this.bad && this.batch.length) {
        const decoded = dePacketizeRtpPackets('MPEG4/ISO/AVC', this.batch);
        if (decoded.isKeyframe) { this.waitKey = false; this.metrics.keyframes++; }
        if (this.waitKey) { this.metrics.awaitingKeyframe++; return; }
        if (!decoded.data.length) return;
        if (this.proc.stdin.writableLength > LIMIT) {
          this.waitKey = true; this.metrics.backpressureDrops++; return;
        }
        this.proc.stdin.write(decoded.data);
        this.metrics.decoderWrites++;
        this.tap?.video(decoded.data);
      }
    } finally { this.batch = []; this.batchSize = 0; this.timestamp = null; this.bad = false; }
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; this.latest = null; this.batch = []; this.pending = Buffer.alloc(0);
    this.proc.stdin.destroy(); this.proc.kill('SIGTERM');
    this.closing = (async () => {
      const kill = setTimeout(() => this.proc.kill('SIGKILL'), 1000);
      try { await this.exited; } finally { clearTimeout(kill); }
    })();
    return this.closing;
  }
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { H264Packetizer, splitH264NalUnits } from 'werift';
import { altitudeStrip, minimapStrip, subtitleStrip } from '../src/flight-hud.mjs';
import { rawSnapshotBytes, VideoDecoder } from '../src/video.mjs';

test('native decoder recovers H.264 keyframes fragmented across reordered RTP packets', async t => {
  const video = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
    '-frames:v', '76', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-x264-params', 'aud=1:keyint=50:min-keyint=50:scenecut=0', '-f', 'h264', 'pipe:1']);
  const startCode = Buffer.from([0, 0, 0, 1]);
  const units = [];
  for (const nal of splitH264NalUnits(video, 4, 'annexb')) {
    if ((nal[0] & 31) === 9) units.push([]);
    units.at(-1).push(startCode, nal);
  }
  assert.equal(units.length, 76);

  const packetizer = new H264Packetizer({ inputFormat: 'annexb' });
  const packets = units.flatMap((unit, index) => {
    const accessUnit = packetizer.packetize(Buffer.concat(unit), index * 3600);
    if (index === 0 || index === 50) {
      assert.ok(accessUnit.length >= 7);
      [accessUnit[4], accessUnit[5]] = [accessUnit[5], accessUnit[4]];
    }
    return accessUnit;
  });

  async function decode(reorderRtp, input, rawSnapshots = false) {
    let lossNotifications = 0;
    const decoder = new VideoDecoder(() => {}, { reorderRtp, rawSnapshots, onPacketLoss: () => { lossNotifications++; } });
    try {
      for (const packet of input) decoder.push(packet);
      decoder.proc.stdin.end();
      await decoder.exited;
      return { frames: decoder.frames, format: decoder.latest?.format, bytes: decoder.latest?.data.length,
        altitudeBytes: decoder.latest?.altitude?.length, minimapBytes: decoder.latest?.minimap?.length,
        subtitleBytes: decoder.latest?.subtitle?.length,
        lossNotifications, ...decoder.metrics };
    } finally {
      await decoder.close();
    }
  }

  const before = await decode(false, packets);
  const after = await decode(true, packets);
  t.diagnostic(JSON.stringify({ packets: packets.length, sourceFrames: units.length, before, after }));
  assert.equal(before.frames, 0);
  assert.equal(after.keyframes, 2);
  assert.equal(after.rtpLost, 0);
  assert.equal(after.sequenceGaps, 0);
  assert.equal(after.decoderWrites, 76);
  assert.ok(after.frames >= 5);
  assert.equal(after.lossNotifications, 0);

  const raw = await decode(true, packets, true);
  assert.equal(raw.frames, after.frames);
  assert.equal(raw.format, 'rgb24');
  assert.equal(raw.bytes, rawSnapshotBytes);
  assert.equal(raw.altitudeBytes, altitudeStrip.width * altitudeStrip.height * 3);
  assert.equal(raw.minimapBytes, minimapStrip.width * minimapStrip.height * 3);
  assert.equal(raw.subtitleBytes, subtitleStrip.width * subtitleStrip.height * 3);

  const lossy = await decode(true, packets.filter((_, index) => index !== 25));
  t.diagnostic(JSON.stringify({ lossy }));
  assert.equal(lossy.rtpLost, 1);
  assert.equal(lossy.lossNotifications, 1);
  assert.ok(lossy.awaitingKeyframe > 0);

  const lastBeforeKeyframe = packets.find(packet => packet.header.timestamp === 49 * 3600 && packet.header.marker);
  assert.ok(lastBeforeKeyframe);
  const lostBeforeKeyframe = await decode(true, packets.filter(packet => packet !== lastBeforeKeyframe));
  t.diagnostic(JSON.stringify({ lostBeforeKeyframe }));
  assert.equal(lostBeforeKeyframe.rtpLost, 1);
  assert.equal(lostBeforeKeyframe.sequenceGaps, 1);
  assert.equal(lostBeforeKeyframe.keyframes, 2);
  assert.equal(lostBeforeKeyframe.decoderWrites, 75);
  assert.equal(lostBeforeKeyframe.frames, after.frames);
  assert.equal(lostBeforeKeyframe.decoderErrorChunks, 0);

  const keyframeFragment = packets.find(packet => packet.header.timestamp === 50 * 3600 &&
    (packet.payload[0] & 31) === 28 && packet.payload[1] === 5);
  assert.ok(keyframeFragment);
  const lostInsideKeyframe = await decode(true, packets.filter(packet => packet !== keyframeFragment));
  t.diagnostic(JSON.stringify({ lostInsideKeyframe }));
  assert.equal(lostInsideKeyframe.rtpLost, 1);
  assert.equal(lostInsideKeyframe.keyframes, 1);
  assert.equal(lostInsideKeyframe.decoderWrites, 50);
});

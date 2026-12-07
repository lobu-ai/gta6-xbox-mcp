// Scores the route reader and the steering law against a recording of a person driving, without a console.
//
//   node scripts/score-driving.mjs build <adapter session dir> <cache dir>    once: about 3 minutes per hour of video
//   node scripts/score-driving.mjs <cache dir>                                 a few seconds
//
// A session is what the Lobu Play adapter records while a person plays through it: video.h264 and frames.jsonl
// with the controller state of every frame. build decodes it with the receiver's decoder and keeps the minimap and
// the person's steering of every frame in which they hold the throttle (RT above 0.3) in gameplay. The score then
// reads each minimap with routeOf, asks driveInputs what it would steer, and sets that beside what the person did.
// It is open loop: it shows a reader that sees routes that are not there and a law that steers harder than a
// person, not whether the car stays on the road. The cache is the person's screen: keep it out of the repository.
import { createReadStream, createWriteStream, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { deflateSync, inflateSync } from 'node:zlib';
import { driveInputs } from '../src/autopilot.mjs';
import { playerArrowHeading, routeOf, sceneOf } from '../src/hud.mjs';
import { VideoDecoder } from '../src/video.mjs';

const usage = () => {
  console.error('Usage: node scripts/score-driving.mjs build <adapter session dir> <cache dir>\n       node scripts/score-driving.mjs <cache dir>');
  process.exit(1);
};

async function build(session, cache) {
  const recorded = readFileSync(join(session, 'frames.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).pad ?? {});
  await mkdir(cache, { recursive: true });
  const strips = createWriteStream(join(cache, 'strips.bin'));
  const frames = [];
  let offset = 0, decoded = 0;
  const decoder = new VideoDecoder(() => {}, { snapshotFps: 8, rawSnapshots: true, tap: {
    video() {},
    frame(frame) {
      decoded++;
      // Raw H.264 decodes as 25 frames a second and the decoder keeps 8 of them.
      const pad = recorded[Math.min(recorded.length - 1, Math.round((frame.id - 1) * 25 / 8))];
      if (!((pad.RightTrigger ?? 0) > 0.3) || sceneOf(frame.data).scene !== 'gameplay') return;
      const packed = deflateSync(frame.minimap, { level: 6 });
      strips.write(packed);
      frames.push({ id: frame.id, offset, length: packed.length, steer: pad.LeftThumbXAxis ?? 0, throttle: pad.RightTrigger });
      offset += packed.length;
    },
  } });
  await pipeline(createReadStream(join(session, 'video.h264')), decoder.proc.stdin).catch(() => {});
  await decoder.exited;
  await new Promise(done => strips.end(done));
  writeFileSync(join(cache, 'frames.json'), JSON.stringify(frames));
  console.log(`${decoded} frames decoded, ${frames.length} with the throttle held (${(frames.length / 8 / 60).toFixed(1)} min), ${Math.round(offset / 2 ** 20)} MB in ${cache}`);
}

function score(cache) {
  const frames = JSON.parse(readFileSync(join(cache, 'frames.json'), 'utf8'));
  const fd = openSync(join(cache, 'strips.bin'), 'r');
  const byId = new Map(frames.map(frame => [frame.id, frame]));
  // A person taps the stick. What they asked of the car is its average over about a second.
  const person = id => {
    let sum = 0, count = 0;
    for (let d = -4; d <= 4; d++) { const frame = byId.get(id + d); if (frame) { sum += frame.steer; count++; } }
    return sum / count;
  };
  const rows = [];
  for (const frame of frames) {
    const packed = Buffer.allocUnsafe(frame.length);
    readSync(fd, packed, 0, frame.length, frame.offset);
    const strip = inflateSync(packed);
    const route = routeOf(strip);
    if (!route) continue;
    const bearing = ((route.bearing_deg - (playerArrowHeading(strip) ?? 0) + 540) % 360) - 180;
    const [steer] = driveInputs(bearing, 'run', route.off_route_px);
    rows.push({ bearing, off: route.off_route_px, steer: steer.value, person: person(frame.id), tapped: frame.steer });
  }
  const share = (count, of) => of ? (100 * count / of).toFixed(1) + '%' : 'n/a';
  const near = rows.filter(row => row.off <= 30);
  const sided = rows.filter(row => Math.abs(row.steer) > 0.15 && Math.abs(row.person) > 0.15);
  const mean = (set, value) => set.length ? (set.reduce((sum, row) => sum + value(row), 0) / set.length).toFixed(3) : 'n/a';
  console.log(`${frames.length} frames of a person driving (${(frames.length / 8 / 60).toFixed(1)} min)`);
  console.log(`route read on ${share(rows.length, frames.length)} (${rows.length}); within 30 px of it on ${share(near.length, rows.length)}`);
  console.log(`route read as behind the car (over 90 degrees): ${share(rows.filter(row => Math.abs(row.bearing) > 90).length, rows.length)}`);
  console.log(`full lock: autopilot ${share(rows.filter(row => Math.abs(row.steer) >= 1).length, rows.length)}, person ${share(rows.filter(row => Math.abs(row.tapped) > 0.95).length, rows.length)}`);
  console.log(`mean |autopilot - person|: ${mean(rows, row => Math.abs(row.steer - row.person))} (near the route ${mean(near, row => Math.abs(row.steer - row.person))})`);
  console.log(`autopilot steers 0.3 or more harder than the person on ${share(near.filter(row => Math.abs(row.steer) > Math.abs(row.person) + 0.3).length, near.length)} of the frames near the route`);
  console.log(`same side as the person when both steer: ${share(sided.filter(row => Math.sign(row.steer) === Math.sign(row.person)).length, sided.length)} of ${sided.length}`);
}

const args = process.argv.slice(2);
if (args[0] === 'build' && args.length === 3) await build(resolve(args[1]), resolve(args[2]));
else if (args.length === 1 && args[0] !== 'build') score(resolve(args[0]));
else usage();

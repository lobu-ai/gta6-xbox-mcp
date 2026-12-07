// Replays a flight recording (src/recorder.mjs) offline: decodes video.h264 with the receiver's own decoder, so
// frame N here is frame N of the live stream, runs the HUD detectors on every frame and sets them beside what
// the autopilot read and sent at that frame.
//
//   node scripts/replay.mjs <recording dir> [--out replay.jsonl] [--sheet minimaps.jpg] [--every 8] [--all] [--dump 600,612]
//
// Prints one summary per autopilot task and how often the replayed readings differ from the live ones (they
// should not). --sheet writes the minimap of every Nth vehicle tick with the route aim (yellow), the arrow
// heading (white) and the steering sent (red) drawn on it; --all puts every Nth frame on the sheet instead.
// --dump writes the raw minimap of the named frames next to the recording (minimap-<frame>.rgb, 256x216 RGB) for
// test fixtures. Frame ids only match the live ones on the receiver image's ffmpeg: run it there (the pod has the
// scripts) when ids matter.
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { minimapStrip } from '../src/flight-hud.mjs';
import { compassOf, playerArrowHeading, sceneOf } from '../src/hud.mjs';
import { frameRoute } from '../src/perception.mjs';
import { VideoDecoder } from '../src/video.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => { const at = args.indexOf('--' + name); return at < 0 ? fallback : args.splice(at, 2)[1]; };
const all = args.includes('--all') && Boolean(args.splice(args.indexOf('--all'), 1));
const outPath = option('out'), sheetPath = option('sheet'), every = Number(option('every', '8'));
const dump = new Set((option('dump', '') || '').split(',').filter(Boolean).map(Number));
const dir = args[0] && resolve(args[0]);
if (!dir || !Number.isInteger(every) || every < 1) {
  console.error('Usage: node scripts/replay.mjs <recording dir> [--out replay.jsonl] [--sheet minimaps.jpg] [--every 8]');
  process.exit(1);
}

const trace = (await readFile(join(dir, 'trace.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const arrivedAt = new Map(trace.filter(line => line.k === 'frame').map(line => [line.id, line.t]));
const ticks = new Map(), tasks = [];
for (const line of trace) {
  if (line.k !== 'note') continue;
  if (line.stage === 'tick') ticks.set(line.frame, line);
  if (line.stage === 'task_start') tasks.push({ start: line, ticks: [] });
  if (line.stage === 'task_end' && tasks.length) tasks.at(-1).end ??= line;
}
for (const line of trace) if (line.k === 'note' && line.stage === 'tick') tasks.find(task => !task.end || (line.t >= task.start.t && line.t <= task.end.t))?.ticks.push(line);

const { width: mapW, height: mapH } = minimapStrip;
const arrow = { x: 122, y: 172 };
const rows = [], tiles = [], scenes = {};
let differing = 0, compared = 0;
const out = outPath ? createWriteStream(resolve(outPath)) : null;

function draw(strip, degrees, length, [r, g, b]) {
  const radians = degrees * Math.PI / 180;
  for (let step = 4; step <= length; step++) {
    const x = Math.round(arrow.x + Math.sin(radians) * step), y = Math.round(arrow.y - Math.cos(radians) * step);
    if (x < 0 || y < 0 || x >= mapW || y >= mapH) break;
    strip.set([r, g, b], (y * mapW + x) * 3);
  }
}

const decoder = new VideoDecoder(() => {}, { snapshotFps: 8, rawSnapshots: true, tap: {
  video() {},
  frame(frame) {
    const { scene } = sceneOf(frame.data);
    scenes[scene] = (scenes[scene] ?? 0) + 1;
    const compass = compassOf(frame.data);
    const route = frameRoute(frame, compass);
    const heading = playerArrowHeading(frame.minimap);
    const tick = ticks.get(frame.id) ?? null;
    if (dump.has(frame.id)) writeFileSync(join(dir, `minimap-${frame.id}.rgb`), frame.minimap);
    if (tick?.mode === 'vehicle') {
      compared++;
      if ((tick.route_deg ?? null) !== (route?.bearing_deg ?? null) || (tick.heading_deg ?? null) !== heading) differing++;
    }
    const row = { frame: frame.id, t: arrivedAt.get(frame.id) ?? null, scene, compass: compass.markers,
      route_deg: route?.bearing_deg ?? null, off_route_px: route?.off_route_px ?? null, heading_deg: heading, tick };
    rows.push(row);
    out?.write(JSON.stringify(row) + '\n');
    if (sheetPath && (all || tick?.mode === 'vehicle') && tiles.length < 96 && frame.id % every === 0) {
      const strip = Buffer.from(frame.minimap);
      if (route) draw(strip, route.bearing_deg, 60, [255, 235, 0]);
      if (heading !== null) draw(strip, heading, 34, [255, 255, 255]);
      const steer = tick?.inputs?.LeftThumbXAxis ?? 0;
      draw(strip, 90 * Math.sign(steer), Math.round(Math.abs(steer) * 40), [255, 40, 40]);
      tiles.push(strip);
    }
  },
} });
await pipeline(createReadStream(join(dir, 'video.h264')), decoder.proc.stdin).catch(() => {});
await decoder.exited;

const median = values => { const sorted = values.filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted[sorted.length >> 1] : null; };
const share = (count, of) => of ? Math.round(100 * count / of) + '%' : 'n/a';
const recorded = trace.findLast(line => line.k === 'frame')?.id ?? 0;
console.log(`recording ${dir}`);
console.log(`frames: ${rows.length} replayed, ${recorded} recorded${trace.some(line => line.k === 'full') ? ' (video stopped at the size cap)' : ''}; ` +
  `scenes ${JSON.stringify(scenes)}`);
console.log(`replay vs live on ${compared} vehicle ticks: ${differing} differ`);
for (const task of tasks) {
  const { start, end, ticks: taskTicks } = task;
  const vehicle = start.mode === 'vehicle';
  const steer = taskTicks.map(tick => tick.inputs?.LeftThumbXAxis ?? 0);
  let flips = 0;
  for (let i = 1; i < steer.length; i++) if (steer[i] && steer[i - 1] && Math.sign(steer[i]) !== Math.sign(steer[i - 1])) flips++;
  const seconds = end ? (end.t - start.t) / 1000 : null;
  console.log(`task ${start.kind} ${start.target} ${start.mode} ${start.pace}: ${seconds?.toFixed(1) ?? '?'} s, ${end?.status ?? 'unfinished'}` +
    `${end?.reason ? ' (' + end.reason + ')' : ''}, ${taskTicks.length} ticks` + (vehicle ? `; route read ${share(taskTicks.filter(tick => tick.route_deg !== null).length, taskTicks.length)}, ` +
      `arrow read ${share(taskTicks.filter(tick => tick.heading_deg !== null).length, taskTicks.length)}, ` +
      `median |bearing| ${median(taskTicks.map(tick => Math.abs(tick.bearing ?? NaN)))}°, off route median ${median(taskTicks.map(tick => tick.off_route_px ?? NaN))} px ` +
      `max ${Math.max(0, ...taskTicks.map(tick => tick.off_route_px ?? 0))} px, full lock ${share(steer.filter(value => Math.abs(value) >= 1).length, steer.length)}, ` +
      `steering reversals ${seconds ? (flips / seconds).toFixed(2) : '?'}/s` : ''));
}

if (out) await new Promise(done => out.end(done));
if (sheetPath && tiles.length) {
  const cols = Math.min(8, tiles.length), lines = Math.ceil(tiles.length / cols);
  const sheet = Buffer.alloc(cols * mapW * lines * mapH * 3);
  tiles.forEach((strip, index) => {
    const left = (index % cols) * mapW, top = Math.floor(index / cols) * mapH;
    for (let y = 0; y < mapH; y++) strip.copy(sheet, ((top + y) * cols * mapW + left) * 3, y * mapW * 3, (y + 1) * mapW * 3);
  });
  const encoder = spawn('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', `${cols * mapW}x${lines * mapH}`,
    '-i', 'pipe:0', '-frames:v', '1', '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks = [];
  encoder.stdout.on('data', chunk => chunks.push(chunk));
  encoder.stdin.end(sheet);
  await new Promise(done => encoder.once('close', done));
  await writeFile(resolve(sheetPath), Buffer.concat(chunks));
  console.log(`minimap sheet: ${resolve(sheetPath)} (${tiles.length} tiles, every ${every}th frame)`);
}

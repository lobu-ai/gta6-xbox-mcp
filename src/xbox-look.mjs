import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { composeLook, createFrameHistory, maxLookTiles } from './frame-history.mjs';
import { fail } from './guards.mjs';

export const maxFrameAgeMs = 1400;

function jpegOf({ data, width, height }) {
  return new Promise((resolve, reject) => {
    const encoder = spawn('ffmpeg', ['-v', 'error', '-threads', '1', '-f', 'rawvideo', '-pixel_format', 'rgb24',
      '-video_size', `${width}x${height}`, '-i', 'pipe:0', '-frames:v', '1', '-threads', '1',
      '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'],
    { stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(900) });
    const chunks = [];
    encoder.stdout.on('data', chunk => chunks.push(chunk));
    encoder.stdin.on('error', reject);
    encoder.once('error', reject);
    encoder.once('close', status => {
      const jpeg = Buffer.concat(chunks);
      if (status !== 0 || jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9)
        reject(Error('snapshot unavailable'));
      else resolve(jpeg);
    });
    encoder.stdin.end(data);
  });
}

const luma = (data, x, y) => {
  const at = (y * 640 + x) * 3;
  return 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
};

// Detects whether the bottom-left minimap card is actually on screen (either teal ocean radar or a
// crisp rectangular land/satellite minimap frame with textured interior). Keeps cutscenes, menus
// and on-foot mapless frames from wasting a tile on an empty MAP cell.
export function minimapVisible(data) {
  if (data?.length !== 640 * 360 * 3) return false;
  let radar = 0;
  for (let y = 294; y < 357; y++) {
    for (let x = 15; x < 105; x++) {
      const at = (y * 640 + x) * 3;
      const r = data[at], g = data[at + 1], b = data[at + 2];
      if (r >= 25 && r <= 125 && g - r > 11 && b - r > 10) radar++;
    }
  }
  if (radar >= 1700) return true;
  let topBorder = false;
  for (let y = 282; y <= 306 && !topBorder; y++) {
    let edges = 0;
    for (let x = 18; x <= 103; x++) if (Math.abs(luma(data, x, y + 1) - luma(data, x, y - 1)) >= 24) edges++;
    if (edges >= 50) topBorder = true;
  }
  if (!topBorder) return false;
  let rightBorder = false;
  for (let x = 96; x <= 118 && !rightBorder; x++) {
    let edges = 0;
    for (let y = 298; y <= 347; y++) if (Math.abs(luma(data, x + 1, y) - luma(data, x - 1, y)) >= 24) edges++;
    if (edges >= 28) rightBorder = true;
  }
  if (!rightBorder) return false;
  let minL = 255, maxL = 0;
  for (let y = 304; y <= 346; y += 4) {
    for (let x = 22; x <= 94; x += 4) {
      const l = luma(data, x, y);
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
    }
  }
  return maxL - minL >= 18;
}

// Records every decoded frame of one stream into a storyboard. A look returns one image of everything
// since the previous look (oldest first) plus an enlarged MAP cell when the minimap is visible and a
// dedicated subtitle row when dialogue/objectives appeared.
export function createLook({ decoder, healthy, requestKeyframe }) {
  const driverHistory = createFrameHistory();
  const watcherHistory = createFrameHistory();
  const recorder = setInterval(() => {
    try {
      const frame = decoder.latest;
      driverHistory.push(frame);
      watcherHistory.push(frame);
    } catch { /* A frame of the wrong size is skipped. */ }
  }, 40);
  const frameAge = () => performance.now() - (decoder.latest?.readyMs ?? -Infinity);
  const fresh = () => healthy() && frameAge() < maxFrameAgeMs;
  const latestId = () => decoder.latest?.id ?? 0;
  async function currentFrame() {
    if (healthy() && frameAge() >= maxFrameAgeMs - 300) {
      requestKeyframe();
      const expires = performance.now() + 2300;
      while (healthy() && frameAge() >= maxFrameAgeMs - 300 && performance.now() < expires) await sleep(35);
    }
    if (!fresh()) throw fail('video stale', 409);
    return decoder.latest;
  }
  async function waitNextFrame(afterId, maxWaitMs = 180) {
    const deadline = performance.now() + maxWaitMs;
    while (healthy() && latestId() <= afterId && performance.now() < deadline) await sleep(25);
  }
  let queue = Promise.resolve();
  let viewerFrame;
  function liveJpeg() {
    if (!fresh()) return null;
    const frame = decoder.latest;
    if (frame.format === 'jpeg') return frame.data;
    if (viewerFrame?.id !== frame.id) {
      viewerFrame = { id: frame.id, jpeg: jpegOf({ data: frame.data, width: 640, height: 360 }) };
    }
    return viewerFrame.jpeg;
  }
  async function renderLook(history) {
    const now = await currentFrame();
    history.push(now);
    const lookMs = performance.now();
    const ago = ms => Math.round(lookMs - ms) / 1000;
    // Only include the MAP cell when a minimap is actually drawn on the newest frame.
    const showMap = Boolean(now.minimap) && minimapVisible(now.data);
    const { frames, scenes, subtitles, ...summary } = history.select(lookMs, maxLookTiles - (showMap ? 1 : 0));
    const jpeg = await jpegOf(composeLook(frames, lookMs, showMap ? now.minimap : undefined, subtitles));
    history.reset(lookMs);
    return { jpeg, look: { ...summary, image_bytes: jpeg.length, map_cell: showMap,
      subtitles: subtitles.map(sub => ({ seconds_before_look: [ago(sub.start), ago(sub.end)], frames: sub.frames })),
      frames: frames.map(frame => ({ frame_id: frame.id, seconds_before_look: ago(frame.readyMs) })),
      timeline: scenes.map(scene => ({ seconds_before_look: [ago(scene.start), ago(scene.end)], frames: scene.frames,
        sudden: scene.sudden, tile: scene.tile })) } };
  }
  return {
    frameAge, fresh, latestId, waitNextFrame, liveJpeg,
    // Keep the driver storyboard intact when a viewer looks.
    look(watch = false) {
      const result = queue.then(() => renderLook(watch ? watcherHistory : driverHistory));
      queue = result.catch(() => {});
      return result;
    },
    stop() { clearInterval(recorder); },
  };
}

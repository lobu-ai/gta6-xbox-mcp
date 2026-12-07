import assert from 'node:assert/strict';
import { test } from 'node:test';
import { minimapStrip, subtitleStrip } from '../src/flight-hud.mjs';
import { composeLook, createFrameHistory, labelHeight, lookLabel, maxLookTiles, sceneBudget,
  subtitleBudget, subtitleDistance, subtitleSignature } from '../src/frame-history.mjs';
import { drawSubtitle } from './xbox-receiver-fixture.mjs';

// A dim sea with a slowly drifting horizon, as in steady flight, at the decoder's 8 fps.
function sea(t) {
  const data = Buffer.alloc(640 * 360 * 3);
  const horizon = 150 + Math.round(10 * Math.sin(t / 4000));
  for (let y = 0; y < 360; y++) data.fill(y < horizon ? 120 : 60, y * 640 * 3, (y + 1) * 640 * 3);
  return data;
}
const flash = () => Buffer.alloc(640 * 360 * 3, 235);
const menu = () => Buffer.alloc(640 * 360 * 3, 25);
const dark = () => Buffer.alloc(640 * 360 * 3, 15);
// A line of thin text over the sea, like "MISSION PASSED": 2 px strokes every 6 px in a 400x40 box.
function banner(t) {
  const data = sea(t);
  for (let y = 160; y < 200; y++) if (y % 6 < 2) data.fill(235, (y * 640 + 120) * 3, (y * 640 + 520) * 3);
  return data;
}
// Only the minimap corner turns, as it does with every camera move.
function turningMinimap(t) {
  const data = sea(0);
  const shade = 40 + Math.round(t / 50) % 200;
  for (let y = 280; y < 360; y++) data.fill(shade, y * 640 * 3, (y * 640 + 120) * 3);
  return data;
}

// A camera panning across a textured street at 6 px a frame: about 1.3 units of change every frame,
// as in real play. Each look is a different texture, so cutting between them is a camera cut.
const panWidth = 1400;
const panTextures = [0, 1].map(look => {
  const texture = Buffer.alloc(panWidth * 360 * 3);
  for (let y = 0; y < 360; y++) for (let x = 0; x < panWidth; x++) {
    const v = 110 + look * 60 + 50 * Math.sin(x / (25 + look * 9)) + 30 * Math.sin(y / 17 + x / 40);
    texture.fill(Math.max(0, Math.min(255, Math.round(v))), (y * panWidth + x) * 3, (y * panWidth + x + 1) * 3);
  }
  return texture;
});
function pan(t, look) {
  const data = Buffer.alloc(640 * 360 * 3), shift = (Math.round(t / 125) * 6) % (panWidth - 640);
  for (let y = 0; y < 360; y++) panTextures[look].copy(data, y * 640 * 3, (y * panWidth + shift) * 3, (y * panWidth + shift + 640) * 3);
  return data;
}

function record(history, fromMs, toMs, draw, startId = 0) {
  let id = startId;
  for (let t = fromMs; t < toMs; t += 125) history.push({ format: 'rgb24', id: ++id, readyMs: t, data: draw(t) });
  return id;
}
const shows = (look, from, to) => look.frames.some(frame => frame.readyMs >= from && frame.readyMs < to);

test('a look keeps a one-frame event from a long quiet stretch and always ends on the newest frame', () => {
  const history = createFrameHistory(0);
  let id = record(history, 0, 20_000, sea);
  history.push({ format: 'rgb24', id: ++id, readyMs: 20_000, data: flash() });
  id = record(history, 20_125, 45_000, sea, id);
  const look = history.select(45_000);
  assert.equal(look.frames_seen, id);
  assert.equal(look.since_ms, 45_000);
  assert.ok(look.frames.length >= 2 && look.frames.length <= maxLookTiles);
  assert.ok(shows(look, 20_000, 20_001), 'the flash survives');
  assert.equal(look.frames.at(-1).id, id, 'the newest frame is last');
  assert.deepEqual(look.frames.map(frame => frame.readyMs), look.frames.map(frame => frame.readyMs).toSorted((a, b) => a - b));
  const flashScene = look.scenes.find(scene => scene.start === 20_000);
  assert.ok(flashScene.sudden && flashScene.tile >= 1);
  assert.equal(look.frames[flashScene.tile - 1], flashScene.frame);
});

test('after five quiet minutes a look still shows events from minutes ago, including a line of thin text', () => {
  const history = createFrameHistory(0);
  let id = record(history, 0, 130_000, sea);
  id = record(history, 130_000, 132_000, dark, id);
  id = record(history, 132_000, 200_000, sea, id);
  id = record(history, 200_000, 203_000, banner, id);
  record(history, 203_000, 300_000, sea, id);
  const look = history.select(300_000);
  assert.ok(shows(look, 130_000, 132_000), 'the fade 170 s ago');
  assert.ok(shows(look, 200_000, 203_000), 'the text 100 s ago');
  // The timeline covers the whole gap in order, in at most the scene budget.
  assert.ok(look.scenes.length <= sceneBudget);
  assert.equal(look.scenes[0].start, 0);
  assert.equal(look.scenes.at(-1).end, 299_875);
  for (let i = 1; i < look.scenes.length; i++) assert.ok(look.scenes[i].start > look.scenes[i - 1].end);
  assert.equal(look.scenes.reduce((sum, scene) => sum + scene.frames, 0), look.frames_seen);
  assert.ok(look.scenes.find(scene => scene.start === 130_000)?.sudden, 'the fade is its own sudden scene');
  // Recent time stays finer than old time.
  const span = scene => scene.end - scene.start;
  const recent = look.scenes.filter(scene => scene.start > 270_000), old = look.scenes.filter(scene => scene.end < 120_000);
  assert.ok(Math.max(...recent.map(span)) < Math.max(...old.map(span)));
});

test('a camera moving every frame makes about a scene a second, and only a camera cut is sudden', () => {
  const history = createFrameHistory(0);
  const id = record(history, 0, 7_000, t => pan(t, 0));
  record(history, 7_000, 14_000, t => pan(t, 1), id);
  const look = history.select(14_000);
  assert.ok(look.scenes.length <= 16, String(look.scenes.length));
  assert.deepEqual(look.scenes.filter(scene => scene.sudden).map(scene => scene.start), [7_000]);
  assert.ok(look.scenes.find(scene => scene.start === 7_000).tile, 'the cut gets a tile');
  assert.ok(shows(look, 0, 7_000), 'and so does the shot before it');
});

test('a burst of sudden frames is one sudden scene showing its most sudden frame, and a few seconds without events are a few tiles', () => {
  const history = createFrameHistory(0);
  let id = record(history, 0, 10_000, sea);
  // A whip pan: four wildly different frames, then a new steady shot.
  for (const [t, draw] of [[10_000, menu], [10_125, flash], [10_250, dark], [10_375, flash]]) {
    history.push({ format: 'rgb24', id: ++id, readyMs: t, data: draw() });
  }
  id = record(history, 10_500, 14_000, t => pan(t, 1), id);
  const look = history.select(14_000);
  assert.deepEqual(look.scenes.filter(scene => scene.sudden).map(scene => scene.start), [10_000]);
  const burst = look.scenes.find(scene => scene.start === 10_000);
  assert.ok(burst.frames >= 5 && burst.tile, JSON.stringify({ frames: burst.frames, tile: burst.tile }));
  assert.ok(burst.frame.readyMs <= 10_375, 'the burst shows one of its sudden frames, not the shot after it');
  // Eight seconds of steady flight after a look.
  history.reset(14_000);
  id = record(history, 14_000, 22_000, sea, id);
  const quiet = history.select(22_000);
  assert.ok(quiet.frames.length <= 2, String(quiet.frames.length));
  // Eight seconds of an orbiting camera that was already moving: real change every frame, but still
  // only a few tiles.
  // The pan clock is offset so its texture doesn't wrap around, which would be a camera cut.
  id = record(history, 22_000, 24_000, t => pan(t - 6_000, 0), id + 64);
  history.reset(24_000);
  record(history, 24_000, 32_000, t => pan(t - 6_000, 0), id);
  const orbit = history.select(32_000);
  assert.ok(orbit.scenes.length >= 5 && orbit.frames.length <= 3, JSON.stringify([orbit.scenes.length, orbit.frames.length]));
});

test('twenty minutes of constant change stay within the scene budget and a camera turning only the minimap is one scene', () => {
  const history = createFrameHistory(0);
  let id = 0;
  for (let t = 0; t < 1_200_000; t += 125) {
    const shade = 30 + (Math.floor(t / 2000) * 37) % 180;
    history.push({ format: 'rgb24', id: ++id, readyMs: t, data: Buffer.alloc(640 * 360 * 3, shade) });
  }
  const busy = history.select(1_200_000);
  assert.equal(busy.scenes.length, sceneBudget);
  assert.equal(busy.scenes[0].start, 0);
  assert.equal(busy.frames.length, maxLookTiles);
  history.reset(1_200_000);
  record(history, 1_200_000, 1_208_000, turningMinimap, id);
  assert.equal(history.select(1_208_000).scenes.length, 1);
});

test('a look shows every distinct scene and spreads quiet time, but a quick second look is one frame', () => {
  const history = createFrameHistory(0);
  let id = record(history, 0, 10_000, sea);
  id = record(history, 10_000, 14_000, menu, id);
  id = record(history, 14_000, 30_000, sea, id);
  const scenes = history.select(30_000);
  assert.ok(shows(scenes, 10_000, 14_000), 'the menu is shown');
  assert.ok(shows(scenes, 0, 10_000), 'the flight before it is shown');
  history.reset(30_000);
  assert.throws(() => history.select(30_000), /look frames unavailable/);
  id = record(history, 30_000, 31_500, sea, id);
  const quick = history.select(31_500);
  assert.equal(quick.frames.length, 1);
  assert.equal(quick.frames_seen, 12);
  assert.equal(quick.since_ms, 1500);
  // A minute of steady flight still comes back as several moments across it, not the last second.
  history.reset(31_500);
  id = record(history, 31_500, 91_500, sea, id);
  const quiet = history.select(91_500);
  assert.ok(quiet.frames.length >= 3, String(quiet.frames.length));
  assert.ok(quiet.frames[0].readyMs < 50_000, String(quiet.frames[0].readyMs));
  assert.equal(history.select(91_500, 2).frames.length, 2, 'a smaller tile budget is respected');
  // Repeated, non-raw and wrongly sized frames.
  const fresh = createFrameHistory(0);
  fresh.push({ format: 'jpeg', id: 1, readyMs: 0, data: Buffer.alloc(10) });
  assert.throws(() => fresh.select(0), /look frames unavailable/);
  fresh.push({ format: 'rgb24', id: 2, readyMs: 0, data: sea(0) });
  fresh.push({ format: 'rgb24', id: 2, readyMs: 125, data: flash() });
  assert.equal(fresh.select(125).frames_seen, 1);
  assert.throws(() => fresh.push({ format: 'rgb24', id: 3, readyMs: 250, data: Buffer.alloc(30) }), /look frame unavailable/);
  assert.equal(fresh.select(250).frames_seen, 1);
});

test('the merged image lays tiles out oldest first under their time labels, with the minimap cell last', () => {
  const frame = (id, readyMs, value) => ({ id, readyMs, data: Buffer.alloc(640 * 360 * 3, value) });
  const labelInk = (image, left, top) => {
    let ink = 0;
    for (let y = top; y < top + labelHeight; y++) for (let x = left; x < left + 120; x++) ink += image.data[(y * image.width + x) * 3] === 230;
    return ink;
  };
  for (const [count, minimap, width, height] of [[1, false, 640, 380], [2, false, 1280, 380], [3, false, 1280, 760],
    [4, false, 1280, 760], [6, false, 1920, 760], [1, true, 1280, 380], [5, true, 1920, 760]]) {
    const frames = Array.from({ length: count }, (_, i) => frame(i + 1, i * 1000, 40 + 30 * i));
    const crop = minimap ? Buffer.alloc(minimapStrip.width * minimapStrip.height * 3, 7) : undefined;
    const image = composeLook(frames, 10_000, crop);
    assert.deepEqual([image.width, image.height], [width, height]);
    assert.equal(image.data.length, width * height * 3);
    const columns = width / 640;
    frames.forEach((tile, i) => {
      const left = (i % columns) * 640, top = Math.floor(i / columns) * 380;
      assert.equal(image.data[((top + labelHeight + 100) * width + left + 320) * 3], tile.data[0], `tile ${i} of ${count}`);
      assert.ok(labelInk(image, left, top) > 50, `label ${i} of ${count}`);
    });
    if (minimap) {
      const left = (count % columns) * 640, top = Math.floor(count / columns) * 380;
      assert.equal(image.data[((top + labelHeight + 359) * width + left + 107) * 3], 7, 'the enlarged crop fills the cell height');
      assert.equal(image.data[((top + labelHeight) * width + left + 532) * 3], 7);
      assert.equal(image.data[((top + labelHeight + 100) * width + left + 30) * 3], 0, 'margin beside the crop');
      assert.ok(labelInk(image, left, top) > 100, 'map label');
    }
  }
  assert.equal(lookLabel({ readyMs: 7_660 }, 20_000), '-12.3s');
  assert.throws(() => composeLook([], 0), /look frames unavailable/);
  assert.throws(() => composeLook(Array.from({ length: 7 }, (_, i) => frame(i, i, 0)), 0), /look frames unavailable/);
  assert.throws(() => composeLook(Array.from({ length: 6 }, (_, i) => frame(i, i, 0)), 0,
    Buffer.alloc(minimapStrip.width * minimapStrip.height * 3)), /look frames unavailable/);
  assert.throws(() => composeLook([frame(1, 0, 0)], 0, Buffer.alloc(10)), /look minimap unavailable/);
  assert.throws(() => composeLook([frame(1, 0, 0)], 0, undefined, [{ readyMs: 0, subtitle: Buffer.alloc(10) }]), /look subtitle unavailable/);
});

test('subtitle tracking catches distinct dialogue lines through camera motion and renders a dedicated SUB tray', () => {
  const blank = Buffer.alloc(subtitleStrip.width * subtitleStrip.height * 3, 70);
  const brightFlash = Buffer.alloc(subtitleStrip.width * subtitleStrip.height * 3, 240);
  assert.equal(subtitleSignature(blank).hasText, false, 'plain dark strip has no text');
  assert.equal(subtitleSignature(brightFlash).hasText, false, 'uniform bright flash is not text');

  const lineA1 = drawSubtitle([[120, 320, 30]], 60);
  const lineA2 = drawSubtitle([[120, 320, 30]], 115); // same subtitle over brighter moving road
  const lineB = drawSubtitle([[220, 520, 30], [180, 440, 50]], 80);
  const sigA1 = subtitleSignature(lineA1), sigA2 = subtitleSignature(lineA2), sigB = subtitleSignature(lineB);
  assert.equal(sigA1.hasText, true);
  assert.equal(sigB.hasText, true);
  assert.ok(subtitleDistance(sigA1.grid, sigA2.grid) < 0.2, 'same line over different bg stays matched');
  assert.ok(subtitleDistance(sigA1.grid, sigB.grid) >= 0.28, 'different line registers as distinct');

  const history = createFrameHistory(0);
  let id = 0;
  // Continuous camera pan while 3 distinct subtitle lines appear and fade.
  for (let t = 0; t < 6000; t += 125) {
    const sub = t < 500 ? blank
      : t < 2000 ? drawSubtitle([[120, 320, 30]], 50 + (t % 70))
      : t < 2500 ? blank
      : t < 4000 ? drawSubtitle([[220, 520, 30], [180, 440, 50]], 60 + (t % 50))
      : t < 4500 ? blank
      : drawSubtitle([[80, 260, 40]], 70);
    history.push({ format: 'rgb24', id: ++id, readyMs: t, data: pan(t, 0), subtitle: sub });
  }
  const look = history.select(6000);
  assert.equal(look.subtitles.length, 3, 'all 3 distinct subtitle lines captured despite constant camera pan');
  assert.ok(look.subtitles[0].readyMs > 500 && look.subtitles[0].readyMs < 2000, 'midpoint frame chosen');
  assert.ok(look.subtitles[1].readyMs > 2500 && look.subtitles[1].readyMs < 4000);
  assert.ok(look.subtitles[2].readyMs >= 4500);

  // Composed image appends the subtitle tray below the tile grid.
  const img = composeLook(look.frames.slice(0, 2), 6000, undefined, look.subtitles);
  const subCellH = labelHeight + subtitleStrip.height;
  assert.deepEqual([img.width, img.height], [1280, 380 + 2 * subCellH]);
  assert.equal(img.data.length, img.width * img.height * 3);

  // Exceeding subtitleBudget retains the most recent lines.
  history.reset(6000);
  for (let n = 0; n < subtitleBudget + 3; n++) {
    const t = 6000 + n * 500;
    const x0 = 40 + (n * 45) % 420;
    history.push({ format: 'rgb24', id: ++id, readyMs: t, data: sea(t), subtitle: drawSubtitle([[x0, x0 + 120, 24 + (n % 3) * 16]]) });
    history.push({ format: 'rgb24', id: ++id, readyMs: t + 125, data: sea(t + 125), subtitle: blank });
    history.push({ format: 'rgb24', id: ++id, readyMs: t + 250, data: sea(t + 250), subtitle: blank });
  }
  assert.equal(history.select(15000).subtitles.length, subtitleBudget);
});

// Remembers what the screen showed between two looks as a storyboard that compresses itself, so a
// look after any silence covers everything since the previous look in bounded memory. Each decoded
// frame either continues the current scene or starts a new one, and each scene keeps one frame.
// When there are too many scenes, the two neighbours that are cheapest to merge become one: similar
// neighbours merge first and older ones sooner, so the last seconds stay detailed while a sudden
// change (a crash, a cutscene, "Mission Passed") survives at any age.
// Independently watches the bottom-centre subtitle/objective strip so dialogue lines are never lost
// to camera motion.
import { minimapStrip, subtitleStrip } from './flight-hud.mjs';

export { subtitleStrip };
const width = 640, height = 360;
const block = 10;
const columns = width / block, rows = height / block;
// The minimap turns with the camera all the time, so its blocks don't count as change.
const counted = [];
for (let by = 0; by < rows; by++) {
  for (let bx = 0; bx < columns; bx++) if (bx >= 13 || by < 27) counted.push(by * columns + bx);
}
// One unit of change is a mean grey-level change of 6, or 8% of the screen changing by more than 16
// levels. A camera drift moves a fraction of a unit per frame, a line of large text about 1.5, and a
// cut to a menu or a cutscene over 10.
const meanUnit = 6, strongLevels = 16, strongUnit = 0.08;
// Typical motion is the median jump between frames over the last three seconds. A jump four times
// that, and at least one unit, is sudden: a camera cut, a flash, a menu. Real camera motion moves
// about a unit every frame, so a fixed threshold would call all of it sudden.
const motionFrames = 24, suddenRatio = 4, suddenChange = 1;
// Apart from a sudden jump, a scene lasts at least a second and ends once its screen has moved a
// unit from its first frame, or after ten seconds, so quiet time is still sampled across. Sudden
// jumps within a second of a sudden start, as in a whip pan or a flash and back, stay one scene.
const minSceneMs = 1_000, cutChange = 1, sceneMs = 10_000;
// Merging into one scene this long costs one unit, and the cost halves at this age and keeps falling.
// A sudden start costs two more to merge away.
const spanMs = 30_000, ageMs = 20_000, suddenCost = 2;
// Choosing tiles, time is measured on a log scale of age, so the last seconds get more tiles than
// minutes ago, and a few quiet seconds get one or two. Two very different screens count as at most
// two units apart however close in time; a scene within half a unit of a chosen one adds nothing a
// viewer would notice.
const ageUnitMs = 5_000, changeCap = 2, minSeparation = 0.5;
// Steady change, like an orbiting idle camera, gets tiles by the log of the time covered: 2 for a
// few seconds, 4 for half a minute. Each sudden scene may add one more, up to the cell limit.
const quietUnitMs = 5_000;
export const sceneBudget = 32;
export const subtitleBudget = 8;
export const maxLookTiles = 6;
export const labelHeight = 20;

const subCols = 64, subRows = 6;
const subChange = 0.28;
const subSampleCap = 24;

// Mean grey level of each 10x10 block, sampled on every second pixel.
export function signature(data) {
  if (data?.length !== width * height * 3) throw Error('look frame unavailable');
  const sums = new Float32Array(columns * rows);
  for (let y = 0; y < height; y += 2) {
    const row = Math.floor(y / block) * columns;
    for (let x = 0; x < width; x += 2) {
      const at = (y * width + x) * 3;
      sums[row + Math.floor(x / block)] += 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
    }
  }
  const samples = (block / 2) ** 2;
  return sums.map(sum => sum / samples);
}

export function change(a, b) {
  let total = 0, strong = 0;
  for (const i of counted) {
    const d = Math.abs(a[i] - b[i]);
    total += d;
    if (d > strongLevels) strong++;
  }
  return total / counted.length / meanUnit + strong / counted.length / strongUnit;
}

// Detects bright high-contrast text strokes (subtitles and bottom mission objectives) in the
// bottom-centre subtitle strip while ignoring smooth backgrounds and uniform bright flashes.
export function subtitleSignature(data) {
  const { width: w, height: h } = subtitleStrip;
  if (data?.length !== w * h * 3) throw Error('look subtitle unavailable');
  const sw = w >> 1, sh = h >> 1;
  const lum = new Uint8Array(sw * sh);
  for (let sy = 0; sy < sh; sy++) {
    const y = sy << 1;
    for (let sx = 0; sx < sw; sx++) {
      const at = (y * w + (sx << 1)) * 3;
      lum[sy * sw + sx] = Math.round(0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2]);
    }
  }
  const grid = new Float32Array(subCols * subRows);
  const colHits = new Uint16Array(subCols);
  const cellW = w / subCols, cellH = h / subRows;
  let inkCount = 0;
  for (let sy = 0; sy < sh; sy++) {
    const up = Math.max(0, sy - 2) * sw, down = Math.min(sh - 1, sy + 2) * sw, row = sy * sw;
    const by = Math.min(subRows - 1, Math.floor((sy << 1) / cellH));
    for (let sx = 0; sx < sw; sx++) {
      const l = lum[row + sx];
      if (l < 185) continue;
      const minN = Math.min(
        lum[row + Math.max(0, sx - 2)],
        lum[row + Math.min(sw - 1, sx + 2)],
        lum[up + sx],
        lum[down + sx],
      );
      if (l - minN < 55) continue;
      const bx = Math.min(subCols - 1, Math.floor((sx << 1) / cellW));
      grid[by * subCols + bx]++;
      colHits[bx]++;
      inkCount++;
    }
  }
  let activeCols = 0;
  for (let i = 0; i < subCols; i++) if (colHits[i] >= 2) activeCols++;
  return { grid, inkCount, activeCols, hasText: inkCount >= 35 && activeCols >= 3 };
}

export function subtitleDistance(a, b) {
  let diff = 0, total = 0;
  for (let i = 0; i < a.length; i++) {
    diff += Math.abs(a[i] - b[i]);
    total += a[i] + b[i];
  }
  return total ? diff / total : 0;
}

const byTime = (a, b) => a.readyMs - b.readyMs;

export function createFrameHistory(startMs = performance.now()) {
  let scenes = [], previous, motion = [], lastId = 0, seen = 0, sinceMs = startMs;
  let subtitles = [], openSub = null;
  const mergeCost = (a, b, nowMs) => (change(a.sig, b.sig) + (b.sudden ? suddenCost : 0) + (b.end - a.start) / spanMs) /
    (1 + Math.max(0, nowMs - b.end) / ageMs);
  const finalizeSub = () => {
    if (!openSub) return;
    if (openSub.samples?.length) {
      openSub.frame = openSub.samples[Math.floor(openSub.samples.length / 2)];
      openSub.samples = null;
    }
    openSub = null;
  };
  const trackSubtitle = frame => {
    if (!frame.subtitle) return;
    const sub = subtitleSignature(frame.subtitle);
    if (!sub.hasText) {
      if (openSub) {
        openSub.absent++;
        if (openSub.absent >= 2) finalizeSub();
      }
      return;
    }
    if (openSub && subtitleDistance(openSub.sig, sub.grid) < subChange) {
      openSub.absent = 0;
      openSub.end = frame.readyMs;
      openSub.frames++;
      const sample = { readyMs: frame.readyMs, subtitle: frame.subtitle };
      if (openSub.samples.length < subSampleCap) openSub.samples.push(sample);
      else if (openSub.frames % 4 === 0) {
        // Keep early, middle and recent samples bounded in memory for long static objectives.
        openSub.samples.splice(1, 1);
        openSub.samples.push(sample);
      }
      openSub.frame = openSub.samples[Math.floor(openSub.samples.length / 2)];
      return;
    }
    finalizeSub();
    const sample = { readyMs: frame.readyMs, subtitle: frame.subtitle };
    openSub = { start: frame.readyMs, end: frame.readyMs, frames: 1, sig: sub.grid, frame: sample, samples: [sample], absent: 0 };
    subtitles.push(openSub);
    if (subtitles.length > subtitleBudget) subtitles.shift();
  };
  return {
    push(frame) {
      // A new frame, or the current one again when a look has just emptied the storyboard (a static screen
      // may not produce a newer frame before the next look).
      if (frame?.format !== 'rgb24' || frame.id < lastId || (frame.id === lastId && scenes.length)) return;
      const sig = signature(frame.data);
      lastId = frame.id;
      seen++;
      trackSubtitle(frame);
      // How sudden the jump from the previous frame was, once there is motion to compare it with:
      // 1 or more is sudden.
      let peak = 0;
      if (previous) {
        const jump = change(previous, sig);
        if (motion.length) peak = jump / Math.max(suddenChange, suddenRatio * motion.toSorted((a, b) => a - b)[motion.length >> 1]);
        motion.push(jump);
        if (motion.length > motionFrames) motion.shift();
      }
      previous = sig;
      const open = scenes.at(-1), sudden = peak >= 1;
      const age = open ? frame.readyMs - open.start : 0;
      if (open && (sudden ? open.sudden && age < minSceneMs :
        age < sceneMs && (age < minSceneMs || change(open.anchor, sig) < cutChange))) {
        // A scene shows its last frame, the settled state just before the next change. A sudden scene
        // shows its most sudden frame, so a one-frame flash stays visible.
        Object.assign(open, { end: frame.readyMs, frames: open.frames + 1 });
        if (!open.sudden || peak > open.peak) Object.assign(open, { frame, sig, peak: Math.max(open.peak, peak) });
        return;
      }
      scenes.push({ start: frame.readyMs, end: frame.readyMs, frames: 1, anchor: sig, frame, sig, sudden, peak });
      if (scenes.length <= sceneBudget) return;
      // The open scene is still growing and never merges.
      let at = 0, least = Infinity;
      for (let i = 0; i < scenes.length - 2; i++) {
        const cost = mergeCost(scenes[i], scenes[i + 1], frame.readyMs);
        if (cost < least) { least = cost; at = i; }
      }
      const [a, b] = scenes.splice(at, 2);
      const shown = b.peak >= a.peak ? b : a;
      scenes.splice(at, 0, { start: a.start, end: b.end, frames: a.frames + b.frames, anchor: a.anchor,
        frame: shown.frame, sig: shown.sig, sudden: a.sudden, peak: Math.max(a.peak, b.peak) });
    },
    // Tiles start from the screen now, then add the scene that is farthest from those chosen plus
    // how sudden it was, so events come before quiet time. Tiles are returned oldest first.
    select(nowMs, tiles = maxLookTiles) {
      if (!scenes.length) throw Error('look frames unavailable');
      const quietTiles = 1 + Math.ceil(Math.log2(1 + Math.max(0, nowMs - sinceMs) / quietUnitMs));
      const limit = Math.min(tiles, quietTiles + scenes.filter(scene => scene.sudden).length);
      const place = scene => Math.log1p(Math.max(0, nowMs - scene.frame.readyMs) / ageUnitMs);
      const separation = (a, b) => Math.min(changeCap, change(a.sig, b.sig)) + Math.abs(place(a) - place(b));
      const chosen = [scenes.at(-1)];
      while (chosen.length < limit) {
        let best, bestScore = -Infinity;
        for (const scene of scenes) {
          if (chosen.includes(scene)) continue;
          const distance = Math.min(...chosen.map(other => separation(scene, other)));
          const score = distance + Math.min(1, scene.peak);
          if (distance >= minSeparation && score > bestScore) {
            best = scene;
            bestScore = score;
          }
        }
        if (!best) break;
        chosen.push(best);
      }
      const frames = chosen.map(scene => scene.frame).sort(byTime);
      return { since_ms: Math.round(nowMs - sinceMs), frames_seen: seen, frames,
        subtitles: subtitles.map(({ start, end, frames: count, frame }) => ({
          start, end, frames: count, readyMs: frame.readyMs, subtitle: frame.subtitle })),
        scenes: scenes.map(({ start, end, frames: count, sudden, frame }) => ({ start, end, frames: count,
          sudden, frame, tile: frames.includes(frame) ? frames.indexOf(frame) + 1 : null })) };
    },
    // A look starts a new storyboard; the measure of typical motion carries on.
    reset(nowMs) {
      scenes = [];
      subtitles = [];
      openSub = null;
      previous = undefined;
      seen = 0;
      sinceMs = nowMs;
    },
  };
}

// 3x5 glyphs for the tile labels, one string per row.
const glyphs = {
  0: ['111', '101', '101', '101', '111'], 1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'], 3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'], 5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'], 7: ['111', '001', '010', '010', '010'],
  8: ['111', '101', '111', '101', '111'], 9: ['111', '101', '111', '001', '111'],
  '-': ['000', '000', '111', '000', '000'], '.': ['000', '000', '000', '000', '010'],
  s: ['000', '011', '110', '011', '110'], ' ': ['000', '000', '000', '000', '000'],
  M: ['101', '111', '111', '101', '101'], A: ['010', '101', '111', '101', '101'],
  P: ['110', '101', '110', '100', '100'], S: ['111', '100', '111', '001', '111'],
  U: ['101', '101', '101', '101', '111'], B: ['110', '101', '110', '101', '110'],
};

function stamp(out, rowWidth, left, top, text, scale = 3) {
  let x = left;
  for (const char of text) {
    const rows = glyphs[char];
    for (let gy = 0; gy < 5; gy++) for (let gx = 0; gx < 3; gx++) {
      if (rows[gy][gx] !== '1') continue;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        out.fill(230, ((top + gy * scale + dy) * rowWidth + x + gx * scale + dx) * 3,
          ((top + gy * scale + dy) * rowWidth + x + gx * scale + dx + 1) * 3);
      }
    }
    x += 4 * scale;
  }
}

export const lookLabel = (frame, nowMs) => '-' + (Math.max(0, nowMs - frame.readyMs) / 1000).toFixed(1) + 's';

// Tiles oldest first, left to right then top to bottom, each under a strip saying how many seconds
// before the look it was on screen. The strip sits above the frame so it covers no HUD text. With a
// minimap crop, a last cell shows the screen's minimap corner from native resolution, enlarged.
// When distinct subtitle lines were seen, a dedicated subtitle tray sits below the tile grid.
export function composeLook(frames, nowMs, minimap, subtitles = []) {
  const cells = frames.length + (minimap ? 1 : 0);
  if (!frames.length || cells > maxLookTiles) throw Error('look frames unavailable');
  if (minimap && minimap.length !== minimapStrip.width * minimapStrip.height * 3) throw Error('look minimap unavailable');
  const expectedSubBytes = subtitleStrip.width * subtitleStrip.height * 3;
  for (const entry of subtitles) if (entry?.subtitle?.length !== expectedSubBytes) throw Error('look subtitle unavailable');
  const columnCount = cells === 1 ? 1 : cells <= 4 ? 2 : 3;
  const rowCount = Math.ceil(cells / columnCount);
  const cellHeight = height + labelHeight;
  const gridHeight = rowCount * cellHeight;
  const subCellHeight = labelHeight + subtitleStrip.height;
  const subRowsCount = subtitles.length ? Math.ceil(subtitles.length / columnCount) : 0;
  const imageWidth = columnCount * width, imageHeight = gridHeight + subRowsCount * subCellHeight;
  const out = Buffer.alloc(imageWidth * imageHeight * 3);
  const origin = index => ({ left: (index % columnCount) * width, top: Math.floor(index / columnCount) * cellHeight });
  frames.forEach((frame, index) => {
    const { left, top } = origin(index);
    stamp(out, imageWidth, left + 6, top + 2, lookLabel(frame, nowMs));
    for (let y = 0; y < height; y++) {
      frame.data.copy(out, ((top + labelHeight + y) * imageWidth + left) * 3, y * width * 3, (y + 1) * width * 3);
    }
  });
  if (minimap) {
    // Bilinear upscale of the crop to the cell height, centred.
    const { left, top } = origin(frames.length);
    stamp(out, imageWidth, left + 6, top + 2, 'MAP ' + lookLabel(frames.at(-1), nowMs));
    const { width: w, height: h } = minimapStrip;
    const scale = height / h, shownWidth = Math.round(w * scale), x0 = left + Math.round((width - shownWidth) / 2);
    for (let y = 0; y < height; y++) {
      const sy = Math.min(h - 1, Math.max(0, (y + 0.5) / scale - 0.5)), y1 = Math.floor(sy), y2 = Math.min(h - 1, y1 + 1), fy = sy - y1;
      for (let x = 0; x < shownWidth; x++) {
        const sx = Math.min(w - 1, Math.max(0, (x + 0.5) / scale - 0.5)), x1 = Math.floor(sx), x2 = Math.min(w - 1, x1 + 1), fx = sx - x1;
        const at = ((top + labelHeight + y) * imageWidth + x0 + x) * 3;
        for (let c = 0; c < 3; c++) {
          const v = (minimap[(y1 * w + x1) * 3 + c] * (1 - fx) + minimap[(y1 * w + x2) * 3 + c] * fx) * (1 - fy) +
            (minimap[(y2 * w + x1) * 3 + c] * (1 - fx) + minimap[(y2 * w + x2) * 3 + c] * fx) * fy;
          out[at + c] = Math.round(v);
        }
      }
    }
  }
  // A dark seam on the left edge keeps neighbouring cells from reading as one scene.
  for (let index = 0; index < cells; index++) {
    const { left, top } = origin(index);
    if (left) for (let y = top; y < top + cellHeight; y++) out.fill(0, (y * imageWidth + left) * 3, (y * imageWidth + left + 2) * 3);
  }
  if (subtitles.length) {
    subtitles.forEach((entry, index) => {
      const left = (index % columnCount) * width;
      const top = gridHeight + Math.floor(index / columnCount) * subCellHeight;
      stamp(out, imageWidth, left + 6, top + 2, 'SUB ' + lookLabel(entry, nowMs));
      for (let y = 0; y < subtitleStrip.height; y++) {
        entry.subtitle.copy(out, ((top + labelHeight + y) * imageWidth + left) * 3,
          y * subtitleStrip.width * 3, (y + 1) * subtitleStrip.width * 3);
      }
      if (left) for (let y = top; y < top + subCellHeight; y++) out.fill(0, (y * imageWidth + left) * 3, (y * imageWidth + left + 2) * 3);
    });
  }
  return { data: out, width: imageWidth, height: imageHeight };
}

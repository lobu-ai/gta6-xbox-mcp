// Readings of the GTA VI screen from one decoded 640x360 rgb24 frame: the screen class, the compass markers
// and the regions worth reading as text. Calibrated on frames from the live console (night and day, pause
// menu, Game menu, controller-disconnected screen, letterboxed cutscenes, dialogue subtitles).

import { minimapStrip } from './flight-hud.mjs';

export const width = 640, height = 360;
const luma = (data, x, y) => {
  const at = (y * width + x) * 3;
  return 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
};

// Text regions on the 640x360 frame. The subtitle and prompt regions are also cut at native resolution
// by the decoder (frame.subtitle, frame.prompt) and read from there when present.
export const regions = Object.freeze({
  // Dialogue subtitles and mission objectives, bottom centre. Two-line subtitles start at ~76% height.
  subtitle: { x: 96, y: 272, w: 448, h: 80 },
  // Proximity prompts ("LINDA (LT)") and menu button hints ("SELECT (A) BACK (B)"), bottom right.
  prompt: { x: 416, y: 324, w: 224, h: 30 },
  // Mission banners, notifications ("Map updated") and full-screen messages.
  center: { x: 100, y: 96, w: 440, h: 150 },
  // Help and tutorial box, top left, clear of the compass.
  help: { x: 4, y: 4, w: 212, h: 100 },
});

function bandStats(data, y0, y1, x0 = 0, x1 = width, step = 2) {
  let sum = 0, max = 0, count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x += step) {
      const l = luma(data, x, y);
      sum += l;
      if (l > max) max = l;
      count++;
    }
  }
  return { mean: sum / count, max };
}

// Cheap per-frame screen class. "blurred" is a full-screen overlay (pause menu, Game menu, the
// controller-disconnected screen, a menu fading in); OCR of the frame tells which one.
export function sceneOf(data) {
  if (data?.length !== width * height * 3) throw Error('frame unavailable');
  const mid = bandStats(data, 60, 300, 0, width, 4);
  let gradient = 0, samples = 0;
  for (let y = 60; y < 300; y += 2) {
    for (let x = 200; x < 450; x += 2) {
      gradient += Math.abs(luma(data, x + 1, y) - luma(data, x - 1, y)) + Math.abs(luma(data, x, y + 1) - luma(data, x, y - 1));
      samples++;
    }
  }
  gradient /= samples;
  let leftSum = 0, leftSq = 0, leftCount = 0;
  for (let y = 40; y < 340; y += 4) {
    for (let x = 2; x < 170; x += 4) {
      const l = luma(data, x, y);
      leftSum += l; leftSq += l * l; leftCount++;
    }
  }
  const leftMean = leftSum / leftCount, leftSd = Math.sqrt(Math.max(0, leftSq / leftCount - leftMean * leftMean));
  const top = bandStats(data, 1, 14), bottom = bandStats(data, 352, 359);
  const metrics = { mean: Math.round(mid.mean), gradient: Math.round(gradient * 10) / 10 };
  if (mid.mean < 8 && gradient < 1.2) return { scene: 'black', ...metrics };
  // Cutscenes are letterboxed: pure black bars top and bottom (bottom may carry subtitle text).
  if (top.mean <= 2 && top.max <= 30 && bottom.mean <= 6 && mid.mean >= 10) return { scene: 'cutscene', ...metrics };
  // A dark room is as flat as a blurred menu, but menus hide the HUD: a compass on screen means gameplay.
  if ((gradient < 2.2 || (leftSd < 6 && leftMean > 25 && gradient < 9)) && !compassOf(data).visible) return { scene: 'blurred', ...metrics };
  return { scene: 'gameplay', ...metrics };
}

const hueOf = (r, g, b) => {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min;
  if (!chroma) return 0;
  const sector = max === r ? ((g - b) / chroma + 6) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  return sector * 60;
};
export function colorName(r, g, b) {
  const hue = hueOf(r, g, b);
  if (hue < 18 || hue >= 345) return 'red';
  if (hue < 40) return 'orange';
  if (hue < 70) return 'yellow';
  if (hue < 175) return 'green';
  if (hue < 250) return 'blue';
  if (hue < 290) return 'purple';
  return 'pink';
}

// The compass is a thin line across the top centre (rows 10..13, x ~224..416) with cardinal letters and
// coloured map icons just below it. Its centre (x 320) is the camera heading; on the calibration frame
// S, W and N sat 81 and 84.5 px apart, so one pixel is ~1.088 degrees and the strip spans ~±104 degrees.
// The line is translucent grey: brighter than a night sky, darker than a bright day sky, and it fades out
// while the player stands still. The heading dot at its centre (white, x 319..320, rows 11..12, with a dark
// outline) and the map icons stay, so either the line or the dot means the compass is up.
export const compassDegPerPx = 90 / 82.75;
function headingDot(data) {
  const mean = points => points.reduce((sum, [x, y]) => sum + luma(data, x, y), 0) / points.length;
  const dot = mean([[319, 11], [320, 11], [319, 12], [320, 12]]);
  const outline = Math.max(mean([[317, 11], [317, 12]]), mean([[322, 11], [322, 12]]), mean([[319, 9], [320, 9]]), mean([[319, 14], [320, 14]]));
  return dot >= 100 && dot - outline >= 50;
}
export function compassOf(data) {
  if (data?.length !== width * height * 3) throw Error('frame unavailable');
  let lineCols = 0, x0 = -1, x1 = -1;
  for (let x = 200; x < 440; x++) {
    const band = (luma(data, x, 10) + luma(data, x, 11) + luma(data, x, 12) + luma(data, x, 13)) / 4;
    const above = (luma(data, x, 6) + luma(data, x, 7)) / 2, below = (luma(data, x, 16) + luma(data, x, 17)) / 2;
    if (!((band - above >= 7 && band - below >= 7) || (above - band >= 7 && below - band >= 7))) continue;
    lineCols++;
    if (x0 < 0) x0 = x;
    x1 = x;
  }
  const line = lineCols >= 90 && x1 - x0 >= 150;
  if (!line && !headingDot(data)) return { visible: false, markers: [] };
  const columns = [];
  for (let x = line ? Math.max(200, x0 - 6) : 200; x <= (line ? Math.min(439, x1 + 6) : 439); x++) {
    let count = 0, r = 0, g = 0, b = 0;
    for (let y = 14; y < 28; y++) {
      const at = (y * width + x) * 3;
      const R = data[at], G = data[at + 1], B = data[at + 2];
      const max = Math.max(R, G, B);
      if (max - Math.min(R, G, B) < 45 || max < 80) continue;
      count++; r += R; g += G; b += B;
    }
    columns.push({ x, count, r, g, b });
  }
  const markers = [];
  let blob;
  const close = () => {
    if (!blob) return;
    const span = blob.x1 - blob.x0 + 1;
    if (blob.count >= 10 && span >= 3 && span <= 22) {
      const cx = blob.sx / blob.count;
      const bearing = Math.round((cx - 320) * compassDegPerPx);
      markers.push({ color: colorName(blob.r / blob.count, blob.g / blob.count, blob.b / blob.count),
        bearing_deg: bearing, edge: Math.abs(bearing) > 95 });
    }
    blob = undefined;
  };
  for (const column of columns) {
    if (column.count) {
      if (blob && column.x - blob.x1 > 2) close();
      blob ??= { x0: column.x, x1: column.x, count: 0, sx: 0, r: 0, g: 0, b: 0 };
      blob.x1 = column.x; blob.count += column.count; blob.sx += column.x * column.count;
      blob.r += column.r; blob.g += column.g; blob.b += column.b;
    }
  }
  close();
  return { visible: true, markers };
}

// The GPS route on the minimap (frame.minimap: the bottom-left 256x216 of the native 1280x720 frame). The
// minimap card spans x ~25..222, y ~86..197 of that strip, and the player arrow sits at (122, 172). The map
// turns with the camera, so a point's angle around the arrow is a bearing in the same frame as the compass
// (a pin clamped to the card edge agreed with the compass within ~7 degrees). The route is a pink or teal line about
// 4 px wide drawn from the road nearest the player toward the destination; the objective blip is a disc of
// the same colour, about 10 px across. Steering aims at the point routeLookahead px along the route from where
// it comes closest to the player, so a car on the road follows the bends and a car off it heads for the road.
const card = { x0: 27, x1: 220, y0: 88, y1: 195 };
const arrow = { x: 122, y: 172 };
// The card's outline, measured on real frames on foot and in a vehicle, by day and by night: x 21-22 and 221-222,
// y 85-86 and 196-197. The route is clipped to the card. Markers for places off the map are pinned on the
// outline, half outside it, so a route colour just outside the card means a marker there, and what lies under it
// inside the card is that marker's other half. In 10.9 minutes of a person driving (2026-11-19, 5,245 frames) the
// shop icons pinned under the player were read as a route behind the car on 274 frames.
const outline = { x0: 21, x1: 222, y0: 85, y1: 197 };
const markerHalo = 15, markerDepth = 16, markerSpread = 4;
// The white player arrow can point away from the camera axis during a turn.
const arrowSamples = [];
for (let y = -6; y <= 6; y++) for (let x = -6; x <= 6; x++) {
  if (x * x + y * y <= 37) arrowSamples.push({ x, y });
}
const arrowTemplates = Array.from({ length: 11 }, (_, i) => {
  const degrees = i * 10 - 50;
  const angle = degrees * Math.PI / 180;
  const sin = Math.sin(angle), cos = Math.cos(angle);
  const pixels = arrowSamples.map(({ x, y }) => {
    const across = x * cos + y * sin;
    const along = -x * sin + y * cos;
    const edge = Math.min(2.7 - along, (along + 6.4 - Math.abs(across) * 2.35) / 2.5);
    return Math.max(0, Math.min(1, 0.5 + edge / 2));
  });
  const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
  const norm = Math.hypot(...pixels.map(value => value - mean));
  return { degrees, weights: pixels.map(value => (value - mean) / norm) };
});

export function playerArrowHeading(strip) {
  const { width, height } = minimapStrip;
  if (strip?.length !== width * height * 3) return null;
  let best = 0.7, heading = null;
  for (const cy of [171, 172]) for (const cx of [121, 122]) {
    const pixels = arrowSamples.map(({ x, y }) => {
      const at = ((cy + y) * width + cx + x) * 3;
      return Math.max(0, Math.min(strip[at], strip[at + 1], strip[at + 2]) - 90);
    });
    // The dark outline still gives the arrow contrast when the white core is dimmed.
    if (Math.max(...pixels) < 38) continue;
    const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
    const norm = Math.hypot(...pixels.map(value => value - mean));
    for (const { degrees, weights } of arrowTemplates) {
      const score = weights.reduce((sum, value, i) => sum + value * pixels[i], 0) / norm;
      if (score > best) { best = score; heading = degrees; }
    }
  }
  return heading;
}

// Steering aims this far along the route. Against 1,189 frames of a person driving on a route (2026-11-19), the
// bearing to a point 44 to 56 px along predicted their steering over the next 0.75 s best (correlation 0.41-0.42,
// 0.37 at 32 px and 0.33 at 20 px).
const routeLookahead = 44;
const routePink = (r, g, b) => r > 150 && r - g > 60 && b - g > 15;
const routeTeal = (r, g, b) => {
  // In daylight the translucent map can dim the route to around RGB (50, 158, 132).
  const saturated = g >= 168 ? g - r >= 65 : g >= 145 && g - r >= 85;
  return saturated && b - r >= 42 && g - b >= 12 && g - b <= 65;
};
export function routeOf(strip, lookaheadPx = routeLookahead) {
  const { width: w, height: h } = minimapStrip;
  if (strip?.length !== w * h * 3) return null;
  const colourAt = (x, y) => {
    const at = (y * w + x) * 3;
    const [r, g, b] = [strip[at], strip[at + 1], strip[at + 2]];
    return routePink(r, g, b) ? 1 : routeTeal(r, g, b) ? 2 : 0;
  };
  const on = new Uint8Array(w * h);
  for (let y = card.y0; y <= card.y1; y++) for (let x = card.x0; x <= card.x1; x++) on[y * w + x] = colourAt(x, y);
  // Take the pinned markers out: where a route colour shows just outside the outline, clear that colour in the
  // card under it, markerDepth px deep and markerSpread px to either side.
  const clear = (colour, x0, x1, y0, y1) => {
    for (let y = Math.max(card.y0, y0); y <= Math.min(card.y1, y1); y++)
      for (let x = Math.max(card.x0, x0); x <= Math.min(card.x1, x1); x++) if (on[y * w + x] === colour) on[y * w + x] = 0;
  };
  for (const colour of [1, 2]) {
    for (let x = Math.max(0, outline.x0 - markerHalo); x <= Math.min(w - 1, outline.x1 + markerHalo); x++) {
      let above = 0, below = 0;
      for (let d = 2; d <= markerHalo; d++) {
        if (outline.y0 - d >= 0 && colourAt(x, outline.y0 - d) === colour) above++;
        if (outline.y1 + d < h && colourAt(x, outline.y1 + d) === colour) below++;
      }
      if (above >= 2) clear(colour, x - markerSpread, x + markerSpread, card.y0, outline.y0 + markerDepth);
      if (below >= 2) clear(colour, x - markerSpread, x + markerSpread, outline.y1 - markerDepth, card.y1);
    }
    for (let y = Math.max(0, outline.y0 - markerHalo); y <= Math.min(h - 1, outline.y1 + markerHalo); y++) {
      let left = 0, right = 0;
      for (let d = 2; d <= markerHalo; d++) {
        if (outline.x0 - d >= 0 && colourAt(outline.x0 - d, y) === colour) left++;
        if (outline.x1 + d < w && colourAt(outline.x1 + d, y) === colour) right++;
      }
      if (left >= 2) clear(colour, card.x0, outline.x0 + markerDepth, y - markerSpread, y + markerSpread);
      if (right >= 2) clear(colour, outline.x1 - markerDepth, card.x1, y - markerSpread, y + markerSpread);
    }
  }
  // Connected pieces of each route colour; a piece too small to be a line (the blip, a stray pixel) is not the route.
  const label = new Int32Array(w * h).fill(-1), pieces = [];
  const around = index => {
    const x = index % w, y = (index - x) / w, out = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if ((dx || dy) && nx >= card.x0 && nx <= card.x1 && ny >= card.y0 && ny <= card.y1 && on[ny * w + nx] === on[index]) out.push(ny * w + nx);
    }
    return out;
  };
  for (let start = 0; start < w * h; start++) {
    if (!on[start] || label[start] >= 0) continue;
    const members = [start];
    label[start] = pieces.length;
    for (let k = 0; k < members.length; k++) for (const next of around(members[k])) {
      if (label[next] < 0) { label[next] = pieces.length; members.push(next); }
    }
    const xs = members.map(m => m % w), ys = members.map(m => Math.floor(m / w));
    const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    // A marker pinned to the card's edge is clipped to a sliver 16-18 px long, 70 px or more from the player (live
    // 2026-12-05: the home icon read as a route at +102 degrees on a map with none). A route that short only counts
    // next to the player, where its last stretch runs.
    const near = Math.min(...members.map(m => Math.hypot(m % w - arrow.x, Math.floor(m / w) - arrow.y)));
    pieces.push({ members, line: members.length >= 25 && span >= 16 && members.length <= 11 * span && (span >= 30 || near <= 30) });
  }
  let nearest = -1, nearestDist = Infinity;
  for (const piece of pieces) if (piece.line) for (const m of piece.members) {
    const d = Math.hypot(m % w - arrow.x, Math.floor(m / w) - arrow.y);
    if (d < nearestDist) { nearestDist = d; nearest = m; }
  }
  if (nearest < 0 || nearestDist > 70) return null;
  // Walk the route from the nearest point; the far end is toward the destination. Aim routeLookahead along.
  const steps = new Map([[nearest, 0]]), parent = new Map(), queue = [nearest];
  let far = nearest;
  for (let k = 0; k < queue.length; k++) for (const next of around(queue[k])) {
    if (steps.has(next)) continue;
    steps.set(next, steps.get(queue[k]) + 1);
    parent.set(next, queue[k]);
    queue.push(next);
    if (steps.get(next) > steps.get(far)) far = next;
  }
  const lookahead = Math.max(8, lookaheadPx - Math.round(nearestDist * 0.75));
  let aim = far;
  while (steps.get(aim) > lookahead) aim = parent.get(aim);
  const ax = aim % w, ay = Math.floor(aim / w);
  return { bearing_deg: Math.round(Math.atan2(ax - arrow.x, arrow.y - ay) * 180 / Math.PI), off_route_px: Math.round(nearestDist) };
}

// The middle of the picture at a quarter of its size (160x54 block means of rows 72..287, clear of the compass,
// minimap and subtitles), for telling whether the camera panned between two frames.
const thumbW = 160, thumbY0 = 18, thumbH = 54;
export function thumbOf(data) {
  if (data?.length !== width * height * 3) throw Error('frame unavailable');
  const out = new Float32Array(thumbW * thumbH);
  for (let ty = 0; ty < thumbH; ty++) {
    for (let tx = 0; tx < thumbW; tx++) {
      let sum = 0;
      for (let yy = (thumbY0 + ty) * 4; yy < (thumbY0 + ty) * 4 + 4; yy += 2)
        for (let xx = tx * 4; xx < tx * 4 + 4; xx += 2) sum += luma(data, xx, yy);
      out[ty * thumbW + tx] = sum / 4;
    }
  }
  return out;
}

// How far the picture slid sideways from one thumb to the next, as a camera turn does: the shift (in 640-wide
// pixels, up to 160) whose overlap matches best. panned is true only when that shift clearly beats standing still
// and the picture changed at all: someone walking past, traffic or the player walking forward change the frame
// without one shift explaining it.
export function panOf(before, after, maxShift = 40) {
  if (!before || !after || before.length !== after.length) return { panned: false, shift_px: 0 };
  const diff = shift => {
    let sum = 0, count = 0;
    for (let ty = 0; ty < thumbH; ty++) {
      const row = ty * thumbW;
      for (let tx = Math.max(0, -shift); tx < Math.min(thumbW, thumbW - shift); tx++) {
        sum += Math.abs(after[row + tx] - before[row + tx + shift]);
        count++;
      }
    }
    return sum / count;
  };
  const still = diff(0);
  let best = 0, bestDiff = still;
  for (let shift = -maxShift; shift <= maxShift; shift++) {
    if (!shift) continue;
    const d = diff(shift);
    if (d < bestDiff) { best = shift; bestDiff = d; }
  }
  const panned = still >= 4 && Math.abs(best) >= 2 && bestDiff < 0.5 * still;
  return { panned, shift_px: best * 4, still: Math.round(still * 10) / 10, matched: Math.round(bestDiff * 10) / 10 };
}

// A compact grid of region means for change detection: OCR runs again only when this moves.
export function regionSignature(data, stride, { x, y, w, h }, cols = 16, rows = 4) {
  const out = new Float32Array(cols * rows);
  const cw = w / cols, ch = h / rows;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      let sum = 0, count = 0;
      for (let yy = Math.floor(y + row * ch); yy < Math.floor(y + (row + 1) * ch); yy += 2) {
        for (let xx = Math.floor(x + col * cw); xx < Math.floor(x + (col + 1) * cw); xx += 2) {
          const at = (yy * stride + xx) * 3;
          sum += 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2];
          count++;
        }
      }
      out[row * cols + col] = count ? sum / count : 0;
    }
  }
  return out;
}
export function signatureDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

const menuHint = /\b(SELECT|BACK|ACCEPT|CONFIRM|CANCEL|CONTINUE)\b/i;
const buttonNames = ['LT', 'RT', 'LB', 'RB', 'A', 'B', 'X', 'Y'];
const buttonMap = { LT: 'LeftTrigger', RT: 'RightTrigger', LB: 'LeftShoulder', RB: 'RightShoulder', A: 'A', B: 'B', X: 'X', Y: 'Y' };

// The bottom-right line is either a menu's button hints or a proximity prompt. A prompt's button glyph is a
// circle with letters; when OCR keeps those letters, the prompt names the button to press.
export function readPrompt(lines) {
  const text = lines.map(line => line.text).join(' ').trim();
  if (!text) return { menuHints: false, prompt: null };
  if (menuHint.test(text)) return { menuHints: true, prompt: null, hints: text };
  const tokens = text.split(/\s+/);
  const last = tokens.at(-1).replace(/[^A-Za-z]/g, '').toUpperCase();
  const button = buttonNames.includes(last) && tokens.length > 1 ? buttonMap[last] : null;
  const label = button ? tokens.slice(0, -1).join(' ') : text;
  // A label needs three letters; shorter readings ("at") are OCR fragments of the scene behind the strip.
  if ((label.match(/[a-z]/gi)?.length ?? 0) < 3) return { menuHints: false, prompt: null };
  return { menuHints: false, prompt: { text: label, button } };
}

const imperative = /^(go|get|drive|follow|find|take|pick|return|enter|leave|lose|wait|meet|head|reach|collect|use|buy|pay|talk|speak|steal|escape|chase|kill|destroy|park|deliver|bring|walk|run|climb|open|search|grab|hide|defend|protect|stop|catch|evade|board|fly|swim|exit|look|press|hold|aim|shoot|help|check|call|answer|equip|select|stay|keep|sneak)\b/i;
// Xbox system toasts ("buremba has started playing remotely.") land in the same strip as game text, and
// are read half faded too ("playing rer EAN").
const systemToast = /\b(started|stopped) playing\b|\bplaying re\w*\b|\bis now online\b|\bachievement unlocked\b|\bhas joined\b|\bhas left\b|\bbattery (is )?low\b|\bcontroller (re)?connected\b/i;
// After a while without input GTA cuts to an idle camera: the HUD hides, shots of the parked player cycle,
// some letterboxed like a cutscene, and a hint bar at the bottom right offers "PHOTO STUDIO (X) SE…". Read
// in the subtitle strip, that hint is the one sign of the idle camera. Any input ends it.
export const idleCameraHint = /\bphoto\s*stud/i;
// GTA shows dialogue and the current objective in the same bottom strip. An objective is one short instruction in
// sentence case ("Go to the store.", "Follow Vicki"); dialogue is anything else: a line that starts with a verb but
// runs on ("get it. I have one, too. Tommy.", "Go home, Jason."), the second line of wrapped dialogue (it starts
// lowercase: "bring heat"), a shout ("Stop resisting!"), a map or menu label in capitals ("OPEN BUCKME") and a button
// hint whose glyph was dropped ("Hold to interact with Moses"). A system toast or an OCR fragment ("AG)") is neither,
// so it is null.
const buttonHint = /^(press|hold|tap)\b(\s+\S+)?\s+to\b/i;
export function subtitleKind(text) {
  const trimmed = text.trim();
  if (systemToast.test(trimmed)) return null;
  const letters = trimmed.match(/[a-z]/gi) ?? [];
  if (letters.length < 3 && !/[a-z][.!?]$/i.test(trimmed)) return null;
  const oneClause = !/[.?!,;]\s+\S/.test(trimmed) && !/[?,!]$/.test(trimmed) && trimmed.split(/\s+/).length <= 10;
  const sentenceCase = /^[A-Z]/.test(trimmed) && letters.filter(c => c === c.toUpperCase()).length / letters.length < 0.6;
  return imperative.test(trimmed) && oneClause && sentenceCase && !buttonHint.test(trimmed) ? 'objective' : 'dialogue';
}

// Two OCR readings of the same line differ by a letter or two; a new line differs by much more.
export function similar(a, b) {
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, ''), y = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!x || !y) return x === y;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length) > 0.6;
  let previous = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++)
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    previous = row;
  }
  return previous[y.length] / Math.max(x.length, y.length) < 0.25;
}

// The strip's edges and the letterbox read as stray glyphs at the ends of a line ("7 Follow Moses", "Follow I").
const strayGlyph = /^(?:[^a-z0-9]+|[a-z0-9])$/i;
function withoutStrays(text) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  while (words.length && strayGlyph.test(words[0])) words.shift();
  while (words.length && strayGlyph.test(words.at(-1))) words.pop();
  return words.join(' ');
}
const wordsOf = text => text.toLowerCase().split(/\s+/).map(word => word.replace(/[^a-z0-9]/g, '')).filter(Boolean);
// True when `part` reads as the start of `whole`: the coloured name in an objective often drops out ("Follow" for
// "Follow Moses"), or is cut short ("Return to Mo").
function startOf(part, whole) {
  const a = wordsOf(part), b = wordsOf(whole);
  return a.length > 0 && a.length <= b.length && a.every((word, i) => i === a.length - 1 ? b[i].startsWith(word) : b[i] === word);
}

// Reads the subtitle strip line by line. The objective is the bottom line, below any dialogue. Live, the coloured
// name in it drops out of half the readings, and dialogue read with words missing looks like an instruction
// ("Call investment." for "Call it an investment."), so a new objective counts only once two readings in a row
// agree word for word, and a reading of part of the current objective changes nothing. Returns the dialogue lines,
// the objective when it changed (or a longer reading filled in a dropped word), and whether a candidate awaits a
// second reading.
export function createSubtitleReader() {
  let objective = null, pending = null;
  return {
    objective: () => objective,
    read(lines) {
      const ordered = lines.map(line => ({ ...line, text: line.text.trim() })).filter(line => line.text)
        .sort((a, b) => (a.top ?? 0) - (b.top ?? 0));
      const last = ordered.at(-1), above = ordered.at(-2);
      const candidate = last && withoutStrays(last.text);
      // A line under an unfinished line of dialogue continues it.
      const continues = above && above.text.split(/\s+/).length >= 3 && !/[.!?…"'’]$/.test(above.text);
      const current = Boolean(candidate && objective && (similar(candidate, objective) || startOf(candidate, objective)));
      const fresh = Boolean(candidate && !current && !continues && subtitleKind(candidate) === 'objective');
      const dialogue = (current || fresh ? ordered.slice(0, -1) : ordered)
        .filter(line => subtitleKind(line.text)).map(line => line.text).join(' ') || null;
      if (!fresh) {
        pending = null;
        return { dialogue, objective: null, pending: false };
      }
      const agrees = pending && similar(pending, candidate) && wordsOf(pending).length === wordsOf(candidate).length;
      if (!agrees) {
        pending = candidate;
        return { dialogue, objective: null, pending: true };
      }
      pending = null;
      const change = objective && startOf(objective, candidate) ? 'upgraded' : 'changed';
      objective = candidate;
      return { dialogue, objective: { text: candidate, change }, pending: false };
    },
  };
}

const banners = [
  ['mission_passed', /MISSION\s+PASSED|MISSION\s+COMPLETE/i],
  ['mission_failed', /MISSION\s+FAILED/i],
  ['wasted', /\bWASTED\b/i],
  ['busted', /\bBUSTED\b/i],
  ['controller_disconnected', /CONTROLLER\s+DISCONNECTED/i],
  ['map_updated', /MAP\s+UPDATED/i],
  ['loading', /^LOADING\b/i],
];
export function bannerOf(text) {
  for (const [type, pattern] of banners) if (pattern.test(text)) return type;
  return null;
}

// Pause menu (full-frame OCR): the left column lists Map, Game, Store, Help, Photo Studio, Settings; the
// right side names the chapter and the current mission ("CHAPTER 2" / "OVERNIGHT CHARGES") above the
// mission actions. The Game submenu lists Save/Load/New Game. Positions are in 2x-scaled pixels.
const pauseItems = ['Map', 'Game', 'Store', 'Help', 'Photo Studio', 'Settings'];
export function readMenu(lines) {
  const texts = lines.map(line => line.text);
  const all = texts.join('\n');
  if (/CONTROLLER\s+DISCONNECTED/i.test(all)) return { screen: 'disconnected', items: [] };
  const chapterAt = texts.findIndex(text => /^CHAPTER\s+\d+/i.test(text));
  const chapter = chapterAt >= 0 ? Number(/\d+/.exec(texts[chapterAt])[0]) : null;
  const mission = chapterAt >= 0 ? texts.slice(chapterAt + 1).find(text => /^[A-Z0-9 '&!?.,-]{3,}$/.test(text)) ?? null : null;
  const items = lines.filter(line => !menuHint.test(line.text) && !/^CHAPTER\s+\d+/i.test(line.text) && line.text !== mission)
    .map(line => line.text.replace(/^[^A-Za-z0-9]+\s*/, ''));
  const pause = pauseItems.filter(item => items.some(text => text.toLowerCase().endsWith(item.toLowerCase()))).length >= 3;
  const hints = menuHint.test(all);
  const screen = pause ? 'pause_menu' : hints || items.length ? 'menu' : 'blurred';
  return { screen, chapter, mission, items, title: !pause && items.length ? items[0] : null };
}

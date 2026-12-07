// Text readings of the GTA flight HUD from decoded frames: the waypoint bearing and drop-zone tint
// from the minimap of a 640x360 frame, and the altitude digits from a native-resolution strip.

export const altitudeStrip = Object.freeze({ width: 128, height: 28 });
// The bottom-left corner (a fifth of the width, the lowest 30% of the height) at native 1280x720: the
// minimap, the altitude box and the GPS turn card above the minimap.
export const minimapStrip = Object.freeze({ width: 256, height: 216 });
// Bottom-centre strip (70% width, 76%..97% height) at native 1280x720 scaled to full tile width: GTA
// subtitles (two-line ones start at ~76%) and bottom mission objectives, sharp even when the camera moves.
export const subtitleStrip = Object.freeze({ width: 640, height: 108 });
// Bottom-right strip (35% width, 90%..98.3% height) at native resolution: proximity prompts ("LINDA (LT)")
// and menu button hints, too small to read at 640x360.
export const promptStrip = Object.freeze({ width: 448, height: 60 });
const width = 640;
// The player marker sits here on the minimap; the minimap rotates with the camera, so a waypoint
// pin's angle around it is the bearing from the camera heading (positive: right).
const player = { x: 60, y: 337.5 };
const teal = (r, g, b) => g - r > 45 && b - r > 27 && g - b > 5;
const pink = (r, g, b) => r - g > 32 && b - g > 14 && r - b > 8;

export function radarWaypoint(data) {
  let pixels = 0, sumX = 0, sumY = 0;
  for (let y = 280; y < 359; y++) {
    for (let x = 0; x < 118; x++) {
      const at = (y * width + x) * 3;
      if (teal(data[at], data[at + 1], data[at + 2])) { pixels++; sumX += x; sumY += y; }
    }
  }
  if (pixels < 12 || pixels > 130) return null;
  const x = sumX / pixels, y = sumY / pixels;
  // A pin clamped to the minimap edge means the waypoint is beyond the minimap range.
  return { bearing: Math.round(Math.atan2(x - player.x, player.y - y) * 180 / Math.PI),
    edge: x <= 13 || x >= 104 || y <= 296 || y >= 352 };
}

// A drop zone shows as a pink disc inside the minimap well before the "land near the drop" objective.
export function radarZonePixels(data) {
  let pixels = 0;
  for (let y = 302; y < 350; y++) {
    for (let x = 22; x < 99; x++) {
      const at = (y * width + x) * 3;
      if (pink(data[at], data[at + 1], data[at + 2])) pixels++;
    }
  }
  return pixels;
}

const cellsX = 7, cellsY = 11;
// White HUD text over the teal minimap: the teal has a low red channel, the text does not.
const ink = (strip, x, y) => {
  const at = (y * altitudeStrip.width + x) * 3;
  return Math.min(strip[at], strip[at + 1], strip[at + 2]);
};

// Splits the altitude strip ("▲ 435 ft") into glyphs and describes each as a 7x11 grid of ink levels.
export function altitudeGlyphs(strip) {
  const { width: w, height: h } = altitudeStrip;
  if (strip?.length !== w * h * 3) return [];
  const on = (x, y) => ink(strip, x, y) > 150;
  const columns = [];
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = 0; y < h; y++) if (on(x, y)) count++;
    columns.push(count);
  }
  const glyphs = [];
  for (let x = 0; x <= w; x++) {
    if (x < w && columns[x]) {
      if (!glyphs.length || glyphs.at(-1).x1 !== undefined) glyphs.push({ x0: x });
    } else if (glyphs.length && glyphs.at(-1).x1 === undefined) glyphs.at(-1).x1 = x;
  }
  return glyphs.map(glyph => {
    let y0 = h, y1 = 0;
    for (let x = glyph.x0; x < glyph.x1; x++) {
      for (let y = 0; y < h; y++) if (on(x, y)) { y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
    }
    const gw = glyph.x1 - glyph.x0, gh = y1 - y0;
    let cells = '';
    for (let cy = 0; cy < cellsY; cy++) {
      for (let cx = 0; cx < cellsX; cx++) {
        const xa = glyph.x0 + Math.floor(cx * gw / cellsX), xb = Math.max(xa + 1, glyph.x0 + Math.floor((cx + 1) * gw / cellsX));
        const ya = y0 + Math.floor(cy * gh / cellsY), yb = Math.max(ya + 1, y0 + Math.floor((cy + 1) * gh / cellsY));
        let sum = 0, n = 0;
        for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { sum += Math.max(0, Math.min(1, (ink(strip, x, y) - 90) / 140)); n++; }
        cells += Math.round(15 * sum / n).toString(16);
      }
    }
    return { x: glyph.x0, w: gw, h: gh, cells };
  });
}

// Filled from live frames whose altitude was read off the review image (see XBOX-RECEIVER.md).
export const altitudeTemplates = [];

function distance(glyph, template) {
  let total = Math.abs(glyph.w - template.w) * 6 + Math.abs(glyph.h - template.h) * 6;
  for (let i = 0; i < glyph.cells.length; i++) {
    total += Math.abs(parseInt(glyph.cells[i], 16) - parseInt(template.cells[i], 16));
  }
  return total;
}

const maxGlyphDistance = 120;
// The number is the run of digit glyphs between the arrow and "ft". Any unmatched glyph or a gap
// wider than the digit spacing makes the reading unknown instead of guessed.
export function readAltitude(strip, templates = altitudeTemplates) {
  const glyphs = altitudeGlyphs(strip);
  if (!templates.length || glyphs.length < 3) return { value: null, glyphs };
  const labels = glyphs.map(glyph => {
    let best, bestDistance = Infinity;
    for (const template of templates) {
      const d = distance(glyph, template);
      if (d < bestDistance) { best = template; bestDistance = d; }
    }
    return bestDistance <= maxGlyphDistance ? best.label : null;
  });
  // The arrow first proves the strip holds the whole field, not digits cut off at its left edge.
  const first = 1;
  if (labels[0] !== 'arrow' || !/\d/.test(labels[first] ?? '')) return { value: null, glyphs };
  let end = first;
  while (end < labels.length && /\d/.test(labels[end] ?? '')) end++;
  if (end - first > 4 || labels[end] !== 'f') return { value: null, glyphs };
  for (let i = first + 1; i < end; i++) {
    if (glyphs[i].x - (glyphs[i - 1].x + glyphs[i - 1].w) > 3) return { value: null, glyphs };
  }
  return { value: Number(labels.slice(first, end).join('')), glyphs };
}

export function flightHud(frame) {
  if (frame?.format !== 'rgb24') return undefined;
  const waypoint = radarWaypoint(frame.data);
  const altitude = frame.altitude ? readAltitude(frame.altitude) : { value: null, glyphs: [] };
  return {
    altitude_ft: altitude.value,
    waypoint_bearing_deg: waypoint?.bearing ?? null,
    waypoint_beyond_radar: waypoint?.edge ?? null,
    drop_zone_px: radarZonePixels(frame.data),
    ...(altitude.value === null && altitude.glyphs.length ? { altitude_glyphs: altitude.glyphs } : {}),
  };
}

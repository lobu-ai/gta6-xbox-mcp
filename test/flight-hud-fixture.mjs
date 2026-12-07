import { altitudeGlyphs, altitudeStrip } from '../src/flight-hud.mjs';

// A stand-in HUD font: 5x9 glyphs, drawn at 1 px per cell into the native altitude strip.
const font = {
  arrow: ['..#..', '..#..', '.###.', '.###.', '#####', '#####', '.....', '.....', '.....'],
  0: ['.###.', '#...#', '#..##', '#.#.#', '#.#.#', '##..#', '#...#', '#...#', '.###.'],
  1: ['..#..', '.##..', '#.#..', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
  2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#....', '#....', '#####'],
  3: ['####.', '....#', '....#', '.###.', '....#', '....#', '....#', '#...#', '.###.'],
  4: ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.', '...#.', '...#.'],
  5: ['#####', '#....', '#....', '####.', '....#', '....#', '....#', '#...#', '.###.'],
  6: ['.###.', '#....', '#....', '####.', '#...#', '#...#', '#...#', '#...#', '.###.'],
  7: ['#####', '....#', '...#.', '...#.', '..#..', '..#..', '.#...', '.#...', '.#...'],
  8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '#...#', '#...#', '.###.'],
  9: ['.###.', '#...#', '#...#', '#...#', '.####', '....#', '....#', '....#', '.###.'],
  f: ['..##.', '.#...', '.#...', '####.', '.#...', '.#...', '.#...', '.#...', '.#...'],
  t: ['.#...', '.#...', '####.', '.#...', '.#...', '.#...', '.#...', '.#..#', '..##.'],
};

// text: glyph names; a number in the list is extra blank columns before the next glyph.
export function altitudeStripFor(items) {
  const strip = Buffer.alloc(altitudeStrip.width * altitudeStrip.height * 3);
  for (let i = 0; i < strip.length; i += 3) strip.set([70, 120, 129], i);
  let x = 6;
  for (const item of items) {
    if (typeof item === 'number') { x += item; continue; }
    const rows = font[item];
    rows.forEach((row, y) => [...row].forEach((cell, dx) => {
      if (cell === '#') strip.set([240, 240, 240], ((y + 9) * altitudeStrip.width + x + dx) * 3);
    }));
    x += rows[0].length + 2;
  }
  return strip;
}

export const altitudeItems = feet => ['arrow', 2, ...String(feet), 3, 'f', 't'];

export function syntheticTemplates() {
  const labels = ['arrow', ...'0123456789', 'f', 't'];
  return altitudeGlyphs(altitudeStripFor(labels)).map((glyph, index) => ({ label: labels[index], ...glyph }));
}

export function drawDisc(data, cx, cy, radius, rgb) {
  for (let y = cy - radius; y <= cy + radius; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) data.set(rgb, (y * 640 + x) * 3);
    }
  }
}

export const tealPin = [40, 190, 160];
export const zonePink = [230, 90, 160];

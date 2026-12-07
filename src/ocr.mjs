import { spawn } from 'node:child_process';

// Text reading for HUD regions. Game text is light on any background and often dim, so a region is turned
// into "luma minus its local mean" (bright strokes stand out, smooth backgrounds go flat), upscaled and
// inverted to dark-on-white for tesseract.

export function lumaRegion(rgb, width, { x, y, w, h }) {
  const out = new Float32Array(w * h);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const at = ((y + row) * width + x + col) * 3;
      out[row * w + col] = 0.299 * rgb[at] + 0.587 * rgb[at + 1] + 0.114 * rgb[at + 2];
    }
  }
  return out;
}

// Luma minus the mean of a (2r+1)^2 box around each pixel, from an integral image.
export function enhance(luma, w, h, r = 8) {
  const out = new Float32Array(w * h);
  const stride = w + 1;
  const sum = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let line = 0;
    for (let x = 0; x < w; x++) {
      line += luma[y * w + x];
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + line;
    }
  }
  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r), yb = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const xa = Math.max(0, x - r), xb = Math.min(w, x + r + 1);
      const mean = (sum[yb * stride + xb] - sum[ya * stride + xb] - sum[yb * stride + xa] + sum[ya * stride + xa]) /
        ((xb - xa) * (yb - ya));
      out[y * w + x] = luma[y * w + x] - mean;
    }
  }
  return out;
}

// Share of pixels that are bright strokes (well above their local mean), and how many of 16 column bands
// hold some: text spreads along a line, a single lamp or highlight does not.
export function inkOf(enhanced, w, h, threshold = 24) {
  const bands = new Uint16Array(16);
  let ink = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (enhanced[y * w + x] < threshold) continue;
      ink++;
      bands[Math.min(15, Math.floor(x * 16 / w))]++;
    }
  }
  return { share: ink / (w * h), bands: bands.filter(count => count >= 3).length };
}

// Bilinear upscale by `scale`, dark strokes on white, as a binary PGM for tesseract's stdin.
export function toPgm(enhanced, w, h, scale = 3, gain = 4) {
  const W = w * scale, H = h * scale;
  const header = Buffer.from(`P5\n${W} ${H}\n255\n`);
  const out = Buffer.alloc(header.length + W * H);
  header.copy(out);
  for (let y = 0; y < H; y++) {
    const sy = Math.min(h - 1.001, Math.max(0, (y + 0.5) / scale - 0.5));
    const y1 = Math.floor(sy), fy = sy - y1;
    for (let x = 0; x < W; x++) {
      const sx = Math.min(w - 1.001, Math.max(0, (x + 0.5) / scale - 0.5));
      const x1 = Math.floor(sx), fx = sx - x1;
      const a = y1 * w + x1, b = a + w;
      const value = (enhanced[a] * (1 - fx) + enhanced[a + 1] * fx) * (1 - fy) + (enhanced[b] * (1 - fx) + enhanced[b + 1] * fx) * fy;
      out[header.length + y * W + x] = Math.max(0, Math.min(255, 255 - value * gain));
    }
  }
  return out;
}

// Tesseract TSV (one row per word with a confidence) grouped into lines. Words under minConf are dropped
// (textures read as glyphs score far below real text), and so is a line whose kept words average under
// lineConf or carries fewer than two letters. "|" is read for "I". Positions are in the OCR image's pixels.
export function parseTsv(tsv, { minConf = 70, lineConf = 80 } = {}) {
  const lines = new Map();
  for (const row of String(tsv).split('\n')) {
    const cell = row.split('\t');
    if (cell.length < 12 || cell[0] !== '5') continue;
    const text = cell[11].trim().replace(/\|/g, 'I').replace(/[“”]/g, '"');
    const conf = Number(cell[10]);
    if (!text || conf < minConf || !/[A-Za-z0-9]/.test(text)) continue;
    const key = cell.slice(1, 5).join('.');
    const line = lines.get(key) ?? lines.set(key, { words: [], left: Number(cell[6]), top: Number(cell[7]),
      right: 0, bottom: 0 }).get(key);
    line.words.push({ text, conf });
    line.left = Math.min(line.left, Number(cell[6]));
    line.top = Math.min(line.top, Number(cell[7]));
    line.right = Math.max(line.right, Number(cell[6]) + Number(cell[8]));
    line.bottom = Math.max(line.bottom, Number(cell[7]) + Number(cell[9]));
  }
  const out = [];
  for (const { words, left, top, right, bottom } of lines.values()) {
    const text = words.map(word => word.text).join(' ');
    const conf = words.reduce((sum, word) => sum + word.conf, 0) / words.length;
    if (conf < lineConf || text.replace(/[^A-Za-z]/g, '').length < 2) continue;
    out.push({ text, conf: Math.round(conf), left, top, right, bottom });
  }
  return out.sort((a, b) => a.top - b.top || a.left - b.left);
}

// One tesseract at a time, single-threaded: it shares the receiver's CPU with the video decoder.
export function createOcr({ executable = 'tesseract', timeoutMs = 3000 } = {}) {
  let queue = Promise.resolve(), available = null, runs = 0, failures = 0, busyMs = 0;
  function run(pgm, psm, options) {
    return new Promise(resolve => {
      const started = performance.now();
      let child;
      try {
        child = spawn(executable, ['stdin', 'stdout', '--psm', String(psm), '-l', 'eng', 'tsv'], {
          stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(timeoutMs),
          env: { PATH: process.env.PATH || '/usr/bin:/bin', OMP_THREAD_LIMIT: '1', LANG: 'C' } });
      } catch {
        available = false;
        return resolve(null);
      }
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.stdin.on('error', () => {});
      child.once('error', error => {
        if (error.code === 'ENOENT') available = false;
        failures++;
        resolve(null);
      });
      child.once('close', status => {
        busyMs += performance.now() - started;
        runs++;
        if (status !== 0) { failures++; return resolve(null); }
        available = true;
        resolve(parseTsv(Buffer.concat(chunks).toString('utf8'), options));
      });
      child.stdin.end(pgm);
    });
  }
  return {
    // Resolves to text lines with confidences and positions, or null when tesseract is missing, failed or timed out.
    read(pgm, psm = 6, options = {}) {
      if (available === false) return Promise.resolve(null);
      const result = queue.then(() => run(pgm, psm, options));
      queue = result.catch(() => {});
      return result;
    },
    stats: () => ({ available, runs, failures, busy_ms: Math.round(busyMs) }),
  };
}

import { randomBytes } from 'node:crypto';
import { minimapStrip, subtitleStrip } from '../src/flight-hud.mjs';
import { AXES, BUTTONS, TRIGGERS } from '../src/guards.mjs';
import { compassDegPerPx } from '../src/hud.mjs';
import { createReceiver } from '../src/xbox-receiver.mjs';

// Decodes a 38-byte controller packet into its non-zero inputs.
export function readPacket(packet) {
  if (packet.length === 15) return { meta: true };
  const value = {};
  const mask = packet.readUInt16LE(16);
  BUTTONS.forEach((key, i) => { if (mask & (1 << (i + 1))) value[key] = 1; });
  AXES.forEach((key, i) => {
    const raw = packet.readInt16LE(18 + i * 2);
    if (raw) value[key] = Math.round(raw / 32767 * (i % 2 ? -1 : 1) * 100) / 100;
  });
  TRIGGERS.forEach((key, i) => {
    const raw = packet.readUInt16LE(26 + i * 2);
    if (raw) value[key] = Math.round(raw / 65535 * 100) / 100;
  });
  return value;
}

// A GTA VI minimap strip (frame.minimap): the green card with a pink GPS route through the given points
// (about 4 px wide, as on the console) and, when given, the objective blip of the same pink.
export function routeStrip(points, blip, color = [210, 110, 145]) {
  const { width: w, height: h } = minimapStrip;
  const strip = Buffer.alloc(w * h * 3, 40);
  const paint = (x, y, rgb) => { if (x >= 0 && x < w && y >= 0 && y < h) strip.set(rgb, (y * w + x) * 3); };
  for (let y = 86; y <= 197; y++) for (let x = 25; x <= 222; x++) paint(x, y, [100, 150, 110]);
  for (let i = 1; i < points.length; i++) {
    const [[x0, y0], [x1, y1]] = [points[i - 1], points[i]];
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    for (let k = 0; k <= n; k++) {
      const x = Math.round(x0 + (x1 - x0) * k / n), y = Math.round(y0 + (y1 - y0) * k / n);
      for (let dy = -2; dy <= 1; dy++) for (let dx = -2; dx <= 1; dx++) paint(x + dx, y + dy, color);
    }
  }
  if (blip) for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) if (dx * dx + dy * dy <= 25) paint(blip[0] + dx, blip[1] + dy, color);
  return strip;
}

// Draws a crisp rectangular land/satellite minimap card with textured streets in the bottom-left corner.
export function drawMinimapCard(buf) {
  for (let y = 290; y <= 350; y++) {
    for (let x = 16; x <= 106; x++) {
      const border = y <= 292 || y >= 348 || x <= 18 || x >= 104;
      const road = !border && ((x - y) % 14 === 0 || (x + y) % 17 === 0);
      const v = border ? 20 : road ? 145 : 70;
      const at = (y * 640 + x) * 3;
      buf[at] = v; buf[at + 1] = v; buf[at + 2] = v;
    }
  }
  return buf;
}

// Draws synthetic white high-contrast subtitle text strokes on a dark drop shadow inside the subtitle strip.
export function drawSubtitle(pattern, bg = 55) {
  const { width: w, height: h } = subtitleStrip;
  const buf = Buffer.alloc(w * h * 3, bg);
  for (const [x0, x1, y0] of pattern) {
    for (let y = y0 - 2; y <= y0 + 14; y++) {
      if (y < 0 || y >= h) continue;
      for (let x = Math.max(0, x0 - 2); x < Math.min(w, x1 + 2); x++) {
        const at = (y * w + x) * 3;
        buf[at] = 18; buf[at + 1] = 18; buf[at + 2] = 18;
      }
    }
    for (let y = y0; y < y0 + 12; y++) {
      if (y < 0 || y >= h || y % 4 >= 2) continue;
      for (let x = x0; x < x1; x++) {
        if ((x - x0) % 10 >= 7) continue;
        const at = (y * w + x) * 3;
        buf[at] = 242; buf[at + 1] = 242; buf[at + 2] = 242;
      }
    }
  }
  return buf;
}

export const scene = (level, withMinimap = false) => {
  const buf = Buffer.alloc(640 * 360 * 3, level);
  return withMinimap ? drawMinimapCard(buf) : buf;
};

// White strokes standing in for a line of text, inside a box of the 640x360 frame.
export function drawStrokes(buf, { x, y, w, h }) {
  for (let yy = y; yy < y + h; yy++) {
    if ((yy - y) % 4 >= 2) continue;
    for (let xx = x; xx < x + w; xx++) {
      if ((xx - x) % 9 >= 6) continue;
      const at = (yy * 640 + xx) * 3;
      buf[at] = 245; buf[at + 1] = 245; buf[at + 2] = 245;
    }
  }
  return buf;
}

const markerRgb = { yellow: [235, 205, 40], blue: [40, 120, 235], green: [60, 200, 90], pink: [235, 80, 170] };
// A third-person game in miniature: a textured street, a compass across the top with a coloured marker, a
// camera that turns with the right stick and a world that scrolls when the left stick pushes forward (unless
// blocked). Menu opens a blurred pause menu with text on it; B closes it. world.idle is GTA's idle camera: no
// HUD, a hint bar in the subtitle strip, letterboxed when world.letterbox; the first input only ends it
// (no input does with world.stuckIdle).
export function worldFrame(world) {
  const buf = Buffer.alloc(640 * 360 * 3);
  if (world.paused) {
    buf.fill(70);
    for (let i = 0; i < 6; i++) drawStrokes(buf, { x: 24, y: 70 + i * 28, w: 110, h: 12 });
    drawStrokes(buf, { x: 470, y: 70, w: 120, h: 12 });
    drawStrokes(buf, { x: 470, y: 100, w: 150, h: 14 });
    return buf;
  }
  const shift = world.heading * 4, depth = world.progress;
  for (let y = 0; y < 360; y++) {
    for (let x = 0; x < 640; x++) {
      const v = 90 + 45 * Math.sin((x + shift) / 19) * Math.cos((y + depth) / 13) + ((x * 31 + y * 17) % 9) * 3;
      const at = (y * 640 + x) * 3;
      buf[at] = buf[at + 1] = buf[at + 2] = v;
    }
  }
  if (world.idle) {
    if (world.letterbox) { buf.fill(0, 0, 640 * 40 * 3); buf.fill(0, 640 * 320 * 3); }
    drawStrokes(buf, { x: 380, y: 330, w: 150, h: 12 });
    return buf;
  }
  if (world.compass === false) return buf;
  for (let y = 10; y < 14; y++) buf.fill(235, (y * 640 + 224) * 3, (y * 640 + 417) * 3);
  // world.twin: a second marker of the same colour, that many degrees from the first (live: two pink shops).
  for (const bearing of world.twin == null ? [world.bearing] : [world.bearing, world.bearing + world.twin]) {
    if (!world.color || Math.abs(bearing) > 100) continue;
    const cx = Math.round(320 + bearing / compassDegPerPx);
    for (let y = 16; y < 26; y++) {
      for (let x = cx - 3; x < cx + 3; x++) buf.set(markerRgb[world.color], (y * 640 + x) * 3);
    }
  }
  if (world.prompt) drawStrokes(buf, { x: 500, y: 332, w: 120, h: 14 });
  return buf;
}

// Text the scripted OCR returns, by region. Regions are told apart by the size of the image tesseract gets.
const ocrRegions = { '896x120': 'prompt', '1344x180': 'prompt', '1280x216': 'subtitle', '1344x240': 'subtitle',
  '880x300': 'center', '636x300': 'help', '1280x720': 'screen' };
export function scriptedOcr() {
  const script = {};
  let runs = 0;
  return {
    script,
    read(pgm) {
      runs++;
      const [, w, h] = /^P5\n(\d+) (\d+)/.exec(pgm.subarray(0, 24).toString('latin1'));
      const lines = script[ocrRegions[w + 'x' + h]];
      return Promise.resolve((typeof lines === 'function' ? lines() : lines ?? [])
        .map((text, i) => ({ text, conf: 95, left: 10, top: 10 + i * 40, right: 300, bottom: 40 + i * 40 })));
    },
    stats: () => ({ available: true, runs, failures: 0, busy_ms: 0 }),
  };
}

// A decoded stream at ~12 frames a second, standing in for the WebRTC stream of a provisioned session.
export function fakeStream({ minimap = false, minimapOnScreen = minimap, subtitle = null, world = null } = {}) {
  const decoder = { frames: 0, latest: null };
  const packets = [], control = [];
  const corner = Buffer.alloc(minimapStrip.width * minimapStrip.height * 3, 200);
  let level = 95, mapShown = minimapOnScreen, subData = subtitle;
  let data = scene(level, mapShown), id = 0, healthy = true, closed = false, previousPad = {}, lastTick = performance.now();
  // The simulated world reacts to the controller state of the newest packet.
  const simulate = () => {
    const at = performance.now(), dt = (at - lastTick) / 1000;
    lastTick = at;
    const pad = packets.findLast(packet => !packet.meta) ?? {};
    if (world.idle && !world.stuckIdle && Object.keys(pad).some(key => key !== 'at')) {
      world.idle = false;
      previousPad = pad;
      return;
    }
    if (world.idle) { data = worldFrame(world); return; }
    if (pad.Menu && !previousPad.Menu && !world.paused) world.paused = true;
    else if (pad.B && !previousPad.B && world.paused) world.paused = false;
    previousPad = pad;
    if (!world.paused) {
      const yaw = (pad.RightThumbXAxis ?? 0) * world.yawRate * dt;
      world.heading += yaw;
      world.bearing -= yaw;
      const forward = -(pad.LeftThumbYAxis ?? 0);
      if (!world.blocked || forward < 0) world.progress += forward * 60 * dt;
    }
    data = worldFrame(world);
  };
  const update = () => {
    if (world) simulate();
    decoder.latest = {
      data, format: 'rgb24', id: ++id, readyMs: performance.now(),
      ...(world?.route ? { minimap: routeStrip(world.route) } : minimap ? { minimap: corner } : {}),
      ...(subData ? { subtitle: subData } : {}),
    };
    decoder.frames++;
  };
  update();
  let timer = setInterval(update, 80);
  const stream = {
    decoder, requestKeyframe() {}, healthy: () => healthy && !closed, metrics: () => ({ frames: decoder.frames }),
    input: { readyState: 'open', bufferedAmount: 0, send: packet => packets.push({ ...readPacket(packet), at: performance.now() }) },
    control: { readyState: 'open', send: value => control.push(JSON.parse(value)) },
    async close() { closed = true; clearInterval(timer); },
  };
  return {
    stream, packets, control,
    world,
    show(nextLevel) { level = nextLevel; data = scene(level, mapShown); },
    setMinimapVisible(visible) { mapShown = visible; data = scene(level, mapShown); },
    setSubtitle(nextSub) { subData = nextSub; },
    freeze() { clearInterval(timer); },
    resume() { update(); timer = setInterval(update, 80); },
    kill() { healthy = false; },
    closed: () => closed,
  };
}

// A receiver on a local port whose connect opens fake streams after connectMs. Each player has a token, and the
// fake sign-in (identify) names the player it belongs to; post calls as the first player, postAs as any.
export async function startReceiver(t, { connectMs = 0, minimap = false, minimapOnScreen = minimap, subtitle = null,
  world = null, connectError, connectDetails, identifyError, ...options } = {}) {
  const tokens = new Map();
  const tokenOf = player => {
    if (!tokens.has(player)) tokens.set(player, 'EwA' + randomBytes(48).toString('base64url'));
    return tokens.get(player);
  };
  const token = tokenOf('player');
  const streams = [], events = [], connected = [];
  const ocr = scriptedOcr();
  let connects = 0, identifies = 0;
  const receiver = createReceiver({
    connectWaitMs: 1000, report: event => events.push(event), makeOcr: () => ocr, perceptionTickMs: 100, takeCheckMs: 150, ...options,
    async identify(accessToken) {
      identifies++;
      if (identifyError) throw Object.assign(Error(identifyError.code), identifyError);
      const player = [...tokens].find(([, value]) => value === accessToken)?.[0];
      if (!player) throw Object.assign(Error('xbox_sign_in_failed'), { status: 401 });
      return { tenant: 'uhs-' + player, xsts: 'xsts-' + player, expiresAt: Date.now() + 3600_000 };
    },
    async connect({ identity, consoleName, onIdleWarning } = {}) {
      connects++;
      connected.push({ tenant: identity.tenant, xsts: identity.xsts, consoleName });
      await new Promise(resolve => setTimeout(resolve, connectMs));
      if (connectError) throw Object.assign(Error(connectError), connectDetails);
      const fake = fakeStream({ minimap, minimapOnScreen, subtitle,
        world: world && { bearing: 0, heading: 0, progress: 0, yawRate: 120, color: 'yellow', blocked: false, paused: false,
          prompt: false, ...world } });
      fake.idleWarning = onIdleWarning;
      fake.tenant = identity.tenant;
      streams.push(fake);
      return fake.stream;
    },
  });
  const url = await receiver.listen();
  t.after(() => receiver.close());
  const postRaw = async (player, op, body = {}, headers = {}) => {
    const response = await fetch(url + '/v2/xbox/' + op, { method: 'POST',
      headers: { authorization: 'Bearer ' + tokenOf(player), 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const controlKeys = new Map();
  const postAs = async (player, op, body = {}, headers = {}) => {
    const key = controlKeys.get(player);
    const result = await postRaw(player, op, key && !body.watch && op !== 'status' ? { control_key: key, ...body } : body, headers);
    if (result.body.control_key) controlKeys.set(player, result.body.control_key);
    if (result.status === 200 && (op === 'disconnect' || (op === 'control' && body.action === 'give')))
      controlKeys.delete(player);
    return result;
  };
  const post = (op, body, headers) => postAs('player', op, body, headers);
  return { url, token, tokenOf, receiver, streams, events, ocr, post, postAs, postRaw, connected,
    connects: () => connects, identifies: () => identifies };
}

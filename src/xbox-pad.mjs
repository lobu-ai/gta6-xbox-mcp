import { setTimeout as sleep } from 'node:timers/promises';
import { AXES, BUTTONS, TRIGGERS, fail, record, xboxPacket } from './guards.mjs';

// Nexus opens system menus and is reserved for the receiver’s opt-in Guide action.
export const padInputs = Object.freeze([...BUTTONS.filter(name => name !== 'Nexus'), ...TRIGGERS, ...AXES]);
const analog = new Set([...AXES, ...TRIGGERS]);
const pumpMs = 40;
export const maxHoldTtlMs = 10_000;

function inputValue(button, value) {
  if (!padInputs.includes(button)) throw fail(button === 'Nexus' ? 'the Xbox button is not allowed' : 'unknown button or axis');
  if (!Number.isFinite(value) || value > 1 || value < (AXES.includes(button) ? -1 : 0)) throw fail('value outside allowed range');
  if (!analog.has(button) && value !== 0 && value !== 1) throw fail('buttons take 0 or 1');
  return value;
}

export function flag(value, name, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw fail(name + ' must be boolean');
  return value;
}

export function validatePress(input) {
  record(input, ['epoch', 'button', 'value', 'duration_ms', 'image']);
  const { button, value = 1, duration_ms = 100 } = input;
  if (inputValue(button, value) === 0) throw fail('a press needs a non-zero value');
  if (!Number.isInteger(duration_ms) || duration_ms < 30 || duration_ms > 1000) throw fail('duration_ms must be 30..1000');
  return { button, value, duration_ms, image: flag(input.image, 'image') };
}

export function validateHold(input) {
  record(input, ['epoch', 'inputs', 'image']);
  if (!Array.isArray(input.inputs) || !input.inputs.length || input.inputs.length > 4) throw fail('inputs must be 1..4 holds');
  const holds = input.inputs.map(item => {
    record(item, ['button', 'value', 'ttl_ms', 'renew']);
    const { button, value, ttl_ms = 1200, renew } = item;
    inputValue(button, value);
    if (!Number.isInteger(ttl_ms) || ttl_ms < 50 || ttl_ms > maxHoldTtlMs) throw fail(`ttl_ms must be 50..${maxHoldTtlMs}`);
    if (renew !== undefined && typeof renew !== 'boolean') throw fail('renew must be boolean');
    // Sustained holds (>=1.5 s) auto-renew across looks and waits by default; brief nudges expire cleanly.
    return { button, value, ttl_ms, renew: renew ?? ttl_ms >= 1500 };
  });
  if (new Set(holds.map(hold => hold.button)).size !== holds.length) throw fail('duplicate buttons');
  return { holds, image: flag(input.image, 'image') };
}

export function validateRelease(input) {
  record(input, ['epoch', 'buttons']);
  if (input.buttons === undefined) return undefined;
  if (!Array.isArray(input.buttons) || !input.buttons.length || input.buttons.length > padInputs.length ||
      input.buttons.some(button => !padInputs.includes(button)) || new Set(input.buttons).size !== input.buttons.length)
    throw fail('buttons must list held buttons or axes');
  return input.buttons;
}

// One virtual controller on the stream's input channel. Every packet carries the whole controller state, so
// the pad resends the merged state of holds and the current press every 40 ms while anything is non-zero,
// then sends one neutral packet. Holds expire on their own; stale video releases everything at once.
export function createPad({ input, control, stale = () => false, report = () => {} }) {
  let sequence = 1, packets = 0, registered = false, pump, pressing, autoRelease, lastInputAt = -Infinity;
  const held = new Map();
  const send = value => {
    if (input.readyState !== 'open' || input.bufferedAmount > 16384) throw fail('controller input unavailable', 503);
    input.send(xboxPacket(sequence++, value));
    packets++;
  };
  const current = () => {
    if (pressing?.button === 'Nexus') return { Nexus: 1 };
    const value = {};
    for (const [button, hold] of held) value[button] = hold.value;
    if (pressing) value[pressing.button] = pressing.value;
    return value;
  };
  const stopPump = () => { clearInterval(pump); pump = undefined; };
  function tick() {
    const now = performance.now();
    for (const [button, hold] of held) if (hold.until <= now) held.delete(button);
    if ((held.size || pressing) && stale()) {
      held.clear();
      pressing = undefined;
      autoRelease = { reason: 'video stale', at: Date.now() };
      report({ stage: 'pad_auto_release', reason: 'video_stale' });
    }
    const value = current();
    if (Object.keys(value).length) lastInputAt = now;
    try {
      send(value);
    } catch (error) {
      held.clear();
      pressing = undefined;
      stopPump();
      throw error;
    }
    if (!Object.keys(value).length) stopPump();
  }
  const run = () => {
    tick();
    if (!pump && (held.size || pressing)) pump = setInterval(() => { try { tick(); } catch { /* reported by the next call */ } }, pumpMs);
  };
  const heldState = () => Object.fromEntries([...held].map(([button, hold]) =>
    [button, { value: hold.value, ttl_ms: Math.max(0, Math.round(hold.until - performance.now())), renew: hold.renew }]));
  return {
    async register() {
      if (control.readyState !== 'open' || input.readyState !== 'open') throw fail('controller input unavailable', 503);
      control.send(JSON.stringify({ message: 'gamepadChanged', gamepadIndex: 0, wasAdded: true }));
      registered = true;
      const meta = Buffer.alloc(15);
      meta.writeUInt16LE(8); meta.writeDoubleLE(performance.now(), 6); meta[14] = 1;
      input.send(meta);
      await sleep(80);
      send({});
    },
    // Tells the console someone is at the stream: one report with the right stick 2 % off centre, far inside any
    // game's deadzone, then what is held now (nothing, unless a hold runs). A report that changed nothing did not
    // stop the console's idle warning (live 2026-12-05).
    presence() {
      if (!registered) return false;
      const value = current();
      send({ ...value, RightThumbXAxis: value.RightThumbXAxis || 0.02 });
      send(value);
      return true;
    },
    async press({ button, value, duration_ms }) {
      if (pressing) throw fail('a press is in progress', 409);
      const mine = pressing = { button, value };
      autoRelease = undefined;
      run();
      await sleep(duration_ms);
      // A release or a stale-video stop during the press already ended it.
      const completed = pressing === mine;
      if (completed) {
        pressing = undefined;
        run();
      }
      return { pressed: button, value, duration_ms, completed };
    },
    // A hold replaces everything held: inputs it does not list are released.
    hold(holds) {
      held.clear();
      const now = performance.now();
      for (const { button, value, ttl_ms, renew } of holds) if (value !== 0)
        held.set(button, { value, ttl_ms, renew: Boolean(renew), until: now + ttl_ms });
      autoRelease = undefined;
      run();
      return heldState();
    },
    // Extends active renewable holds across turns so walking/driving stays continuous while video is healthy.
    renew() {
      if (!held.size || stale()) return [];
      const now = performance.now();
      const renewed = [];
      for (const [button, hold] of held) {
        if (hold.renew && hold.until > now) {
          hold.until = now + hold.ttl_ms;
          renewed.push(button);
        }
      }
      return renewed;
    },
    release(buttons) {
      const names = buttons ?? [...held.keys(), ...(pressing ? [pressing.button] : [])];
      for (const button of names) held.delete(button);
      if (!buttons || names.includes(pressing?.button)) pressing = undefined;
      run();
      return names;
    },
    busy: () => held.size > 0 || Boolean(pressing),
    // When a report last carried input, whoever ended it: a task, stop, an expired hold or a finished press.
    lastInputAt: () => lastInputAt,
    state() {
      return { registered, held: heldState(), pressing: pressing?.button ?? null, packets,
        auto_release: autoRelease ?? null };
    },
    // Releases everything and removes the virtual controller. Never throws: the stream may already be gone.
    close() {
      stopPump();
      held.clear();
      pressing = undefined;
      if (!registered) return 'not_registered';
      registered = false;
      try {
        send({});
        control.send(JSON.stringify({ message: 'gamepadChanged', gamepadIndex: 0, wasAdded: false }));
        return 'queued_to_peer';
      } catch { return 'unconfirmed'; }
    },
  };
}

import { setTimeout as sleep } from 'node:timers/promises';
import { change, signature } from './frame-history.mjs';
import { fail } from './guards.mjs';
import { playerArrowHeading } from './hud.mjs';

export const markerColors = Object.freeze(['yellow', 'blue', 'green', 'pink', 'purple', 'orange', 'red']);
export const goTargets = Object.freeze([...markerColors, 'forward']);
export const stopReasons = Object.freeze(['prompt', 'objective', 'subtitle', 'banner']);
export const menuActions = Object.freeze(['pause', 'resume', 'read_mission', 'read_screen']);
const footSpeed = { walk: 0.45, run: 1, sprint: 1 };
const driveThrottle = { walk: 0.35, run: 0.6, sprint: 0.85 };
const tickMs = 125;
// Walking moves the picture about a unit between 8 fps frames; standing against a wall leaves only idle
// animation, a fraction of that. Stuck is a mean frame-to-frame change under stuckMotion for stuckWindowMs.
const stuckWindowMs = 1500;
const stuckMotion = 0.25;
const triggers = new Set(['LeftTrigger', 'RightTrigger']);

const until = async (accept, timeoutMs, stepMs = 100) => {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (accept()) return true;
    if (performance.now() >= deadline) return false;
    await sleep(stepMs);
  }
};

// Picks the marker to steer for: the target colour, nearest to where it was last seen (or to straight ahead).
function pickMarker(markers, color, lastBearing) {
  const matches = markers.filter(marker => marker.color === color);
  if (!matches.length) return null;
  const ref = lastBearing ?? 0;
  return matches.reduce((best, marker) => Math.abs(marker.bearing_deg - ref) < Math.abs(best.bearing_deg - ref) ? marker : best);
}

// On foot the camera turns toward the target (right stick X) and the character walks where the camera faces
// (left stick forward). Gains stay low near the centre: video arrives ~0.3 s late, so a fast turn overshoots.
export function footInputs(bearing, pace) {
  const abs = Math.abs(bearing);
  const yaw = abs <= 5 ? 0 : Math.sign(bearing) * Math.min(0.85, 0.22 + abs / 120);
  const forward = abs > 55 ? 0 : footSpeed[pace] * (abs > 25 ? 0.6 : 1);
  return [{ button: 'RightThumbXAxis', value: yaw }, { button: 'LeftThumbYAxis', value: -forward }];
}

// In a vehicle the left stick steers and RT drives; sharp errors slow down. The steering is a person's: over 1,189
// frames of someone driving on a route (2026-11-19) their stick averaged 0.09 at 10 degrees, 0.2 at 20 and 0.3 to
// 0.4 from 30 to 50, about a hundredth per degree. Full lock at 40 degrees, as it was, steered 0.3 or more harder
// than they did on 29 % of those frames, with the picture a third of a second late.
export function driveInputs(bearing, pace, offRoute = 0) {
  const abs = Math.abs(bearing);
  const steer = abs <= 3 ? 0 : Math.sign(bearing) * Math.min(1, abs / 90);
  const turnLimit = Math.max(0.28, 1 - Math.max(0, abs - 20) / 105);
  const rejoinLimit = Math.max(0.5, 1 - Math.max(0, offRoute - 10) / 55);
  const throttle = driveThrottle[pace] * Math.min(turnLimit, rejoinLimit);
  return [{ button: 'LeftThumbXAxis', value: steer }, { button: 'RightTrigger', value: throttle }];
}

// The receiver's hands: closed-loop movement toward a compass marker, prompt interaction and menu macros.
// Every movement runs under a lease: it stops by itself when no call has arrived for leaseMs, when video goes
// stale, when the screen leaves gameplay, or on the events the caller asked to stop on.
// trace gets every tick's readings and inputs (the flight recorder keeps them; nothing is logged).
export function createAutopilot({ decoder, pad, perception, fresh, leaseAlive, report = () => {}, trace = () => {} }) {
  let task = null, taskCount = 0;

  const summary = current => current && {
    task: current.kind, target: current.target, pace: current.pace, mode: current.mode,
    status: current.status, reason: current.reason ?? null,
    elapsed_s: Math.round(((current.endedAt ?? performance.now()) - current.started) / 100) / 10,
    bearing_deg: current.bearing ?? null, steering: current.steering ?? null, recoveries: current.recoveries,
  };

  function finish(current, status, reason) {
    if (current.endedAt) return;
    current.status = status;
    current.reason = reason;
    current.endedAt = performance.now();
    current.abort.abort();
    try { pad.release(); } catch { /* the stream may be gone */ }
    perception.note('task_finished', { text: `${current.kind} ${current.target}: ${status}${reason ? ' (' + reason + ')' : ''}` });
    report({ stage: 'task_end', kind: current.kind, status, reason });
    // In a vehicle, letting go is not a safe stop: the car coasts. Pause the game when nobody is steering.
    if (current.mode === 'vehicle' && reason === 'lease_expired' && perception.scene() === 'gameplay' && fresh())
      pad.press({ button: 'Menu', value: 1, duration_ms: 100 }).catch(() => {});
  }

  async function runGo(current) {
    const { signal } = current.abort;
    const motion = [];
    let lastSig = null, lastFrameId = 0, seenAt = 0, lastBearing = null, recovering = false, sprintSent = false, sideways = 1;
    let routeAt = -Infinity;
    const send = (inputs, ttl = 400) => pad.hold(inputs.filter(input => input.value !== 0)
      .map(input => ({ ...input, ttl_ms: ttl, renew: false })));
    try {
      while (!signal.aborted) {
        const at = performance.now();
        if (at - current.started > current.maxMs) return finish(current, 'stopped', 'max_time');
        if (!leaseAlive()) return finish(current, 'stopped', 'lease_expired');
        if (!fresh()) return finish(current, 'stopped', 'video_stale');
        const scene = perception.scene();
        if (scene !== 'gameplay') return finish(current, 'stopped', scene === 'cutscene' ? 'cutscene' : 'screen_' + scene);
        for (const event of perception.eventsSince(current.cursor)) {
          current.cursor = event.id;
          const reason = { prompt_shown: 'prompt', objective_changed: 'objective', subtitle: 'subtitle',
            mission_passed: 'banner', mission_failed: 'banner', wasted: 'banner', busted: 'banner' }[event.type];
          if (reason === 'banner') return finish(current, 'arrived', event.type);
          if (reason && current.stopOn.includes(reason)) return finish(current, 'arrived', reason + ': ' + (event.text ?? ''));
        }
        let bearing = 0, offRoute = 0;
        const read = { marker_deg: null, route_deg: null, off_route_px: null, heading_deg: null };
        if (current.target !== 'forward') {
          const compass = perception.compassNow();
          const marker = pickMarker(compass.markers, current.target, lastBearing);
          if (marker) { lastBearing = marker.bearing_deg; seenAt = at; read.marker_deg = marker.bearing_deg; }
          // A vehicle needs the GPS road geometry. The compass points directly at the destination.
          const route = current.mode === 'vehicle' ? perception.routeNow() : null;
          if (route) routeAt = at;
          const steering = current.mode === 'vehicle' ? (route ? 'route' : null) : 'compass';
          // Live, a pickup lost the GPS line, steered at the marker and left the road; the switch shows when and why.
          if (current.mode === 'vehicle' && current.steering && steering !== current.steering)
            report({ stage: 'steering', to: steering, marker_deg: marker?.bearing_deg ?? null,
              route_deg: route?.bearing_deg ?? null, off_route_px: route?.off_route_px ?? null });
          current.steering = steering;
          if (route) {
            // Convert the map bearing to vehicle-relative steering when the forward-facing arrow is readable.
            read.route_deg = route.bearing_deg;
            read.off_route_px = route.off_route_px;
            read.heading_deg = playerArrowHeading(decoder.latest?.minimap);
            const heading = read.heading_deg ?? 0;
            bearing = ((route.bearing_deg - heading + 540) % 360) - 180;
            offRoute = route.off_route_px;
          }
          else if (current.mode === 'vehicle') {
            const hadRoute = Number.isFinite(routeAt);
            if (at - (hadRoute ? routeAt : current.started) > (hadRoute ? 1500 : 3000))
              return finish(current, 'stopped', hadRoute ? 'route_lost' : 'route_not_found');
            bearing = null;
          } else if (marker) bearing = marker.bearing_deg;
          else if (lastBearing !== null && at - seenAt < 2500) bearing = null;
          else if (lastBearing !== null)
            return finish(current, 'stopped', Math.abs(lastBearing) < 30 ? 'target_gone_ahead' : 'target_lost');
          else if (at - current.started > 3000) return finish(current, 'stopped', 'target_not_found');
          // The compass fades when the character stands still; a slow step forward brings it back.
          else bearing = compass.visible ? null : 0;
        }
        current.bearing = bearing;
        let sent = [];
        if (bearing === null) { send([]); current.status = 'searching'; }
        else {
          if (current.mode === 'on_foot' && current.pace === 'sprint' && !sprintSent && Math.abs(bearing) < 25) {
            sprintSent = true;
            pad.press({ button: 'LeftThumb', value: 1, duration_ms: 80 }).catch(() => {});
          }
          const inputs = current.mode === 'vehicle' ? driveInputs(bearing, current.pace, offRoute) : footInputs(bearing, current.pace);
          send(inputs);
          sent = inputs;
          current.status = inputs.some(input => /LeftThumbY|RightTrigger/.test(input.button) && input.value) ? 'moving' : 'turning';
        }
        trace({ stage: 'tick', task: current.id, mode: current.mode, target: current.target, status: current.status, bearing, ...read,
          inputs: Object.fromEntries(sent.filter(input => input.value !== 0).map(input => [input.button, Math.round(input.value * 100) / 100])) });
        // Stuck: we push forward but the picture barely moves for 1.5 s. Back off, side-step, retry.
        const frame = decoder.latest;
        if (current.status === 'moving' && !recovering && frame?.data?.length === 640 * 360 * 3) {
          if (frame.id !== lastFrameId) {
            lastFrameId = frame.id;
            const sig = signature(frame.data);
            if (lastSig) motion.push({ at, change: change(lastSig, sig) });
            lastSig = sig;
          }
          while (motion.length && at - motion[0].at > stuckWindowMs) motion.shift();
          const mean = motion.reduce((sum, step) => sum + step.change, 0) / (motion.length || 1);
          if (motion.length >= 3 && at - motion[0].at >= stuckWindowMs - 400 && mean < stuckMotion) {
            current.recoveries++;
            motion.length = 0;
            lastSig = null;
            if (current.recoveries > 3) return finish(current, 'stuck', 'no progress after 3 recoveries');
            recovering = true;
            trace({ stage: 'recovery', task: current.id, mode: current.mode, recoveries: current.recoveries, motion: Math.round(mean * 100) / 100 });
            current.status = 'recovering';
            sideways = -sideways;
            if (current.mode === 'vehicle') {
              send([{ button: 'LeftTrigger', value: 0.8 }, { button: 'LeftThumbXAxis', value: -sideways }], 1400);
              await sleep(1200, undefined, { signal });
            } else {
              send([{ button: 'LeftThumbYAxis', value: 1 }], 800);
              await sleep(600, undefined, { signal });
              send([{ button: 'LeftThumbXAxis', value: sideways }], 900);
              await sleep(700, undefined, { signal });
            }
            recovering = false;
            continue;
          }
        } else if (current.status !== 'moving') { motion.length = 0; lastSig = null; }
        await sleep(tickMs, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) finish(current, 'failed', error.message?.slice(0, 80) ?? 'error');
    } finally {
      if (!current.endedAt) finish(current, 'stopped', 'cancelled');
    }
  }

  function stop(reason = 'stopped') {
    const current = task;
    if (current && !current.endedAt) finish(current, 'stopped', reason);
    return summary(current);
  }

  // GTA's idle camera hides the HUD and swallows the first input. A small camera nudge ends it; resolves
  // true once the HUD is back.
  async function wake() {
    if (!perception.idle()) return true;
    await pad.press({ button: 'RightThumbXAxis', value: 0.3, duration_ms: 150 });
    return until(() => !perception.idle(), 2500);
  }

  return {
    status: () => summary(task),
    active: () => Boolean(task && !task.endedAt),
    stop,
    wake,
    // Starts moving toward a compass marker (or straight ahead) and returns the running task.
    go({ target, pace = 'run', mode = 'on_foot', stop_on = ['prompt', 'objective'], max_s = 30 }) {
      stop('replaced');
      const current = task = {
        id: ++taskCount, kind: 'go', target, pace, mode, stopOn: stop_on, maxMs: max_s * 1000,
        started: performance.now(), status: 'starting', recoveries: 0, cursor: perception.lastEventId(),
        abort: new AbortController(),
      };
      report({ stage: 'task_start', kind: 'go', target, pace, mode, max_s });
      current.done = runGo(current);
      return current;
    },
    // Resolves when the task ends or after waitMs, whichever comes first.
    async settle(current, waitMs) {
      await Promise.race([current.done, sleep(waitMs, undefined, { ref: false })]);
      return summary(current);
    },
    // Presses the button the visible prompt names (or the one given), then waits briefly for the result.
    async interact({ button, hold_ms, expect }) {
      stop('interact');
      const prompt = perception.prompt();
      if (expect !== undefined && !(prompt && prompt.text.toLowerCase().includes(expect.toLowerCase())))
        throw fail(prompt ? `the prompt says "${prompt.text}", not "${expect}"` : `no prompt on screen (expected "${expect}")`, 409);
      const chosen = button ?? prompt?.button;
      if (!chosen) throw fail(prompt ? `the prompt "${prompt.text}" shows a button I could not read; pass button`
        : 'no prompt on screen; pass button to press anyway', 409);
      const duration = hold_ms ?? (triggers.has(chosen) ? 1200 : 150);
      const cursor = perception.lastEventId();
      const result = await pad.press({ button: chosen, value: 1, duration_ms: duration });
      await perception.waitFor(event => event.id > cursor && event.type !== 'task_finished', 1500);
      return { pressed: chosen, held_ms: duration, completed: result.completed, prompt: prompt?.text ?? null };
    },
    async menu({ action }, checkControl = () => {}) {
      if (action === 'read_screen') {
        const lines = await perception.readScreen();
        if (lines === null) throw fail('text reading is unavailable on this receiver; use look', 409);
        return { action, lines };
      }
      const onPause = () => perception.scene() === 'blurred' && perception.menu()?.screen === 'pause_menu';
      const pause = async () => {
        await wake();
        // Two presses at most: if the menu did open unseen, the second closes it again, so a failure never
        // leaves the game paused behind the caller's back.
        for (let attempt = 0; attempt < 2; attempt++) {
          if (onPause()) return true;
          const scene = perception.scene();
          // A menu is up and its text is still being read.
          if (scene === 'blurred') return until(onPause, 3000);
          if (scene !== 'gameplay') throw fail(`the screen is ${perception.snapshot().screen}; pause works from gameplay`, 409);
          checkControl();
          stop('menu');
          await pad.press({ button: 'Menu', value: 1, duration_ms: 100 });
          // Still plain gameplay after this long means the press was swallowed (the idle camera, a camera
          // cut): press once more. A blurred screen means the menu is coming; the next round waits for it.
          await until(() => perception.scene() !== 'gameplay', 2500);
        }
        return perception.scene() === 'blurred' && until(onPause, 3000);
      };
      const resume = async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
          if (perception.scene() === 'gameplay') return true;
          if (perception.scene() !== 'blurred') throw fail(`the screen is ${perception.snapshot().screen}; resume works from a menu`, 409);
          checkControl();
          await pad.press({ button: 'B', value: 1, duration_ms: 100 });
          if (await until(() => perception.scene() === 'gameplay', 1800)) return true;
        }
        return perception.scene() === 'gameplay';
      };
      if (action === 'pause') {
        if (!await pause()) throw fail(`the pause menu did not appear (the screen is ${perception.snapshot().screen})`, 409);
        const { chapter, mission, items } = perception.menu();
        return { action, paused: true, chapter, mission, items };
      }
      if (action === 'resume') {
        if (!await resume()) throw fail(`the game did not return to gameplay (the screen is ${perception.snapshot().screen})`, 409);
        return { action, resumed: true };
      }
      if (action === 'read_mission') {
        await wake();
        const wasPlaying = perception.scene() === 'gameplay';
        if (!await pause()) throw fail(`the pause menu did not appear (the screen is ${perception.snapshot().screen})`, 409);
        await perception.readScreen();
        // The settled reading, not the last one: a menu fading in can drop a word of the name.
        const { chapter, name: mission } = perception.snapshot().mission ?? {};
        const resumed = wasPlaying ? await resume() : false;
        if (!mission) throw fail('the pause menu shows no current mission', 404);
        return { action, chapter, mission, resumed };
      }
      throw fail('unknown menu action');
    },
  };
}

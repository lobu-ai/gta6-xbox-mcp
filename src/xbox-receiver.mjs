import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createAutopilot, goTargets, menuActions, stopReasons } from './autopilot.mjs';
import { change, signature } from './frame-history.mjs';
import { fail, record } from './guards.mjs';
import { createOcr } from './ocr.mjs';
import { createPerception } from './perception.mjs';
import { createLook, maxFrameAgeMs } from './xbox-look.mjs';
import { createPad, flag, padInputs, validateHold, validatePress, validateRelease } from './xbox-pad.mjs';

// Why a connection attempt failed, in words an agent can pass on to the person at the console.
const reasons = {
  xbox_sign_in_failed: 'Xbox sign-in failed. Reconnect your Microsoft account in Lobu.',
  xsts_denied: 'Xbox Live refused this account.',
  console_list_failed: 'Xbox Home did not list the consoles.',
  no_console: 'This Xbox account has no console set up for remote play. On the Xbox, turn on Settings > Devices & connections > Remote features.',
  console_not_found: 'No console with the chosen name is on this Xbox account. Set the console option of the Lobu connection to one of the names listed, or clear it.',
  console_choice: 'More than one console is on. Set the console option of the Lobu connection to the one to play on.',
  console_off: 'The Xbox is off or asleep. Turn it on; the receiver never wakes it.',
  console_busy: 'Another remote play client is streaming from the Xbox. Close it first.',
  active_sessions_unavailable: 'Xbox Home did not say whether another client is streaming.',
  region_unexpected: 'Xbox Home answered from an unexpected region.',
  session_create_failed: 'Xbox Home refused to start a stream.',
  session_failed: 'The Xbox stream failed to start.',
  no_public_candidate: 'The Xbox offered no address reachable from the internet. Check that its network allows remote play (Settings > General > Network settings: NAT type Open or Moderate).',
  relay_unavailable: 'The receiver could not get a relay address for the stream. That is on the receiver side, not your network or console: try again in a minute.',
  deadline: 'The Xbox stream did not start in time. A strict NAT on the console network can block it; NAT type Open or Moderate works best.',
};
const explain = ({ code, consoles }) => (reasons[code] ?? 'The Xbox stream could not start (' + code + ').') +
  (consoles?.length ? ' Consoles: ' + consoles.join(', ') + '.' : '');
const operations = ['status', 'state', 'look', 'wait', 'control', 'go', 'interact', 'menu', 'stop', 'press', 'guide', 'hold', 'release', 'disconnect'];
const route = new RegExp('^/v2/xbox/(' + operations.join('|') + ')$');
const legacyRoute = /^\/v1\/xbox\/[a-z]+$/;
const maxWaitMs = 14_000;
const viewerPath = '/internal/xbox/live.mjpeg';
const viewerIntervalMs = 333;
const viewerLifetimeMs = 60_000;
const maxViewersPerAccount = 2;
const banners = new Set(['mission_passed', 'mission_failed', 'wasted', 'busted']);
// What wait can wait for. Each names the events that end the wait; "change" is any visible change.
const waitKinds = {
  event: () => true,
  task_end: event => event.type === 'task_finished',
  subtitle: event => event.type === 'subtitle' || event.type === 'objective_changed',
  objective: event => event.type === 'objective_changed',
  prompt: event => event.type === 'prompt_shown',
  cutscene_end: event => event.type === 'cutscene_ended',
  gameplay: event => event.type === 'screen_changed' && event.to === 'gameplay',
  menu: event => event.type === 'menu_opened' || event.type === 'controller_disconnected',
  banner: event => banners.has(event.type),
  change: () => false,
};
export const waitFor = Object.freeze(Object.keys(waitKinds));
const goPaces = ['walk', 'run', 'sprint'], goModes = ['on_foot', 'vehicle'];

const oneOf = (value, allowed, name, fallback) => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!allowed.includes(value)) throw fail(`${name} must be one of ${allowed.join(', ')}`);
  return value;
};
const integer = (value, name, min, max, fallback) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw fail(`${name} must be ${min}..${max}`);
  return value;
};
const list = (value, allowed, name) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > allowed.length || new Set(value).size !== value.length ||
      value.some(item => !allowed.includes(item))) throw fail(`${name} must list some of ${allowed.join(', ')}`);
  return value;
};
const signed = degrees => (degrees > 0 ? '+' : '') + degrees;

// One line an agent (or a voice model) can read aloud: where we are and what is going on.
export function summarize(snap, task) {
  const parts = [`screen: ${snap.screen} for ${snap.screen_s}s`];
  if (snap.menu?.mission) parts.push(`mission on menu: ${snap.menu.mission}`);
  else if (snap.mission) parts.push(`mission: ${snap.mission.name}`);
  if (snap.objective) parts.push(`objective: "${snap.objective.text}" (${Math.round(snap.objective.age_s)}s ago)`);
  if (snap.prompt) parts.push(`prompt: "${snap.prompt.text}"${snap.prompt.button ? ' [' + snap.prompt.button + ']' : ''}`);
  const line = snap.subtitles.at(-1);
  if (line && line.kind !== 'objective') parts.push(`last line: "${line.text}" (${Math.round(line.age_s)}s ago)`);
  if (snap.help) parts.push(`help: "${snap.help.slice(0, 120)}"`);
  if (snap.compass) parts.push(!snap.compass.visible ? 'compass: hidden'
    : snap.compass.markers.length ? 'compass: ' + snap.compass.markers.map(marker => `${marker.color} ${signed(marker.bearing_deg)}°`).join(', ')
      : 'compass: no markers');
  if (snap.route) parts.push(`GPS route: ${signed(snap.route.bearing_deg)}°`);
  if (task) parts.push(`task: ${task.task} ${task.target} ${task.status}${task.steering === 'route' ? ' along the GPS route' : ''}` +
    `${task.reason ? ' (' + task.reason + ')' : ''} after ${task.elapsed_s}s`);
  return parts.join('; ');
}

const running = new Set(['starting', 'moving', 'turning', 'searching', 'recovering']);
const fixed = {
  cutscene: ['wait', { for: ['cutscene_end'] }, 'a cutscene is playing; its lines arrive as subtitle events'],
  black: ['wait', { for: ['gameplay'] }, 'the screen is black, probably loading'],
  pause_menu: ['menu', { action: 'resume' }, 'the game is paused; resume once you know what to do next'],
  disconnected: ['press', { button: 'A' }, 'the game lost the controller; A reconnects the virtual one'],
  idle_camera: ['press', { button: 'RightThumbXAxis', value: 0.3, duration_ms: 150 },
    'the game cut to its idle camera after a while without input; a small camera nudge brings the HUD back (go, interact and menu also do it themselves)'],
};

// The call that moves the game forward from here. Every connected reply carries it, so an agent always has a next
// step and never needs to end its turn while there is something left to do. It is a default: why says when to
// choose otherwise. control: who has the controller (none, agent or person); ended: this reply is the first to report the
// task's end; interacted: a prompt was just used, so one still on screen may be stale.
export function nextStep(snap, task, { epoch, control = 'agent', ended = false, missionAsked = false, interacted = false }) {
  const step = (call, input, why) => ({ call, input: { epoch, ...input }, why });
  if (control === 'person') return step('state', { watch: true }, 'the person is playing with their controller, so inputs are refused; tell them, watch and coach, and take control only after they put the controller down and ask you to play');
  if (control === 'none') return step('control', { action: 'take' }, 'you do not have the controller yet; take it once the person wants you to play (it is refused while they are playing)');
  if (task && running.has(task.status)) return step('wait', {}, `go is ${task.status}; wait keeps it steering and answers when it ends`);
  if (fixed[snap.screen]) return step(...fixed[snap.screen]);
  if (snap.screen !== 'gameplay') return step('look', {}, `the screen is ${snap.screen}; look, then press A or B to get back to gameplay`);
  if (snap.prompt) return interacted ? step('wait', { timeout_ms: 3000 }, 'you just used the prompt; give the game a moment before trying again')
    : step('interact', { expect: snap.prompt.text }, `"${snap.prompt.text}" is on screen; use it if it serves the objective`);
  if (task?.reason === 'stopped_by_agent') return step('wait', {}, 'you stopped the task; call go when it is time to move again');
  if (ended && task.status === 'stuck' && task.mode !== 'vehicle' && snap.route)
    return step('go', { target: task.target, mode: 'vehicle' }, 'go made no progress on foot and a GPS route is on the minimap, which the game draws while driving: if you are in a vehicle, go again with mode vehicle; otherwise look');
  if (ended && task.status === 'stuck')
    return step('look', {}, 'go made no progress after three recoveries; look and pick another way: another marker, a waypoint, or short holds around the obstacle');
  if (ended && /^route_(not_found|lost)$/.test(task.reason))
    return step('look', {}, 'vehicle go needs a visible GPS route; verify the minimap before driving again');
  if (ended && /^target_(gone_ahead|lost)$/.test(task.reason))
    return step('look', {}, 'the marker left the compass, so it was probably reached or passed; look to see where you are');
  if (!snap.mission && !missionAsked) return step('menu', { action: 'read_mission' }, 'the mission is unknown; this pauses, reads it and resumes');
  const markers = snap.compass?.markers ?? [];
  const marker = markers.find(m => m.color === task?.target) ?? markers.find(m => m.color === 'yellow') ?? markers[0];
  const driving = task?.mode === 'vehicle';
  const mode = driving ? { mode: 'vehicle' } : {};
  const toward = snap.objective ? ` for "${snap.objective.text}"` : '';
  const way = driving && snap.route ? `, along the GPS route (${signed(snap.route.bearing_deg)}°)` : '';
  const inCar = !driving && snap.route ? '; a GPS route is on the minimap: if you are in a vehicle, add mode vehicle' : '';
  if (marker) return step('go', { target: marker.color, ...mode }, `head for the ${marker.color} marker at ${signed(marker.bearing_deg)}°${way}${toward}${inCar}`);
  if (driving && snap.route) return step('go', { target: task.target === 'forward' ? 'yellow' : task.target, mode: 'vehicle' },
    `the marker is off the compass but the GPS route is on the minimap (${signed(snap.route.bearing_deg)}°); go follows it`);
  if (snap.compass && !snap.compass.visible) return step('go', { target: task?.target && task.target !== 'forward' ? task.target : 'yellow', ...mode },
    'the compass hides while standing still; go steps forward until the marker shows');
  return step('look', {}, 'no marker on the compass; look, then follow the objective or set a story waypoint from the map');
}

// One player's stream. Nothing streams until a call asks for the screen: the first call connects, later calls
// reuse the stream, and the stream ends after idleMs without calls or when it dies. While connected it reads the
// screen continuously (perception) and can move the character on its own (autopilot); a running task stops
// leaseMs after the last call, so nothing keeps playing once the agent goes quiet.
function createSession({ connect, report: tell, admit, ocr, startRecording = () => null, connectWaitMs = 14_000, idleMs = 300_000, retryMs = 30_000,
  stallMs = 15_000, staleInputMs = 2500, leaseMs = 15_000, perceptionTickMs = 250, quietIdleMs, handBackMs, inputGraceMs = 6000,
  personQuietMs = 20_000, takeCheckMs = 3000, allowGuide = false }) {
  let live, connecting, cancelConnect = false, lastError, retryAt = 0, lastUsed = 0, lastCall = 0, inFlight = 0, lastDisconnect;
  let identity, consoleName, touched = performance.now();
  // The recording of the current stream, when this player is recorded (src/recorder.mjs). Everything the session
  // reports goes into it too.
  let recorder = null;
  const report = event => { recorder?.note(event); tell(event); };
  const leaseAlive = () => inFlight > 0 || performance.now() - lastCall < leaseMs;

  async function teardown(reason) {
    const current = live;
    if (!current) return;
    live = undefined;
    current.autopilot.stop('disconnected');
    current.perception.stop();
    current.look.stop();
    const controller = current.pad.close();
    lastDisconnect = { reason, at: new Date().toISOString() };
    report({ stage: 'disconnecting', reason, controller_release: controller });
    try { await current.stream.close(); } catch { report({ stage: 'close_failed' }); }
    report({ stage: 'disconnected', reason });
    if (current.recorder) {
      if (recorder === current.recorder) recorder = null;
      await current.recorder.close(reason);
    }
  }

  async function start() {
    cancelConnect = false;
    let stream, answerIdle = () => false;
    try {
      recorder = await Promise.resolve().then(startRecording).catch(() => null);
      if (recorder) report({ stage: 'recording', name: recorder.name });
      stream = await connect({ identity, consoleName, report, onFailure: reason => void teardown('stream_' + reason),
        onIdleWarning: () => answerIdle(), tap: recorder });
      if (cancelConnect) throw Object.assign(Error('cancelled'), { cancelled: true });
      const look = createLook(stream);
      const pad = createPad({ input: stream.input, control: stream.control, report,
        stale: () => !stream.healthy() || look.frameAge() > staleInputMs });
      try { await pad.register(); } catch (error) { look.stop(); throw error; }
      // Whether a controller input now came from us: a human is suspected only when we are hands-off. Live, the game
      // kept moving the camera after our input ended: a car rolled 1.1 to 1.7 s after a stop or a hold ran out, and
      // the camera eased 4.3 s after a right-stick hold while scanning a car.
      const agentInput = () => pad.busy() || autopilot.active() || performance.now() - pad.lastInputAt() < inputGraceMs;
      // Who has the controller. Nobody at first: the person may be playing, so the agent takes it explicitly, and
      // loses it the moment the person moves their own controller.
      const control = { owner: 'none', key: null, usedAt: -Infinity, personAt: -Infinity };
      const onPersonInput = () => {
        control.personAt = performance.now();
        if (control.owner === 'person') return;
        const had = control.owner === 'agent';
        control.owner = 'person';
        control.key = null;
        if (!had) return;
        autopilot.stop('person_took_control');
        pad.release();
        report({ stage: 'person_took_control' });
        perception.note('person_took_control', { text: 'the person moved their controller; the agent let go of everything and its inputs are refused until it takes control again' });
      };
      const perception = createPerception({ decoder: stream.decoder, ocr, report, tickMs: perceptionTickMs, agentInput, quietIdleMs, handBackMs, onPersonInput });
      const autopilot = createAutopilot({ decoder: stream.decoder, pad, perception, fresh: look.fresh, leaseAlive, report,
        trace: event => recorder?.note(event) });
      answerIdle = () => {
        try { if (!pad.presence()) return false; } catch { return false; }
        perception.note('stream_idle_warning', { text: 'the console warned that the stream carried no input; answered it' });
        return true;
      };
      live = { epoch: randomUUID(), stream, look, pad, perception, autopilot, control, recorder, delivered: perception.lastEventId(),
        watched: perception.lastEventId(), since: Date.now(), missionAsked: false, interactedAt: -Infinity };
      lastError = undefined;
      report({ stage: 'connected' });
    } catch (error) {
      if (stream) await stream.close().catch(() => {});
      if (error.cancelled) {
        report({ stage: 'connect_cancelled' });
        if (recorder) { const cancelled = recorder; recorder = null; await cancelled.close('connect_cancelled'); }
        return;
      }
      lastError = { code: /^[a-z_]{1,40}$/.test(error.message) ? error.message : 'operation_failed', at: new Date().toISOString() };
      // Xbox Home's power state tells asleep (ConnectedStandby) from off; the console names say which to pick.
      if (/^[A-Za-z]{1,40}$/.test(error.power_state)) lastError.power_state = error.power_state;
      if (Array.isArray(error.consoles)) lastError.consoles = error.consoles.filter(name => typeof name === 'string').slice(0, 8);
      retryAt = performance.now() + retryMs;
      report({ stage: 'connect_failed', reason: lastError.code, power_state: lastError.power_state, status: error.status, phase: error.phase });
      if (recorder) { const failed = recorder; recorder = null; await failed.close('connect_failed'); }
    } finally {
      connecting = undefined;
    }
  }

  const retryAfter = () => Math.max(1000, Math.round(retryAt - performance.now()));
  function begin() {
    if (live || connecting) return;
    if (performance.now() < retryAt)
      throw Object.assign(fail(explain(lastError), 503), { body: { state: 'retry_wait', retry_after_ms: retryAfter() } });
    admit();
    connecting = start();
  }

  // Waits a bounded time for the stream, so a first look answers "connecting" instead of timing out the caller.
  async function stream(waitMs) {
    begin();
    if (!live) await Promise.race([connecting, sleep(waitMs, undefined, { ref: false })]);
    if (live) return live;
    if (connecting) throw Object.assign(fail('connecting', 202), { body: { state: 'connecting', retry_after_ms: 3000 } });
    throw Object.assign(fail(explain(lastError), 503), { body: { state: 'retry_wait', retry_after_ms: retryAfter() } });
  }

  function tick() {
    if (!live) return;
    const age = live.look.frameAge();
    if (!live.stream.healthy()) void teardown('stream_lost');
    else if (age > stallMs) void teardown('video_stalled');
    else if (performance.now() - lastUsed > idleMs) void teardown('idle');
    else {
      if (live.recorder) {
        const snap = live.perception.snapshot();
        live.recorder.note({ stage: 'perception', screen: snap.screen, compass: snap.compass?.markers ?? null, route: snap.route,
          prompt: snap.prompt?.text ?? null, objective: snap.objective?.text ?? null, control: live.control.owner });
      }
      if (live.control.owner === 'agent' && performance.now() - live.control.usedAt >= 120_000) {
        if (live.autopilot.active()) live.autopilot.stop('control_expired');
        live.pad.release();
        live.control.owner = 'none';
        live.control.key = null;
        report({ stage: 'controller_expired' });
      }
      if (age >= maxFrameAgeMs) live.stream.requestKeyframe();
    }
  }

  function status() {
    const state = live ? 'connected' : connecting ? 'connecting' : performance.now() < retryAt ? 'retry_wait' : 'idle';
    return {
      state, epoch: live?.epoch ?? null,
      connected_since: live ? new Date(live.since).toISOString() : null,
      idle_disconnect_in_s: live ? Math.max(0, Math.round((idleMs - (performance.now() - lastUsed)) / 1000)) : null,
      retry_after_ms: state === 'retry_wait' ? retryAfter() : undefined,
      last_error: lastError ? { ...lastError, reason: explain(lastError) } : null,
      last_disconnect: lastDisconnect ?? null,
      video: live ? { frame_age_ms: Math.round(live.look.frameAge()), ...live.stream.metrics() } : null,
      controller: live?.pad.state() ?? null,
      control: live ? controlOf(live) : null,
      task: live?.autopilot.status() ?? null,
      text_reading: ocr.stats(),
    };
  }

  // What the receiver knows now, plus the events since the previous reply. Every connected reply carries it.
  // A watcher (someone coaching while the person or another agent plays) reads the same events through its own
  // cursor, so it never takes them from the driver, and gets no next step to act on.
  function stateOf(current, watch = false) {
    const snap = current.perception.snapshot();
    const cursor = watch ? 'watched' : 'delivered';
    const events = current.perception.eventsSince(current[cursor]);
    if (events.length) current[cursor] = events.at(-1).id;
    const task = current.autopilot.status();
    const { held, pressing, auto_release } = current.pad.state();
    const next = watch ? undefined : nextStep(snap, task, { epoch: current.epoch, control: current.control.owner,
      missionAsked: current.missionAsked, interacted: performance.now() - current.interactedAt < 3000,
      ended: events.some(event => event.type === 'task_finished') });
    return {
      state: 'connected', epoch: current.epoch, summary: summarize(snap, task), ...(watch ? { watching: true } : { next }), ...snap, task,
      controller: { held: Object.keys(held), pressing, auto_release }, control: controlOf(current),
      events: events.slice(-20), ...(events.length > 20 ? { events_dropped: events.length - 20 } : {}),
      text_reading: ocr.stats().available === false ? 'unavailable' : 'ok',
    };
  }

  async function image(current, afterFrameId, watch = false) {
    if (afterFrameId !== undefined) await current.look.waitNextFrame(afterFrameId, 180);
    if (!current.look.fresh()) return {};
    const { jpeg, look } = await current.look.look(watch);
    return { look, mime: 'image/jpeg', base64: jpeg.toString('base64') };
  }

  // A connected stream whose screen class is known (the first reading takes a few hundred ms).
  async function ready() {
    const current = await stream(connectWaitMs);
    for (let i = 0; i < 20 && current.perception.scene() === null; i++) await sleep(60);
    return current;
  }

  const personSeen = current => Number.isFinite(current.control.personAt)
    ? Math.round((performance.now() - current.control.personAt) / 1000) : null;
  const controlOf = current => ({ owner: current.control.owner, person_input_s_ago: personSeen(current) });
  const personPlaying = () => Object.assign(fail('Someone is playing on the console with their own controller, so you cannot ' +
    'control it now. Tell them; ask them to put the controller down (or turn it off) and say when you can take over, then call ' +
    'control with action take. Meanwhile watch with state or look and coach.', 409), { body: { state: 'person_playing' } });

  function checkController(current, key) {
    if (current.control.owner === 'agent' && current.control.key !== key)
      throw Object.assign(fail('Another session has the controller. You can keep watching. If you took it yourself, pass the control_key from your ' +
        'control take reply. Otherwise ask the driver to give control; it also frees itself after two minutes without driver calls.', 409),
        { body: { state: 'controller_in_use' } });
  }

  // Inputs need the epoch of the current stream, live video and the controller.
  function controllable(current, input, key) {
    if (live !== current || input.epoch !== current.epoch) throw fail('epoch missing or the stream restarted; call state or look again', 409);
    if (!current.look.fresh()) throw fail('video stale; call look again before sending input', 409);
    if (current.control.owner === 'person') throw personPlaying();
    checkController(current, key);
    if (current.control.owner !== 'agent') throw Object.assign(fail('You do not have the controller. The person may be ' +
      'playing: make sure they want you to play now, then call control with action take.', 409), { body: { state: 'no_control' } });
  }

  // Taking the controller: refused while the person moved theirs within personQuietMs, and after watching takeCheckMs
  // for a hand on the controller.
  async function take(current, key) {
    checkController(current, key);
    if (current.control.owner === 'agent') return 'already_yours';
    if (performance.now() - current.control.personAt < personQuietMs) throw personPlaying();
    const asked = performance.now();
    await sleep(takeCheckMs);
    if (current.control.personAt >= asked) throw personPlaying();
    if (live !== current) throw fail('the stream ended while checking the controller', 409);
    checkController(current, key);
    if (current.control.owner === 'agent') return 'already_yours';
    current.control.owner = 'agent';
    current.control.key = randomUUID();
    current.control.usedAt = performance.now();
    report({ stage: 'agent_took_control' });
    return 'taken';
  }

  async function waitOn(current, input) {
    const kinds = list(input.for, waitFor, 'for') ?? (current.autopilot.active() ? ['task_end', 'banner', 'menu'] : ['event']);
    const timeout = integer(input.timeout_ms, 'timeout_ms', 200, maxWaitMs, 8000);
    const minChange = input.min_change ?? 1;
    if (!Number.isFinite(minChange) || minChange < 0.2 || minChange > 10) throw fail('min_change must be 0.2..10');
    const renew = flag(input.renew_holds, 'renew_holds', true);
    const started = performance.now();
    const cursor = current.perception.lastEventId();
    const base = current.stream.decoder.latest?.data ? signature(current.stream.decoder.latest.data) : null;
    // Already true: no task to wait for, already in gameplay, not in a cutscene (the idle camera is not one).
    const scene = current.perception.snapshot().screen;
    const already = kinds.includes('task_end') && !current.autopilot.active() ? 'no_task_running'
      : kinds.includes('gameplay') && scene === 'gameplay' ? 'already_gameplay'
        : kinds.includes('cutscene_end') && scene !== 'cutscene' && scene !== 'unknown' ? 'not_in_cutscene' : null;
    let trigger = already ? { type: already } : null, lastRenew = started;
    while (!trigger && performance.now() - started < timeout) {
      await sleep(100);
      if (live !== current) throw fail('the stream ended while waiting', 409);
      lastUsed = performance.now();
      if (renew && current.control.owner === 'agent' && !current.autopilot.active() && performance.now() - lastRenew > 1000) {
        lastRenew = performance.now();
        current.pad.renew();
      }
      const hit = current.perception.eventsSince(cursor).find(event => kinds.some(kind => waitKinds[kind](event)));
      if (hit) trigger = { type: hit.type, ...(hit.text ? { text: hit.text } : {}) };
      else if (kinds.includes('change') && base && current.stream.decoder.latest?.data &&
          change(base, signature(current.stream.decoder.latest.data)) >= minChange) trigger = { type: 'change' };
    }
    return { trigger: trigger ?? { type: 'timeout' }, waited_ms: Math.round(performance.now() - started) };
  }

  async function handle(op, input) {
    let key;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      ({ control_key: key, ...input } = input);
    }
    const isDriver = current => current.control.owner === 'agent' && current.control.key === key;
    if (live && isDriver(live) && input.watch !== true) live.control.usedAt = performance.now();
    if (op === 'status') {
      record(input, []);
      return status();
    }
    if (op === 'disconnect') {
      record(input, []);
      if (live) checkController(live, key);
      if (connecting) cancelConnect = true;
      await teardown('operator');
      return status();
    }
    if (op === 'stop' || op === 'release') {
      // Letting go is always allowed, with or without an epoch.
      let buttons;
      if (op === 'release') buttons = validateRelease(input);
      else record(input, ['epoch']);
      if (!live) return { state: connecting ? 'connecting' : 'idle', released: [] };
      const current = live;
      if (input.epoch !== undefined && input.epoch !== current.epoch) throw fail('the stream restarted; nothing of yours is held', 409);
      checkController(current, key);
      const task = op === 'stop' && current.autopilot.active() ? current.autopilot.stop('stopped_by_agent') : null;
      const released = current.pad.release(buttons);
      report({ stage: op, inputs: released.length });
      return { ...stateOf(current), released, ...(task ? { stopped_task: task } : {}) };
    }
    lastUsed = performance.now();
    if (op === 'state') {
      record(input, ['epoch', 'watch']);
      const watch = flag(input.watch, 'watch');
      const current = await ready();
      return stateOf(current, watch || (current.control.owner === 'agent' && !isDriver(current)));
    }
    if (op === 'look') {
      record(input, ['epoch', 'renew_holds', 'watch']);
      const requestedWatch = flag(input.watch, 'watch');
      const current = await ready();
      const watch = requestedWatch || (current.control.owner === 'agent' && !isDriver(current));
      const renew = flag(input.renew_holds, 'renew_holds', true) && !watch;
      const renewed = renew && isDriver(current) && !current.autopilot.active() ? current.pad.renew() : [];
      const { jpeg, look } = await current.look.look(watch);
      report({ stage: 'look', tiles: look.frames.length, scenes: look.timeline.length, map_cell: look.map_cell,
        subtitles: look.subtitles.length, renewed: renewed.length, image_bytes: jpeg.length });
      return { ...stateOf(current, watch), look, ...(renewed.length ? { renewed_holds: renewed } : {}),
        mime: 'image/jpeg', base64: jpeg.toString('base64') };
    }
    if (op === 'wait') {
      record(input, ['epoch', 'for', 'timeout_ms', 'min_change', 'renew_holds', 'image']);
      const wantImage = flag(input.image, 'image');
      const current = await ready();
      checkController(current, key);
      const waited = await waitOn(current, input);
      lastUsed = performance.now();
      report({ stage: 'wait', trigger: waited.trigger.type, waited_ms: waited.waited_ms });
      return { ...stateOf(current), wait: waited, ...(wantImage ? await image(current) : {}) };
    }
    if (op === 'control') {
      record(input, ['epoch', 'action']);
      const action = oneOf(input.action, ['take', 'give'], 'action');
      const current = await ready();
      if (input.epoch !== current.epoch) throw fail('epoch missing or the stream restarted; call state or look again', 409);
      let result;
      if (action === 'take') result = await take(current, key);
      else {
        checkController(current, key);
        const task = current.autopilot.active() ? current.autopilot.stop('control_given') : null;
        current.pad.release();
        if (current.control.owner === 'agent') current.control.owner = 'none';
        current.control.key = null;
        result = task ? 'given_task_stopped' : 'given';
        report({ stage: 'agent_gave_control' });
      }
      lastUsed = performance.now();
      return { ...stateOf(current), control_action: result, ...(action === 'take' ? { control_key: current.control.key } : {}) };
    }
    if (op === 'go') {
      record(input, ['epoch', 'target', 'pace', 'mode', 'stop_on', 'max_s', 'wait_ms', 'image']);
      const request = {
        target: oneOf(input.target, goTargets, 'target'),
        pace: oneOf(input.pace, goPaces, 'pace', 'run'),
        mode: oneOf(input.mode, goModes, 'mode', 'on_foot'),
        stop_on: list(input.stop_on, stopReasons, 'stop_on') ?? ['prompt', 'objective'],
        max_s: integer(input.max_s, 'max_s', 1, 120, 30),
      };
      const waitMs = integer(input.wait_ms, 'wait_ms', 0, maxWaitMs, 6000);
      const wantImage = flag(input.image, 'image');
      const current = await ready();
      controllable(current, input, key);
      await current.autopilot.wake();
      controllable(current, input, key);
      const scene = current.perception.snapshot().screen;
      if (scene !== 'gameplay') throw fail(`the screen is ${scene}; go works in gameplay (resume a menu, wait out a cutscene)`, 409);
      if (request.target !== 'forward' && !current.perception.compassNow().visible)
        report({ stage: 'go_compass_hidden' });
      const task = current.autopilot.go(request);
      const outcome = await current.autopilot.settle(task, waitMs);
      lastUsed = performance.now();
      return { ...stateOf(current), task: outcome, ...(wantImage ? await image(current) : {}) };
    }
    if (op === 'interact') {
      record(input, ['epoch', 'button', 'hold_ms', 'expect', 'image']);
      if (input.button !== undefined && !padInputs.includes(input.button)) throw fail('unknown button');
      const holdMs = integer(input.hold_ms, 'hold_ms', 30, 3000);
      if (input.expect !== undefined && (typeof input.expect !== 'string' || !input.expect.trim() || input.expect.length > 60))
        throw fail('expect must be a short text');
      const wantImage = flag(input.image, 'image');
      const current = await ready();
      controllable(current, input, key);
      await current.autopilot.wake();
      await current.perception.refreshPrompt();
      controllable(current, input, key);
      const before = current.look.latestId();
      const result = await current.autopilot.interact({ button: input.button, hold_ms: holdMs, expect: input.expect });
      current.interactedAt = performance.now();
      report({ stage: 'interact', button: result.pressed, held_ms: result.held_ms });
      return { ...stateOf(current), interact: result, ...(wantImage ? await image(current, before) : {}) };
    }
    if (op === 'menu') {
      record(input, ['epoch', 'action', 'image']);
      const action = oneOf(input.action, menuActions, 'action');
      const wantImage = flag(input.image, 'image');
      const current = await ready();
      if (action !== 'read_screen') controllable(current, input, key);
      if (action === 'read_mission') current.missionAsked = true;
      const result = await current.autopilot.menu({ action }, () => controllable(current, input, key));
      report({ stage: 'menu', action });
      const watch = current.control.owner === 'agent' && !isDriver(current);
      return { ...stateOf(current, watch), menu_action: result, ...(wantImage ? await image(current, undefined, watch) : {}) };
    }
    const guide = op === 'guide';
    const press = op === 'press' || guide;
    if (!press && op !== 'hold') throw fail('unknown operation', 404);
    if (guide && !allowGuide) throw fail('Xbox Guide is disabled for this console account', 403);
    if (guide) record(input, ['epoch', 'image']);
    const request = guide ? { button: 'Nexus', value: 1, duration_ms: 100, image: flag(input.image, 'image') }
      : press ? validatePress(input) : validateHold(input);
    if (!live) {
      try { begin(); } catch { /* status explains a failed attempt */ }
      throw Object.assign(fail('no live stream; call state or look first', 409), { body: { state: connecting ? 'connecting' : 'idle' } });
    }
    const current = live;
    controllable(current, input, key);
    // Manual input takes over from a running task.
    const stopped = current.autopilot.active() ? current.autopilot.stop('manual_input') : null;
    if (guide) current.pad.release();
    current.recorder?.note({ stage: 'input', op, ...(press
      ? { button: request.button, value: request.value, duration_ms: request.duration_ms } : { holds: request.holds }) });
    if (press) {
      const beforeId = current.look.latestId();
      const result = await current.pad.press(request);
      const shot = request.image ? await image(current, beforeId) : {};
      report({ stage: 'press', button: request.button, duration_ms: request.duration_ms, completed: result.completed,
        image_bytes: shot.look?.image_bytes });
      return { ...stateOf(current), ...result, ...(stopped ? { stopped_task: stopped } : {}), ...shot };
    }
    const held = current.pad.hold(request.holds);
    const shot = request.image ? await image(current) : {};
    report({ stage: 'hold', buttons: Object.keys(held), ttl_ms: Math.max(...request.holds.map(hold => hold.ttl_ms)),
      image_bytes: shot.look?.image_bytes });
    return { ...stateOf(current), held, ...(stopped ? { stopped_task: stopped } : {}), ...shot };
  }

  let viewers = 0;
  async function watchVideo(res) {
    if (!live?.look.fresh()) throw fail('The Xbox stream has no live video', 409);
    if (viewers >= maxViewersPerAccount) throw fail('Too many viewers for this Xbox stream', 429);
    const current = live;
    viewers++;
    const stop = new AbortController();
    const onClose = () => stop.abort();
    res.once('close', onClose);
    try {
      const deadline = performance.now() + viewerLifetimeMs;
      res.writeHead(200, {
        'content-type': 'multipart/x-mixed-replace; boundary=xbox-frame',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders();
      while (live === current && !stop.signal.aborted && performance.now() < deadline) {
        if (!res.writableNeedDrain) {
          const jpeg = await current.look.liveJpeg();
          if (live !== current || stop.signal.aborted) break;
          if (!jpeg) break;
          res.write(Buffer.concat([Buffer.from(
            `--xbox-frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
          jpeg, Buffer.from('\r\n')]));
        }
        await sleep(viewerIntervalMs, undefined, { signal: stop.signal, ref: false });
      }
    } catch {
      // After headers, the browser reconnects on EOF. Frames and encoder errors stay out of the logs.
    } finally {
      viewers--;
      res.off('close', onClose);
      res.end();
    }
  }

  return {
    handle, status, tick, watchVideo,
    active: () => Boolean(live || connecting),
    idleFor: () => performance.now() - touched,
    // Every call carries the caller's current sign-in and console choice; the next connect uses them.
    use(next) { identity = next.identity; consoleName = next.consoleName; touched = performance.now(); },
    // Every call but status, disconnect and a watching state or look keeps a running task's lease, for as long as
    // it is in flight: a watcher must not keep a task running after its driver went quiet.
    enter() { lastCall = performance.now(); inFlight++; },
    canKeepTask(key) { return !live || live.control.owner !== 'agent' || live.control.key === key; },
    leave() { inFlight--; lastCall = touched = performance.now(); },
    async close() {
      cancelConnect = true;
      await connecting;
      await teardown('shutdown');
    },
  };
}

const bearer = /^Bearer ([\x21-\x7e]{20,8192})$/;
const tenantTag = tenant => createHash('sha256').update(tenant).digest('hex').slice(0, 10);
const busy = () => Object.assign(fail('The receiver is streaming for as many players as it can. Try again in a few minutes.', 503),
  { body: { state: 'busy', retry_after_ms: 60_000 } });

// Why Xbox Live refused an account, by XSTS XErr.
const refusals = {
  2148916233: 'This Microsoft account has no Xbox profile yet. Sign in once at xbox.com to create one, then try again.',
  2148916235: 'Xbox Live is not available in the country of this Microsoft account.',
  2148916236: 'This Microsoft account needs adult verification before it can use Xbox Live (South Korea).',
  2148916237: 'This Microsoft account needs adult verification before it can use Xbox Live (South Korea).',
  2148916238: 'This is a child account. An adult must add it to a Microsoft family before it can use Xbox Live.',
};
function signInError(error) {
  if (error.message === 'xsts_denied')
    return Object.assign(fail(refusals[error.xerr] ?? `Xbox Live refused this account (XErr ${error.xerr}).`, 403), { body: { state: 'sign_in_refused' } });
  if (error.message === 'xbox_sign_in_failed' && [400, 401, 403].includes(error.status))
    return Object.assign(fail('Microsoft did not accept the sign-in. Reconnect your Microsoft account in Lobu.', 401), { body: { state: 'sign_in_refused' } });
  return Object.assign(fail('Xbox sign-in is unavailable right now; try again shortly.', 502), { body: { state: 'sign_in_unavailable', retry_after_ms: 10_000 } });
}

// The console the caller picked (connector option console_name), sent URI-encoded in x-xbox-console.
function consoleChoice(header) {
  if (header === undefined) return undefined;
  let name;
  try { name = decodeURIComponent(header); } catch { throw fail('x-xbox-console must be a URI-encoded console name'); }
  if (!/^[^\x00-\x1f\x7f]{1,64}$/u.test(name) || !name.trim()) throw fail('x-xbox-console must be a console name of 1..64 characters');
  return name;
}

// The receiver. Each caller brings the Microsoft access token of their own Xbox account (Lobu swaps it into the
// Authorization header); identify signs in to Xbox Live with it, and the Xbox user it names gets its own session,
// stream and virtual controller. A caller reaches no one else's session. At most maxSessions stream at once.
// recording(tag) starts a recording for the players the operator records (src/recorder.mjs), or answers null.
export function createReceiver({ identify, connect, report = () => {}, maxSessions = 2, forgetMs = 30 * 60_000,
  identifyPerMinute = 30, maxTenants = 256, makeOcr = createOcr, recording = () => null, guideTenants = new Set(), ...sessionOptions }) {
  if (typeof identify !== 'function' || typeof connect !== 'function') throw Error('identify and connect are required');
  const sessions = new Map(), identities = new Map(), refused = new Map(), pending = new Map();
  let signIns = { since: 0, count: 0 }, lastForget = performance.now();
  const streaming = () => [...sessions.values()].filter(session => session.active()).length;

  // Who the token belongs to. A sign-in is remembered by token hash until its XSTS token expires (at most 50 minutes),
  // a refusal for 5 minutes, and at most identifyPerMinute new sign-ins go to Xbox Live a minute.
  async function who(token) {
    const key = createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    const known = identities.get(key);
    if (known && known.until > now) return known.identity;
    identities.delete(key);
    const refusal = refused.get(key);
    if (refusal && refusal.until > now) throw refusal.error;
    refused.delete(key);
    if (pending.has(key)) return pending.get(key);
    if (now - signIns.since > 60_000) signIns = { since: now, count: 0 };
    if (++signIns.count > identifyPerMinute) throw Object.assign(fail('Too many sign-ins at once; try again in a minute.', 429),
      { body: { state: 'rate_limited', retry_after_ms: Math.max(1000, 60_000 - (now - signIns.since)) } });
    const attempt = (async () => {
      let identity;
      try { identity = await identify(token); } catch (error) {
        const mapped = signInError(error);
        report({ stage: 'sign_in_failed', status: mapped.status, xerr: error.xerr });
        if (mapped.status !== 502) refused.set(key, { until: Date.now() + 5 * 60_000, error: mapped });
        throw mapped;
      }
      if (typeof identity?.tenant !== 'string' || !identity.tenant) throw signInError(Error('identify_invalid'));
      identities.set(key, { identity, until: Math.min(identity.expiresAt ?? Infinity, Date.now() + 50 * 60_000) });
      return identity;
    })();
    pending.set(key, attempt);
    try { return await attempt; } finally { pending.delete(key); }
  }

  function sessionFor(tenant) {
    let session = sessions.get(tenant);
    if (session) return session;
    if (sessions.size >= maxTenants) {
      const quiet = [...sessions].filter(([, item]) => !item.active()).sort(([, a], [, b]) => b.idleFor() - a.idleFor())[0];
      if (!quiet) throw busy();
      sessions.delete(quiet[0]);
    }
    const tag = tenantTag(tenant);
    session = createSession({ ...sessionOptions, connect, ocr: makeOcr(), report: event => report({ tenant: tag, ...event }),
      startRecording: () => recording(tag), allowGuide: guideTenants.has(tag),
      admit: () => { if (streaming() >= maxSessions) throw busy(); } });
    sessions.set(tenant, session);
    return session;
  }

  const monitor = setInterval(() => {
    for (const session of sessions.values()) session.tick();
    if (performance.now() - lastForget < 60_000) return;
    lastForget = performance.now();
    for (const [tenant, session] of sessions) if (!session.active() && session.idleFor() > forgetMs) sessions.delete(tenant);
    const now = Date.now();
    for (const [key, known] of identities) if (known.until <= now) identities.delete(key);
    for (const [key, refusal] of refused) if (refusal.until <= now) refused.delete(key);
  }, 1000);

  const server = createServer(async (req, res) => {
    const reply = (code, value) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.origin) throw fail('browser origin forbidden', 403);
      if (legacyRoute.test(req.url)) throw fail('This Xbox connection uses a retired receiver. Reconnect with the current Xbox connector and Microsoft sign-in.', 410);
      const token = bearer.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw Object.assign(fail('Connect your Microsoft account in Lobu; no Xbox sign-in came with the call.', 401),
        { body: { state: 'sign_in_missing' } });
      if (req.url === viewerPath) {
        if (req.method !== 'GET') throw fail('method not allowed', 405);
        const identity = await who(token);
        const session = sessions.get(identity.tenant);
        if (!session) throw fail('The Xbox stream has no live video', 409);
        await session.watchVideo(res);
        return;
      }
      const op = route.exec(req.url)?.[1];
      if (!op) throw fail('unknown operation', 404);
      if (req.method !== 'POST') throw fail('method not allowed', 405);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail('JSON required', 415);
      const consoleName = consoleChoice(req.headers['x-xbox-console']);
      let received = 0;
      const chunks = [];
      for await (const chunk of req) {
        received += chunk.length;
        if (received > 4096) throw fail('request too large', 413);
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks)); } catch { throw fail('invalid JSON'); }
      const identity = await who(token);
      const session = sessionFor(identity.tenant);
      session.use({ identity, consoleName });
      const leased = session.canKeepTask(input?.control_key) && op !== 'status' && op !== 'disconnect' && !((op === 'state' || op === 'look') && input?.watch === true);
      if (leased) session.enter();
      try {
        const result = await session.handle(op, input);
        reply(200, op === 'status' ? { ...result, capacity: { streaming: streaming(), max: maxSessions } } : result);
      } finally { if (leased) session.leave(); }
    } catch (error) {
      reply(error.status || 500, { ...error.body, reason: error.status ? error.message : 'receiver request failed' });
    }
  });
  server.requestTimeout = 22_000;
  server.headersTimeout = 3000;
  server.maxHeadersCount = 32;
  return {
    streaming,
    async listen({ host = '127.0.0.1', port = 0 } = {}) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
      return 'http://' + host + ':' + server.address().port;
    },
    async close() {
      clearInterval(monitor);
      await Promise.all([...sessions.values()].map(session => session.close()));
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// The TURN/STUN servers the stream may use, from a mounted JSON file. Read on every
// connect, so a rotated secret applies without a restart; no file means host candidates only.
async function iceServerConfig(path, iceServersFrom) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return iceServersFrom(JSON.parse(text));
}

async function main() {
  const [{ signIn, startHomeSession }, { openStream, iceServersFrom }, { recordingPlan }] = await Promise.all([
    import('./xbox-session.mjs'), import('./native-xbox-stream.mjs'), import('./recorder.mjs')]);
  const recording = recordingPlan();
  const guideTenants = new Set((process.env.XBOX_GUIDE_TENANTS ?? '').split(',').map(tag => tag.trim()).filter(tag => /^[a-f0-9]{10}$/.test(tag)));
  const maxSessions = Number(process.env.XBOX_MAX_SESSIONS || 2);
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 16) throw Error('XBOX_MAX_SESSIONS must be 1..16');
  const host = process.env.XBOX_BIND_HOST || '127.0.0.1';
  const port = Number(process.env.XBOX_PORT || 18744);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('XBOX_PORT must be 0..65535');
  const icePath = process.env.XBOX_ICE_SERVERS_FILE || '/run/xbox-receiver/ice-servers.json';
  const report = event => console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
  const receiver = createReceiver({
    maxSessions, report, guideTenants, ...(recording ? { recording } : {}),
    identify: accessToken => signIn({ accessToken, signal: AbortSignal.timeout(10_000) }),
    async connect({ identity, consoleName, report: tell, onFailure, onIdleWarning, tap }) {
      const iceServers = await iceServerConfig(icePath, iceServersFrom);
      const session = await startHomeSession({ xsts: identity.xsts, consoleName, report: tell, signal: AbortSignal.timeout(20_000) });
      let opened;
      try {
        opened = await openStream({ sessionUrl: session.sessionUrl, headers: session.headers, iceServers, report: tell, onFailure, onIdleWarning, tap });
      } catch (error) {
        await session.close();
        throw error;
      }
      return {
        decoder: opened.decoder, input: opened.input, control: opened.control, requestKeyframe: opened.requestKeyframe,
        healthy: opened.healthy, metrics: opened.metrics,
        async close() { await opened.close(); await session.close(); },
      };
    },
  });
  report({ stage: 'listening', url: await receiver.listen({ host, port }), max_sessions: maxSessions,
    recording: Boolean(recording) });
  for (const name of ['SIGTERM', 'SIGINT']) process.once(name, async () => {
    await receiver.close();
    process.exit(0);
  });
}

// Runs as the entrypoint, also when started through a symlink (import.meta.url names the resolved file).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();

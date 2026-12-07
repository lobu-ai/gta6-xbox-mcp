import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { driveInputs, footInputs } from '../src/autopilot.mjs';
import { startReceiver } from './xbox-receiver-fixture.mjs';

const pads = fake => fake.packets.filter(packet => !packet.meta).map(({ at, ...value }) => value);
const until = async (check, ms = 3000) => {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(50)) if (await check()) return true;
  return false;
};

async function inWorld(t, world = {}, options = {}) {
  const r = await startReceiver(t, { world, ...options });
  const first = await r.post('state');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const fake = r.streams[0];
  assert.ok(await until(async () => (await r.post('state')).body.screen === 'gameplay'), 'the world reads as gameplay');
  assert.equal((await r.post('control', { epoch: first.body.epoch, action: 'take' })).body.control_action, 'taken');
  return { ...r, fake, world: fake.world, epoch: first.body.epoch };
}

test('steering turns the camera toward the target and walks only when roughly facing it', () => {
  const [yaw, walk] = footInputs(80, 'run');
  assert.ok(yaw.value > 0.5 && walk.value === -0, 'far right: turn in place');
  const [nearYaw, nearWalk] = footInputs(3, 'run');
  assert.equal(nearYaw.value, 0);
  assert.equal(nearWalk.value, -1);
  assert.ok(footInputs(-30, 'walk')[0].value < 0);
  assert.equal(footInputs(0, 'walk')[1].value, -0.45);
  const [steer, throttle] = driveInputs(-20, 'run');
  assert.ok(steer.value < 0 && throttle.value === 0.6);
  assert.ok(driveInputs(-45, 'run')[1].value < throttle.value, 'slow for bends');
  assert.ok(driveInputs(0, 'run', 40)[1].value < throttle.value, 'slow while rejoining');
});

test('the state reply reads the compass, and go steers onto a marker and keeps walking until stopped', async t => {
  const r = await inWorld(t, { bearing: 70 });
  const state = (await r.post('state')).body;
  assert.equal(state.compass.visible, true);
  assert.equal(state.compass.markers[0].color, 'yellow');
  assert.ok(Math.abs(state.compass.markers[0].bearing_deg - 70) <= 2);
  assert.match(state.summary, /compass: yellow \+(69|70|71)°/);
  assert.deepEqual(state.next.input, { epoch: r.epoch, action: 'read_mission' }, 'the mission is unknown, so read it first');

  const go = await r.post('go', { epoch: r.epoch, target: 'yellow', pace: 'run', wait_ms: 2500 });
  assert.equal(go.status, 200, JSON.stringify(go.body));
  assert.equal(go.body.task.task, 'go');
  assert.equal(go.body.task.status, 'moving', JSON.stringify(go.body.task));
  assert.ok(Math.abs(r.world.bearing) < 8, `facing the marker, bearing ${r.world.bearing}`);
  assert.ok(r.world.progress > 5, 'walked forward');
  assert.ok(pads(r.fake).some(pad => pad.RightThumbXAxis > 0), 'turned right toward the marker');
  assert.ok(pads(r.fake).some(pad => pad.LeftThumbYAxis === -1), 'ran forward');
  assert.deepEqual(go.body.events, [], 'nothing happened on screen, so no events');
  assert.deepEqual(go.body.next, { call: 'wait', input: { epoch: r.epoch }, why: 'go is moving; wait keeps it steering and answers when it ends' });

  // wait keeps the task alive and reports it still running at its timeout.
  const waited = await r.post('wait', { timeout_ms: 600 });
  assert.equal(waited.body.wait.trigger.type, 'timeout');
  assert.equal(waited.body.task.status, 'moving');

  const stopped = await r.post('stop', { epoch: r.epoch });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.stopped_task.status, 'stopped');
  assert.equal(stopped.body.stopped_task.reason, 'stopped_by_agent');
  assert.equal(stopped.body.next.call, 'wait', 'a stop is not undone by next');
  await sleep(150);
  assert.deepEqual(pads(r.fake).at(-1), {}, 'everything let go');
  assert.equal((await r.post('status')).body.task.status, 'stopped');
});

test('go stops when a prompt appears, and interact presses the button the prompt names', async t => {
  const r = await inWorld(t, { bearing: 10 });
  r.ocr.script.prompt = () => r.world.prompt ? ['LINDA LT'] : [];
  setTimeout(() => { r.world.prompt = true; }, 700);
  const go = await r.post('go', { epoch: r.epoch, target: 'yellow', wait_ms: 4000 });
  assert.equal(go.body.task.status, 'arrived', JSON.stringify(go.body.task));
  assert.match(go.body.task.reason, /^prompt: LINDA/);
  assert.deepEqual(go.body.prompt && { text: go.body.prompt.text, button: go.body.prompt.button }, { text: 'LINDA', button: 'LeftTrigger' });
  assert.match(go.body.summary, /prompt: "LINDA" \[LeftTrigger\]/);
  assert.ok(go.body.events.some(event => event.type === 'prompt_shown' && event.button === 'LeftTrigger'));
  assert.deepEqual(go.body.next.input, { epoch: r.epoch, expect: 'LINDA' });

  const wrong = await r.post('interact', { epoch: r.epoch, expect: 'Bob' });
  assert.equal(wrong.status, 409);
  assert.match(wrong.body.reason, /prompt says "LINDA"/);
  const before = r.fake.packets.length;
  const used = await r.post('interact', { epoch: r.epoch, expect: 'linda', hold_ms: 120 });
  assert.equal(used.status, 200, JSON.stringify(used.body));
  assert.equal(used.body.interact.pressed, 'LeftTrigger');
  assert.ok(r.fake.packets.slice(before).some(packet => packet.LeftTrigger === 1));
  assert.equal(used.body.next.call, 'wait', 'no second press while the used prompt may still show');

  r.world.prompt = false;
  assert.ok(await until(async () => (await r.post('state')).body.prompt === null), 'the prompt goes away');
  const none = await r.post('interact', { epoch: r.epoch });
  assert.equal(none.status, 409);
  assert.match(none.body.reason, /no prompt on screen/);
});

test('go gives up on a colour that is not on the compass, and refuses outside gameplay', async t => {
  const r = await inWorld(t, { color: null });
  const go = await r.post('go', { epoch: r.epoch, target: 'yellow', wait_ms: 5000 });
  assert.equal(go.body.task.status, 'stopped');
  assert.equal(go.body.task.reason, 'target_not_found');
  for (const bad of [{ target: 'teal' }, { target: 'yellow', pace: 'fly' }, { target: 'yellow', max_s: 500 },
    { target: 'yellow', stop_on: ['nothing'] }, { target: 'yellow', wait_ms: 20000 }])
    assert.equal((await r.post('go', { epoch: r.epoch, ...bad })).status, 400, JSON.stringify(bad));
  assert.equal((await r.post('go', { target: 'yellow' })).status, 409, 'needs the epoch');

  r.world.paused = true;
  assert.ok(await until(async () => (await r.post('state')).body.screen !== 'gameplay'));
  const refused = await r.post('go', { epoch: r.epoch, target: 'forward' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.reason, /go works in gameplay/);
});

test('a running task stops once calls stop arriving, and manual input takes over from it', async t => {
  const r = await inWorld(t, { bearing: 0 }, { leaseMs: 1200 });
  const go = await r.post('go', { epoch: r.epoch, target: 'forward', wait_ms: 0 });
  assert.equal(go.status, 200);
  await sleep(2200);
  const lapsed = (await r.post('status')).body.task;
  assert.equal(lapsed.status, 'stopped');
  assert.equal(lapsed.reason, 'lease_expired');
  assert.deepEqual(pads(r.fake).at(-1), {});
  const back = (await r.post('state')).body;
  assert.ok(back.events.some(event => event.type === 'task_finished'), 'the next reply tells the agent what happened');
  assert.equal(back.next.call, 'menu', 'and gives it something to do');

  await r.post('go', { epoch: r.epoch, target: 'forward', wait_ms: 300 });
  const press = await r.post('press', { epoch: r.epoch, button: 'A', duration_ms: 60 });
  assert.equal(press.status, 200);
  assert.equal(press.body.stopped_task.reason, 'manual_input');
  assert.equal(press.body.task.status, 'stopped');
});

test('a watcher sees the same events without taking them from the driver or keeping its task alive', async t => {
  const r = await inWorld(t, { bearing: 0 }, { leaseMs: 1200 });
  await r.post('state', { watch: true });
  const go = await r.post('go', { epoch: r.epoch, target: 'forward', wait_ms: 0 });
  assert.equal(go.status, 200);
  const seen = [];
  for (const end = performance.now() + 2400; performance.now() < end; await sleep(300)) {
    const watched = await r.post('state', { watch: true });
    assert.equal(watched.status, 200);
    assert.equal(watched.body.watching, true);
    assert.equal(watched.body.next, undefined, 'a watcher gets no step to act on');
    seen.push(...watched.body.events.map(event => event.type));
  }
  const lapsed = (await r.post('status')).body.task;
  assert.equal(lapsed.reason, 'lease_expired', 'watching does not hold the lease');
  assert.ok(seen.includes('task_finished'), 'the watcher saw the task end');
  const driver = (await r.post('state')).body;
  assert.ok(driver.events.some(event => event.type === 'task_finished'), 'and the driver still gets it');
  assert.equal(driver.next.call, 'menu');
  assert.equal((await r.post('state', { watch: 'yes' })).status, 400);
  const looked = await r.post('look', { watch: true });
  assert.equal(looked.status, 200);
  assert.equal(looked.body.watching, true);
  assert.equal(looked.body.next, undefined);
  assert.equal(looked.body.mime, 'image/jpeg');
});

test('walking into a wall is noticed and the autopilot backs off to try again', async t => {
  const r = await inWorld(t, { bearing: 0, blocked: true });
  const go = await r.post('go', { epoch: r.epoch, target: 'forward', wait_ms: 3500 });
  assert.ok(go.body.task.recoveries >= 1, JSON.stringify(go.body.task));
  assert.ok(pads(r.fake).some(pad => pad.LeftThumbYAxis === 1), 'backed up');
  await r.post('stop');
});

test('words read once in the prompt strip are not a prompt, so go keeps going', async t => {
  const r = await inWorld(t, { bearing: 10, prompt: true });
  const noise = ['WAS', 'AN Ne', 'Tie up', 'NY 4', 'pa'];
  let reads = 0;
  r.ocr.script.prompt = () => [noise[reads++ % noise.length]];
  const go = await r.post('go', { epoch: r.epoch, target: 'yellow', wait_ms: 3000 });
  assert.ok(reads >= 2, `the strip was read ${reads} times`);
  assert.equal(go.body.task.status, 'moving', JSON.stringify(go.body.task));
  assert.equal(go.body.prompt, null);
  assert.ok(!go.body.events.some(event => event.type === 'prompt_shown'));
  await r.post('stop', { epoch: r.epoch });
});

test('in a vehicle go follows the GPS route on the minimap, and stops if the route disappears', async t => {
  const r = await inWorld(t, { bearing: -60, route: [[130, 165], [215, 165]] });
  const go = await r.post('go', { epoch: r.epoch, target: 'yellow', mode: 'vehicle', wait_ms: 1200 });
  assert.equal(go.body.task.steering, 'route', JSON.stringify(go.body.task));
  assert.ok(go.body.task.bearing_deg > 60, 'the road runs right');
  assert.ok(pads(r.fake).some(pad => pad.LeftThumbXAxis > 0.6 && pad.RightTrigger > 0), 'steered right along the road');
  assert.ok(!pads(r.fake).some(pad => pad.LeftThumbXAxis < 0), 'not across the block toward the marker');
  r.world.route = null;
  assert.ok(await until(async () => (await r.post('status')).body.task.reason === 'route_lost', 3000));
  assert.ok(!pads(r.fake).some(pad => pad.LeftThumbXAxis < 0), 'never steered toward the compass marker');
  const missing = await r.post('go', { epoch: r.epoch, target: 'yellow', mode: 'vehicle', wait_ms: 4000 });
  assert.equal(missing.body.task.reason, 'route_not_found');
});

test('menu pauses, reads the current mission, and resumes; the mission stays known afterwards', async t => {
  const r = await inWorld(t);
  // The first reading of the fading-in menu drops a word, as on the real console.
  let readings = 0;
  r.ocr.script.screen = () => !r.world.paused ? []
    : ['CHAPTER 2', readings++ === 0 ? 'CHARGES' : 'OVERNIGHT CHARGES', 'Map', 'Game', 'Store', 'Help', 'Photo Studio', 'Settings', 'SELECT BACK'];
  const read = await r.post('menu', { epoch: r.epoch, action: 'read_mission' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(read.body.menu_action, { action: 'read_mission', chapter: 2, mission: 'OVERNIGHT CHARGES', resumed: true });
  assert.equal(r.world.paused, false);
  assert.deepEqual({ chapter: read.body.mission.chapter, name: read.body.mission.name }, { chapter: 2, name: 'OVERNIGHT CHARGES' });
  assert.match(read.body.summary, /mission: OVERNIGHT CHARGES/);
  assert.ok(read.body.events.some(event => event.type === 'menu_opened' && event.expected === true));
  assert.deepEqual(read.body.next, { call: 'go', input: { epoch: r.epoch, target: 'yellow' }, why: read.body.next.why });

  const paused = await r.post('menu', { epoch: r.epoch, action: 'pause' });
  assert.equal(paused.body.menu_action.paused, true);
  assert.equal(paused.body.screen, 'pause_menu');
  assert.equal(paused.body.menu.mission, 'OVERNIGHT CHARGES');
  assert.deepEqual(paused.body.next.input, { epoch: r.epoch, action: 'resume' });
  assert.equal((await r.post('go', { epoch: r.epoch, target: 'forward' })).status, 409);
  const resumed = await r.post('menu', { epoch: r.epoch, action: 'resume' });
  assert.equal(resumed.body.menu_action.resumed, true);
  assert.equal(resumed.body.screen, 'gameplay');
  assert.equal((await r.post('menu', { epoch: r.epoch, action: 'quit' })).status, 400);
});

const pauseMenu = ['CHAPTER 2', 'OVERNIGHT CHARGES', 'Map', 'Game', 'Store', 'Help', 'Photo Studio', 'Settings', 'SELECT BACK'];

test('the idle camera is not a cutscene: it reads as idle_camera, next nudges it, and go wakes it', async t => {
  const r = await inWorld(t, { bearing: 10 });
  r.ocr.script.subtitle = () => r.world.idle ? ['PHOTO STUDIO SEI'] : [];
  r.world.idle = true;
  assert.ok(await until(async () => (await r.post('state')).body.screen === 'idle_camera'), 'the hint bar marks the idle camera');
  r.world.letterbox = true;
  await sleep(800);
  const idle = await r.post('state');
  assert.equal(idle.body.screen, 'idle_camera');
  assert.equal(idle.body.compass, null);
  assert.match(idle.body.summary, /^screen: idle_camera/);
  assert.deepEqual(idle.body.next.input, { epoch: r.epoch, button: 'RightThumbXAxis', value: 0.3, duration_ms: 150 });
  const types = idle.body.events.map(event => event.type);
  assert.ok(!types.includes('subtitle') && !types.includes('cutscene_started'), types.join());
  const waited = await r.post('wait', { epoch: r.epoch, for: ['cutscene_end'], timeout_ms: 500 });
  assert.equal(waited.body.wait.trigger.type, 'not_in_cutscene');

  const go = await r.post('go', { epoch: r.epoch, target: 'yellow', wait_ms: 1500 });
  assert.equal(go.status, 200, JSON.stringify(go.body));
  assert.equal(go.body.task.status, 'moving', JSON.stringify(go.body.task));
  assert.ok(pads(r.fake).some(pad => pad.RightThumbXAxis > 0 && !pad.LeftThumbYAxis), 'a camera nudge first');
  assert.ok(go.body.events.some(event => event.type === 'screen_changed' && event.from === 'idle_camera' && event.to === 'gameplay'));
  await r.post('stop', { epoch: r.epoch });
});

test('a silent letterboxed idle camera with no hint bar reads as idle_camera, and a cutscene that talks again is one', async t => {
  const r = await inWorld(t, { bearing: 10 }, { quietIdleMs: 1500 });
  let line = [];
  r.ocr.script.subtitle = () => line;
  r.world.idle = true;
  r.world.letterbox = true;
  r.world.stuckIdle = true;
  assert.ok(await until(async () => (await r.post('state', { watch: true })).body.screen === 'cutscene'), 'first it looks like a cutscene');
  line = ['rad'];
  assert.ok(await until(async () => (await r.post('state', { watch: true })).body.screen === 'idle_camera'), 'silence makes it the idle camera');
  const idle = (await r.post('state')).body;
  assert.equal(idle.next.input.button, 'RightThumbXAxis', 'next nudges the camera');
  const types = idle.events.map(event => event.type);
  assert.ok(types.includes('cutscene_started') && types.includes('cutscene_ended'), types.join());
  assert.ok(types.indexOf('cutscene_ended') > types.indexOf('cutscene_started'));
  assert.equal((await r.post('state')).body.screen, 'idle_camera', 'a one-word fragment does not undo it');

  line = ['We should get going before they close.'];
  assert.ok(await until(async () => (await r.post('state', { watch: true })).body.screen === 'cutscene'), 'a spoken line makes it a cutscene again');
  const talking = (await r.post('state')).body;
  assert.equal(talking.next.call, 'wait');
  assert.ok(talking.events.some(event => event.type === 'screen_changed' && event.from === 'idle_camera' && event.to === 'cutscene'));
  assert.ok(talking.events.some(event => event.type === 'cutscene_started'));
  assert.ok(talking.events.some(event => event.type === 'subtitle' && /get going/.test(event.text)));
});

test('two markers of one colour on a still camera are not a person at the controller, and a turn is', async t => {
  const r = await inWorld(t, { color: 'pink', bearing: -73, twin: 123 });
  const heard = [];
  let markers = [];
  const watch = async () => {
    const body = (await r.post('state', { watch: true })).body;
    heard.push(...body.events.map(event => event.type));
    markers = body.compass?.markers ?? [];
    return heard.includes('human_input_suspected');
  };
  await watch();
  assert.deepEqual(markers.map(marker => marker.color), ['pink', 'pink'], JSON.stringify(markers));
  assert.equal(await until(watch, 2500), false, 'nobody touched the controller: ' + heard.join());
  // Someone turns the camera 30° by hand: both markers shift together.
  r.world.bearing += 30;
  assert.ok(await until(watch), 'a hand turn is still caught: ' + heard.join());
});

test('the camera settling just after the agent stops its own task is not a person at the controller', async t => {
  const r = await inWorld(t, { color: 'pink', bearing: 20 }, { inputGraceMs: 2500 });
  const heard = [];
  const watch = async () => {
    heard.push(...(await r.post('state', { watch: true })).body.events.map(event => event.type));
    return heard.includes('human_input_suspected');
  };
  assert.equal((await r.post('go', { epoch: r.epoch, target: 'forward', wait_ms: 300 })).status, 200);
  // The task runs well past the go call, as live (27 s), so only its own input can cover the stop.
  await sleep(3000);
  const stop = await r.post('stop', { epoch: r.epoch });
  assert.equal(stop.body.stopped_task?.reason, 'stopped_by_agent', JSON.stringify(stop.body));
  // Live, the car coasted and the camera swung back behind it a second after stop.
  await sleep(1000);
  r.world.bearing += 20;
  assert.equal(await until(watch, 2500), false, 'the stop was our own input: ' + heard.join());
  r.world.bearing += 30;
  assert.ok(await until(watch), 'a hand turn after the grace is still caught: ' + heard.join());
});

test('the game swinging the camera back as it hands control over after a menu or cutscene is not a person', async t => {
  const r = await inWorld(t, { color: 'pink', bearing: 20 }, { handBackMs: 5000 });
  const heard = [];
  const screen = async () => {
    const body = (await r.post('state', { watch: true })).body;
    heard.push(...body.events.map(event => event.type));
    return body.screen;
  };
  const watch = async () => (await screen(), heard.includes('human_input_suspected'));
  r.world.paused = true;
  assert.ok(await until(async () => await screen() !== 'gameplay'), 'the pause screen is not gameplay');
  r.world.paused = false;
  assert.ok(await until(async () => await screen() === 'gameplay'), 'back to gameplay');
  // Live, the camera swung behind the player 5 s after a cutscene ended, nearly a minute after the last input.
  await sleep(2000);
  r.world.bearing += 20;
  assert.equal(await until(watch, 3000), false, 'the game moved the camera: ' + heard.join());
  await sleep(1500);
  r.world.bearing += 30;
  assert.ok(await until(watch), 'a hand turn once the game has settled is still caught: ' + heard.join());
});

test('with the compass hidden, a person turning the camera is still caught, and walking forward or a still scene is not', async t => {
  const r = await startReceiver(t, { world: { compass: false }, personQuietMs: 1500, takeCheckMs: 1500 });
  const { epoch } = (await r.post('state')).body;
  assert.ok(await until(async () => (await r.post('state')).body.screen === 'gameplay'), 'the world reads as gameplay');
  const world = r.streams[0].world;
  const heard = [];
  const watch = async () => {
    heard.push(...(await r.post('state', { watch: true })).body.events.map(event => event.type));
    return heard.includes('human_input_suspected');
  };
  assert.equal(await until(watch, 2000), false, 'a still scene: ' + heard.join());
  // The player walking straight ahead changes the picture without panning it.
  const walk = setInterval(() => { world.progress += 6; }, 100);
  assert.equal(await until(watch, 2500), false, 'walking forward: ' + heard.join());
  clearInterval(walk);
  // Live, a take went through while the compass was empty and the person had the controller.
  const turn = setInterval(() => { world.heading += 1.5; }, 100);
  t.after(() => clearInterval(turn));
  const contested = await r.post('control', { epoch, action: 'take' });
  assert.equal(contested.body.state, 'person_playing', JSON.stringify(contested.body));
  assert.ok(await until(watch), 'the hand turn is said: ' + heard.join());
  const said = (await r.post('state')).body;
  assert.equal(said.control.owner, 'person');
  clearInterval(turn);
});

test('read_mission wakes the idle camera, and presses Menu again when the first press only ended it', async t => {
  const r = await inWorld(t);
  r.ocr.script.screen = () => r.world.paused ? pauseMenu : [];
  // The hint bar was never read, so nothing knows the idle camera is up: the first Menu press is swallowed.
  r.world.idle = true;
  await sleep(500);
  const read = await r.post('menu', { epoch: r.epoch, action: 'read_mission' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(read.body.menu_action, { action: 'read_mission', chapter: 2, mission: 'OVERNIGHT CHARGES', resumed: true });
  assert.equal(pads(r.fake).filter((pad, i, all) => pad.Menu && !all[i - 1]?.Menu).length, 2, 'Menu pressed twice');
  assert.equal(r.world.paused, false);
});

test('a pause menu that never comes is a 409 with the screen named, not a gateway error', async t => {
  const r = await inWorld(t);
  r.ocr.script.screen = () => [];
  r.world.idle = true;
  r.world.stuckIdle = true;
  const read = await r.post('menu', { epoch: r.epoch, action: 'pause' });
  assert.equal(read.status, 409, JSON.stringify(read.body));
  assert.match(read.body.reason, /pause menu did not appear \(the screen is gameplay\)/);
});

test('the agent plays only after taking the controller, and a person picking theirs up takes it back until they hand it over', async t => {
  const r = await startReceiver(t, { world: { color: 'pink', bearing: 20 }, inputGraceMs: 500, personQuietMs: 1500, takeCheckMs: 1500 });
  const first = (await r.post('state')).body;
  const { epoch } = first;
  assert.ok(await until(async () => (await r.post('state')).body.screen === 'gameplay'), 'the world reads as gameplay');
  const world = r.streams[0].world;
  const fresh = (await r.post('state')).body;
  assert.deepEqual(fresh.control, { owner: 'none', person_input_s_ago: null });
  assert.equal(fresh.next.call, 'control');
  const refused = await r.post('press', { epoch, button: 'A' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.state, 'no_control');

  // A person turning the camera during the take check keeps the controller theirs.
  setTimeout(() => { world.bearing += 30; }, 200);
  const contested = await r.post('control', { epoch, action: 'take' });
  assert.equal(contested.status, 409, JSON.stringify(contested.body));
  assert.equal(contested.body.state, 'person_playing');
  assert.match(contested.body.reason, /put the controller down/);
  assert.equal((await r.post('state')).body.control.owner, 'person');

  // Once they have been hands-off long enough, the agent takes it and plays.
  await sleep(1700);
  const taken = await r.post('control', { epoch, action: 'take' });
  assert.equal(taken.body.control_action, 'taken', JSON.stringify(taken.body));
  assert.equal((await r.post('hold', { epoch, inputs: [{ button: 'LeftTrigger', value: 0.4, ttl_ms: 5000 }] })).status, 200);
  await r.post('release', { epoch });
  await sleep(800);

  // The person picks up their controller while the agent is hands-off: every input is refused from then on.
  world.bearing += 30;
  const heard = [];
  assert.ok(await until(async () => {
    const body = (await r.post('state', { watch: true })).body;
    heard.push(...body.events.map(event => event.type));
    return heard.includes('person_took_control');
  }), heard.join());
  const after = (await r.post('state')).body;
  assert.equal(after.control.owner, 'person');
  assert.deepEqual(after.controller.held, []);
  assert.deepEqual(after.next.input, { epoch, watch: true });
  for (const [op, input] of [['press', { button: 'A' }], ['go', { target: 'pink' }], ['interact', { button: 'A' }],
    ['menu', { action: 'pause' }], ['hold', { inputs: [{ button: 'A', value: 1 }] }]]) {
    const answer = await r.post(op, { epoch, ...input });
    assert.equal(answer.status, 409, op);
    assert.equal(answer.body.state, 'person_playing', op);
  }
  assert.equal((await r.post('menu', { action: 'read_screen' })).status, 200, 'reading the screen needs no controller');
  assert.equal((await r.post('control', { epoch, action: 'take' })).body.state, 'person_playing', 'too soon after their input');
  await sleep(1700);
  assert.equal((await r.post('control', { epoch, action: 'take' })).body.control_action, 'taken');
  const given = await r.post('control', { epoch, action: 'give' });
  assert.equal(given.body.control.owner, 'none');
  assert.equal((await r.post('press', { epoch, button: 'A' })).body.state, 'no_control');
});

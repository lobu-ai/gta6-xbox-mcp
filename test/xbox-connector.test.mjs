import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import XboxConnector from '../connector/xbox-mcp.connector.ts';
import { goTargets, menuActions, stopReasons } from '../src/autopilot.mjs';
import { padInputs } from '../src/xbox-pad.mjs';
import { waitFor } from '../src/xbox-receiver.mjs';
import { startReceiver } from './xbox-receiver-fixture.mjs';

async function setup(t, options) {
  const r = await startReceiver(t, options);
  const config = { receiver_origin: r.url };
  // A new connector instance on every call: no session affinity in the connector. The credential is the caller's
  // Microsoft access token (in Lobu, a placeholder swapped into the Authorization header on the way out).
  const call = (actionKey, input = {}, overrides = config, credentials = { accessToken: r.token }) => new XboxConnector().execute({
    actionKey, input, config: overrides, run: { id: randomUUID() }, credentials,
  });
  const read = async (...args) => {
    const result = await call(...args);
    assert.equal(result.success, true, result.error);
    return result.output;
  };
  return { ...r, config, call, read };
}

function jpegSize(output) {
  assert.equal(output.base64, undefined);
  assert.equal(output.attachments.length, 1);
  const [attachment] = output.attachments;
  assert.equal(attachment.filename, 'xbox-look.jpg');
  assert.equal(attachment.mime_type, 'image/jpeg');
  const jpeg = Buffer.from(attachment.data, 'base64');
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  assert.equal(jpeg.length, output.look.image_bytes);
  const startOfFrame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(startOfFrame > 0);
  return { width: jpeg.readUInt16BE(startOfFrame + 7), height: jpeg.readUInt16BE(startOfFrame + 5) };
}

test('the connector exposes state, look, wait, the autopilot and controller actions, and points to the copilot skill', () => {
  const { definition } = new XboxConnector();
  assert.equal(definition.version, '0.6.4');
  const [auth] = definition.authSchema.methods;
  assert.equal(definition.authSchema.methods.length, 1);
  assert.equal(auth.type, 'oauth');
  assert.equal(auth.provider, 'microsoft');
  assert.equal(auth.scope, 'connection');
  assert.deepEqual(auth.requiredScopes, ['XboxLive.signin', 'XboxLive.offline_access']);
  assert.match(auth.authorizationUrl, /^https:\/\/login\.microsoftonline\.com\/consumers\//);
  assert.deepEqual(Object.keys(definition.optionsSchema.properties), ['console_name', 'receiver_origin']);
  assert.match(definition.description, /Remote features/);
  assert.ok(definition.description.length <= 160);
  const tools = definition.actions;
  assert.deepEqual(Object.keys(tools), ['status', 'state', 'look', 'wait', 'control', 'go', 'interact', 'menu', 'stop', 'press', 'guide', 'hold',
    'release', 'disconnect']);
  assert.match(tools.state.description, /xbox-live-copilot/);
  for (const name of ['status', 'state', 'look', 'wait']) assert.equal(tools[name].kind, 'read');
  for (const name of ['control', 'go', 'interact', 'menu', 'stop', 'press', 'guide', 'hold', 'release', 'disconnect']) assert.equal(tools[name].kind, 'write');
  for (const name of ['state', 'look', 'wait', 'stop', 'release']) assert.deepEqual(tools[name].inputSchema.required, [], name);
  assert.deepEqual(tools.go.inputSchema.required, ['epoch', 'target']);
  assert.deepEqual(tools.interact.inputSchema.required, ['epoch']);
  assert.deepEqual(tools.menu.inputSchema.required, ['action']);
  assert.deepEqual(tools.press.inputSchema.required, ['epoch', 'button']);
  assert.deepEqual(tools.guide.inputSchema.required, ['epoch', 'control_key']);
  assert.deepEqual(tools.hold.inputSchema.required, ['epoch', 'inputs']);
  // The schema offers exactly what the receiver accepts.
  const props = name => tools[name].inputSchema.properties;
  assert.deepEqual(new Set(props('press').button.enum), new Set(padInputs));
  assert.deepEqual(new Set(props('interact').button.enum), new Set(padInputs));
  assert.ok(!props('hold').inputs.items.properties.button.enum.includes('Nexus'));
  assert.equal(props('hold').inputs.maxItems, 4);
  assert.equal(props('hold').inputs.items.properties.ttl_ms.maximum, 10000);
  assert.deepEqual(props('go').target.enum, [...goTargets]);
  assert.deepEqual(props('go').stop_on.items.enum, [...stopReasons]);
  assert.deepEqual(props('menu').action.enum, [...menuActions]);
  assert.deepEqual(props('wait').for.items.enum, [...waitFor]);
  assert.equal(props('wait').timeout_ms.maximum, 14000);
  assert.equal(props('go').wait_ms.maximum, 14000);
  for (const name of ['wait', 'go', 'interact', 'menu', 'press', 'hold']) assert.equal(props(name).image.type, 'boolean', name);
  assert.match(tools.state.description, /bearing_deg/);
  assert.match(tools.look.description, /oldest first/);
  assert.match(tools.go.description, /lease_expired/);
  assert.match(tools.menu.description, /never restarts, quits or loads/);
  assert.match(tools.hold.description, /replaces everything held/);
});

test('a first state answers connecting, then state reads text, look returns a JPEG, and inputs return images only when asked', async t => {
  const f = await setup(t, { connectMs: 1500 });
  assert.equal((await f.read('status')).state, 'idle');
  const first = await f.read('state');
  assert.equal(first.state, 'connecting');
  assert.equal(first.retry_after_ms, 3000);
  assert.match(first.message, /call state or look again in about 3 seconds/i);
  await sleep(700);
  const state = await f.read('state');
  assert.equal(state.state, 'connected');
  assert.match(state.summary, /^screen: /);
  assert.ok(Array.isArray(state.events));
  assert.equal(state.attachments, undefined, 'state is text only');
  const look = await f.read('look');
  assert.equal(look.look.frames.length, 1);
  assert.deepEqual(jpegSize(look), { width: 640, height: 380 });
  const { epoch } = look;

  // The agent starts without the controller; the refusal tells it how to get it.
  assert.match((await f.call('press', { epoch, button: 'A' })).error, /call control with action take/);
  const driver = await f.read('control', { epoch, action: 'take' });
  assert.equal(driver.control.owner, 'agent');
  const { control_key } = driver;
  assert.match((await f.call('press', { epoch, button: 'A' })).error, /Another session has the controller/);
  const press = await f.read('press', { epoch, control_key, button: 'A', duration_ms: 80 });
  assert.equal(press.completed, true);
  assert.equal(press.attachments, undefined);
  const pressed = await f.read('press', { epoch, control_key, button: 'B', duration_ms: 60, image: true });
  assert.deepEqual(jpegSize(pressed), { width: 640, height: 380 });

  const hold = await f.read('hold', { epoch, control_key, inputs: [{ button: 'RightTrigger', value: 0.7, ttl_ms: 2000 }, { button: 'LeftThumbXAxis', value: 0.3 }] });
  assert.deepEqual(Object.keys(hold.held), ['RightTrigger', 'LeftThumbXAxis']);
  assert.deepEqual(hold.controller.held, ['RightTrigger', 'LeftThumbXAxis']);

  // wait ends early on a visible change and attaches the screen when asked.
  setTimeout(() => f.streams[0].show(210), 200);
  const waited = await f.read('wait', { epoch, control_key, for: ['change'], timeout_ms: 2000, image: true });
  assert.equal(waited.wait.trigger.type, 'change');
  assert.ok(jpegSize(waited).width >= 640);

  assert.deepEqual((await f.read('release', { epoch, control_key })).released, ['RightTrigger', 'LeftThumbXAxis']);
  const fake = f.streams[0];
  assert.ok(fake.packets.some(packet => packet.A === 1));
  assert.ok(fake.packets.some(packet => packet.RightTrigger === 0.7 && packet.LeftThumbXAxis === 0.3));
  // Receiver refusals reach the agent as their reason.
  assert.match((await f.call('press', { epoch, control_key, button: 'Nexus' })).error, /Xbox button is not allowed/);
  assert.match((await f.call('press', { epoch: randomUUID(), button: 'A' })).error, /call state or look again/);
  assert.match((await f.call('wait', { control_key, for: ['bogus'] })).error, /for must/);
  assert.equal((await f.read('disconnect', { control_key })).state, 'idle');
  assert.equal(fake.closed(), true);
});

test('Guide is account-scoped and sends one short standalone press through the connector', async t => {
  const playerTag = createHash('sha256').update('uhs-player').digest('hex').slice(0, 10);
  const f = await setup(t, { guideTenants: new Set([playerTag]) });
  const other = await f.postAs('other', 'state');
  assert.equal(other.status, 200);
  assert.equal((await f.postAs('other', 'guide', { epoch: other.body.epoch })).status, 403);
  assert.ok(!f.streams[0].packets.some(packet => packet.Nexus));

  const { epoch } = await f.read('state');
  assert.match((await f.call('guide', { epoch })).error, /do not have the controller/);
  const { control_key } = await f.read('control', { epoch, action: 'take' });
  assert.match((await f.call('guide', { epoch, control_key: randomUUID() })).error, /Another session/);
  assert.match((await f.call('guide', { epoch, control_key, duration_ms: 1000 })).error, /invalid request/);
  await f.read('hold', { epoch, control_key, inputs: [{ button: 'RightTrigger', value: 0.8 }] });
  const guide = await f.read('guide', { epoch, control_key });
  assert.equal(guide.pressed, 'Nexus');
  assert.equal(guide.duration_ms, 100);
  assert.equal(guide.completed, true);
  assert.deepEqual(guide.controller.held, []);

  const packets = f.streams[1].packets.filter(packet => !packet.meta);
  const firstGuide = packets.findIndex(packet => packet.Nexus === 1);
  assert.ok(firstGuide > 0);
  assert.ok(!packets[firstGuide - 1].RightTrigger);
  assert.ok(packets.filter(packet => packet.Nexus).every(packet => !packet.RightTrigger));
  assert.ok(!packets.at(-1).Nexus);
});

test('through the connector, go walks to a marker until a prompt shows, interact uses it, and menu reads the mission', async t => {
  const f = await setup(t, { world: { bearing: 40 } });
  await f.read('state');
  let state;
  for (let i = 0; i < 40 && state?.screen !== 'gameplay'; i++) { await sleep(100); state = await f.read('state'); }
  assert.equal(state.screen, 'gameplay');
  assert.equal(state.compass.markers[0].color, 'yellow');
  assert.equal(state.next.call, 'control');
  const { control_key } = await f.read('control', { epoch: state.epoch, action: 'take' });
  const world = f.streams[0].world;
  f.ocr.script.prompt = () => world.prompt ? ['LINDA LT'] : [];
  setTimeout(() => { world.prompt = true; }, 900);
  const go = await f.read('go', { epoch: state.epoch, control_key, target: 'yellow', wait_ms: 5000 });
  assert.equal(go.task.status, 'arrived', JSON.stringify(go.task));
  assert.match(go.task.reason, /^prompt: LINDA/);
  assert.ok(Math.abs(world.bearing) < 10, `turned toward the marker, bearing ${world.bearing}`);
  assert.match(go.summary, /prompt: "LINDA" \[LeftTrigger\]/);

  assert.match((await f.call('interact', { epoch: state.epoch, control_key, expect: 'Bob' })).error, /prompt says "LINDA"/);
  const used = await f.read('interact', { epoch: state.epoch, control_key, expect: 'Linda', hold_ms: 100 });
  assert.equal(used.interact.pressed, 'LeftTrigger');
  assert.match((await f.call('go', { epoch: state.epoch, control_key, target: 'teal' })).error, /target must be one of/);

  f.ocr.script.screen = () => world.paused ? ['CHAPTER 2', 'OVERNIGHT CHARGES', 'Map', 'Game', 'Store', 'Help', 'Settings'] : [];
  const read = await f.read('menu', { epoch: state.epoch, control_key, action: 'read_mission' });
  assert.deepEqual(read.menu_action, { action: 'read_mission', chapter: 2, mission: 'OVERNIGHT CHARGES', resumed: true });
  assert.equal(world.paused, false);
  assert.equal(read.mission.name, 'OVERNIGHT CHARGES');
  const stopped = await f.read('stop', { control_key });
  assert.deepEqual(stopped.released, []);
});

test('with the native minimap crop visible, a look adds the enlarged map cell and a timeline of every scene', async t => {
  const f = await setup(t, { minimap: true });
  const first = await f.read('look');
  assert.equal(first.look.map_cell, true);
  assert.deepEqual(jpegSize(first), { width: 1280, height: 380 });
  await sleep(300);
  f.streams[0].show(200);
  await sleep(500);
  const output = await f.read('look', { epoch: first.epoch });
  const { look } = output;
  assert.equal(look.frames.length, 2);
  const cells = look.frames.length + 1;
  assert.deepEqual(jpegSize(output), { width: cells <= 4 ? 1280 : 1920, height: cells <= 2 ? 380 : 760 });
  assert.ok(look.timeline.some(scene => scene.sudden), 'the cut is sudden');
  assert.deepEqual(look.timeline.map(scene => scene.tile).filter(Boolean), look.frames.map((_, i) => i + 1));
  assert.equal(look.timeline.reduce((sum, scene) => sum + scene.frames, 0), look.frames_seen);
});

test('a connect failure reaches the agent with the reason to tell the person at the console', async t => {
  const f = await setup(t, { connectError: 'console_busy' });
  const result = await f.call('look');
  assert.equal(result.success, false);
  assert.match(result.error, /Another remote play client is streaming/);
  assert.equal((await f.read('status')).last_error.code, 'console_busy');
});

test('a missing sign-in asks to connect the account, and a proxy error page reads as a receiver to call again', async t => {
  const f = await setup(t);
  for (const credentials of [null, {}, { accessToken: '' }, { accessToken: 'short' }])
    assert.match((await f.call('status', {}, undefined, credentials)).error, /Connect your Microsoft account/);
  assert.match((await f.call('status', {}, undefined, { accessToken: 'x'.repeat(40) })).error, /Reconnect your Microsoft account/);
  assert.match((await f.call('status', {}, { receiver_origin: 'https://evil.example.com' })).error, /configuration is invalid/);
  assert.match((await f.call('status', {}, { ...f.config, console_name: 'a'.repeat(65) })).error, /configuration is invalid/);
  assert.equal(f.connects(), 0);
  assert.match((await f.call('flight_step')).error, /Unknown action/);
  const proxy = createServer((req, res) => { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('no available server'); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const result = await f.call('look', {}, { receiver_origin: `http://127.0.0.1:${proxy.address().port}` });
  assert.equal(result.success, false);
  assert.match(result.error, /did not answer \(HTTP 503\).*call state again/)
});

test('the console option reaches the receiver and a console choice failure names the consoles', async t => {
  const f = await setup(t, { connectError: 'console_choice', connectDetails: { consoles: ['Den', 'Wohnzimmer Süd'] } });
  const result = await f.call('look', {}, { ...f.config, console_name: 'Wohnzimmer Süd' });
  assert.equal(result.success, false);
  assert.match(result.error, /More than one console is on.*Consoles: Den, Wohnzimmer Süd\./);
  assert.equal(f.connected[0].consoleName, 'Wohnzimmer Süd');
});

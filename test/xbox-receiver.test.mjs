import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { minimapVisible } from '../src/xbox-look.mjs';
import { drawMinimapCard, drawSubtitle, scene, startReceiver } from './xbox-receiver-fixture.mjs';

const until = async (check, ms = 3000) => {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(50)) if (await check()) return true;
  return false;
};

const inputs = ({ at, ...value }) => value;
const sent = fake => fake.packets.filter(packet => !packet.meta).map(inputs);

async function connected(t, options) {
  const r = await startReceiver(t, options);
  const look = await r.post('look');
  assert.equal(look.status, 200, JSON.stringify(look.body));
  const taken = await r.post('control', { epoch: look.body.epoch, action: 'take' });
  assert.equal(taken.body.control_action, 'taken', JSON.stringify(taken.body));
  return { ...r, epoch: look.body.epoch, fake: r.streams[0], first: look.body };
}

test('status never connects, and release with no stream is a no-op', async t => {
  const r = await startReceiver(t);
  const { status, body } = await r.post('status');
  assert.equal(status, 200);
  assert.equal(body.state, 'idle');
  assert.equal(body.epoch, null);
  assert.deepEqual(await r.post('release'), { status: 200, body: { state: 'idle', released: [] } });
  assert.equal(r.connects(), 0);
});

test('the first look starts the stream and answers connecting; the next look returns a JPEG without legacy flight HUD', async t => {
  const r = await startReceiver(t, { connectMs: 1500 });
  const first = await r.post('look');
  assert.equal(first.status, 202);
  assert.deepEqual(first.body, { state: 'connecting', retry_after_ms: 3000, reason: 'connecting' });
  assert.equal((await r.post('status')).body.state, 'connecting');
  await sleep(700);
  const { status, body } = await r.post('look');
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.state, 'connected');
  assert.match(body.epoch, /^[a-f0-9-]{36}$/);
  assert.equal(body.mime, 'image/jpeg');
  const jpeg = Buffer.from(body.base64, 'base64');
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.length, body.look.image_bytes);
  assert.equal(body.look.frames.length, 1, 'an unchanged screen is one tile');
  assert.equal(body.look.map_cell, false);
  assert.equal(body.look.frames[0].hud, undefined, 'legacy flight HUD telemetry removed');
  assert.equal(body.look.timeline[0].hud, undefined);
  // Every connected reply carries what the receiver reads off the screen.
  assert.equal(typeof body.summary, 'string');
  assert.match(body.summary, /^screen: /);
  assert.ok(Array.isArray(body.events));
  assert.equal(body.task, null);
  assert.deepEqual(body.controller, { held: [], pressing: null, auto_release: null });
  assert.equal(r.connects(), 1);
  // The virtual controller is added once and left neutral.
  const fake = r.streams[0];
  assert.deepEqual(fake.control, [{ message: 'gamepadChanged', gamepadIndex: 0, wasAdded: true }]);
  assert.ok(fake.packets[0].meta);
  assert.deepEqual(sent(fake), [{}]);
  const state = (await r.post('status')).body;
  assert.equal(state.state, 'connected');
  assert.equal(state.epoch, body.epoch);
  assert.equal(state.controller.registered, true);
  assert.ok(state.idle_disconnect_in_s > 290);
  assert.equal(state.text_reading.available, true);
  // A stale epoch on a read is harmless: the reply carries the current one.
  const again = await r.post('look', { epoch: randomUUID() });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.epoch, body.epoch);
});

test('MAP cell is gated on minimap visibility so cutscenes and mapless frames do not waste a tile', async t => {
  assert.equal(minimapVisible(scene(95, false)), false, 'flat cutscene frame has no minimap');
  assert.equal(minimapVisible(drawMinimapCard(scene(95, false))), true, 'land minimap card detected');
  // Letterbox cutscene bar (horizontal edge only, no right border) is rejected.
  const letterbox = scene(95, false);
  for (let y = 290; y < 360; y++) letterbox.fill(10, y * 640 * 3, (y + 1) * 640 * 3);
  assert.equal(minimapVisible(letterbox), false, 'letterbox bar is not a minimap');

  const r = await connected(t, { minimap: true, minimapOnScreen: false });
  assert.equal(r.first.look.map_cell, false, 'MAP cell suppressed when minimap is hidden on screen');
  r.fake.setMinimapVisible(true);
  await sleep(200);
  const visible = await r.post('look', { epoch: r.epoch });
  assert.equal(visible.body.look.map_cell, true, 'MAP cell included once minimap appears');
});

test('a look covers each scene since the previous look and captures subtitles', async t => {
  const r = await connected(t, { minimap: true });
  assert.equal(r.first.look.map_cell, true);
  r.fake.setSubtitle(drawSubtitle([[120, 360, 30]]));
  await sleep(300);
  r.fake.show(200);
  r.fake.setSubtitle(drawSubtitle([[200, 500, 30], [160, 420, 50]]));
  await sleep(350);
  const { body } = await r.post('look', { epoch: r.epoch });
  assert.equal(body.look.frames.length, 2);
  assert.equal(body.look.subtitles.length, 2);
  assert.ok(body.look.timeline.some(scene => scene.sudden));
  assert.deepEqual(body.look.timeline.map(scene => scene.tile).filter(Boolean), [1, 2]);
  body.look.timeline.forEach((scene, i) => {
    assert.ok(scene.seconds_before_look[0] >= scene.seconds_before_look[1]);
    if (i) assert.ok(scene.seconds_before_look[0] < body.look.timeline[i - 1].seconds_before_look[1]);
  });
});

test('wait returns on the events asked for, on visible change, or on timeout', async t => {
  const r = await connected(t);
  setTimeout(() => r.fake.show(210), 220);
  const onCut = await r.post('wait', { epoch: r.epoch, for: ['change'], timeout_ms: 2000 });
  assert.equal(onCut.status, 200, JSON.stringify(onCut.body));
  assert.equal(onCut.body.wait.trigger.type, 'change');
  assert.ok(onCut.body.wait.waited_ms < 1500, String(onCut.body.wait.waited_ms));
  assert.equal(onCut.body.base64, undefined, 'no image unless asked');

  const quiet = await r.post('wait', { timeout_ms: 500, image: true });
  assert.equal(quiet.body.wait.trigger.type, 'timeout');
  assert.ok(quiet.body.wait.waited_ms >= 450);
  assert.equal(quiet.body.mime, 'image/jpeg');
  assert.equal(Buffer.from(quiet.body.base64, 'base64').readUInt16BE(0), 0xffd8);

  // Nothing to wait for: answers at once.
  const none = await r.post('wait', { for: ['task_end'], timeout_ms: 5000 });
  assert.equal(none.body.wait.trigger.type, 'no_task_running');
  assert.ok(none.body.wait.waited_ms < 200);

  for (const bad of [{ timeout_ms: 100 }, { timeout_ms: 20000 }, { for: ['bogus'] }, { for: [] }, { image: 'yes' }])
    assert.equal((await r.post('wait', bad)).status, 400, JSON.stringify(bad));
});

test('a press holds one input for its duration, returns to neutral, and returns an image only when asked', async t => {
  const r = await connected(t);
  const { status, body } = await r.post('press', { epoch: r.epoch, button: 'A', duration_ms: 150 });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.pressed, 'A');
  assert.equal(body.value, 1);
  assert.equal(body.duration_ms, 150);
  assert.equal(body.completed, true);
  assert.equal(body.base64, undefined);
  assert.equal(typeof body.summary, 'string');

  const withImage = await r.post('press', { epoch: r.epoch, button: 'A', duration_ms: 60, image: true });
  assert.equal(withImage.status, 200);
  assert.equal(withImage.body.mime, 'image/jpeg');
  assert.equal(Buffer.from(withImage.body.base64, 'base64').readUInt16BE(0), 0xffd8);

  const pressed = r.fake.packets.filter(packet => packet.A === 1);
  assert.ok(pressed.length >= 3, 'the press is resent while held');
  assert.deepEqual(sent(r.fake).at(-1), {});
  // Exact inputs only, and the Xbox button never.
  for (const bad of [{ button: 'Nexus' }, { button: 'A', value: 0.5 }, { button: 'LeftTrigger', value: -1 },
    { button: 'A', duration_ms: 5000 }, { button: 'A', image: 'bogus' }, { button: 'A', look: 'fast' }, { button: 'A', extra: 1 }])
    assert.equal((await r.post('press', { epoch: r.epoch, ...bad })).status, 400, JSON.stringify(bad));
  assert.match((await r.post('press', { epoch: r.epoch, button: 'Nexus' })).body.reason, /Xbox button is not allowed/);
  assert.match((await r.post('press', { button: 'A' })).body.reason, /epoch/);
  assert.equal((await r.post('press', { epoch: randomUUID(), button: 'A' })).status, 409);
  const first = r.post('press', { epoch: r.epoch, button: 'B', duration_ms: 300 });
  await sleep(50);
  assert.match((await r.post('press', { epoch: r.epoch, button: 'X' })).body.reason, /press is in progress/);
  assert.equal((await first).body.completed, true);
  assert.ok(!r.fake.packets.some(packet => packet.X || packet.Nexus));
});

test('holds combine, renew across look and wait when sustained, and expire when quiet', async t => {
  const r = await connected(t);
  const drive = await r.post('hold', { epoch: r.epoch, inputs: [
    { button: 'RightTrigger', value: 0.8, ttl_ms: 1500 }, { button: 'LeftThumbXAxis', value: -0.4, ttl_ms: 300 }] });
  assert.equal(drive.status, 200, JSON.stringify(drive.body));
  assert.deepEqual(Object.keys(drive.body.held), ['RightTrigger', 'LeftThumbXAxis']);
  assert.equal(drive.body.held.RightTrigger.renew, true, 'sustained hold auto-renews by default');
  assert.equal(drive.body.held.LeftThumbXAxis.renew, false, 'short steer nudge does not auto-renew');
  assert.equal(drive.body.base64, undefined);
  await sleep(120);
  assert.deepEqual(sent(r.fake).at(-1), { RightTrigger: 0.8, LeftThumbXAxis: -0.4 });
  await sleep(400);
  assert.deepEqual(sent(r.fake).at(-1), { RightTrigger: 0.8 }, 'the steer expired, the throttle stays');

  // Renewing via look extends RightTrigger past its original 1.5 s deadline.
  await sleep(500);
  const renewed = await r.post('look', { epoch: r.epoch });
  assert.deepEqual(renewed.body.renewed_holds, ['RightTrigger']);
  await sleep(800); // > 1.8 s after original hold, still active because look renewed it
  assert.deepEqual(sent(r.fake).at(-1), { RightTrigger: 0.8 }, 'sustained throttle survived past initial TTL via look renewal');

  const walk = await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'LeftThumbYAxis', value: -1 }] });
  assert.deepEqual(Object.keys(walk.body.held), ['LeftThumbYAxis']);
  assert.ok(walk.body.held.LeftThumbYAxis.ttl_ms > 1100, 'the default hold is 1.2 s');
  await sleep(100);
  assert.deepEqual(sent(r.fake).at(-1), { LeftThumbYAxis: -1 });
  const state = (await r.post('status')).body.controller;
  assert.deepEqual(Object.keys(state.held), ['LeftThumbYAxis']);
  assert.match((await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'A', value: 1 }, { button: 'A', value: 1 }] })).body.reason,
    /duplicate/);
  assert.equal((await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'A', value: 1, ttl_ms: 15000 }] })).status, 400);
  await sleep(1300);
  assert.deepEqual(sent(r.fake).at(-1), {});
  assert.deepEqual((await r.post('status')).body.controller.held, {});
});

test('release lets go of the named inputs or everything, and works without an epoch', async t => {
  const r = await connected(t);
  await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'RightTrigger', value: 1 }, { button: 'LeftThumbXAxis', value: 0.5 }] });
  const one = await r.post('release', { epoch: r.epoch, buttons: ['LeftThumbXAxis'] });
  assert.deepEqual(one.body.released, ['LeftThumbXAxis']);
  assert.deepEqual(one.body.controller.held, ['RightTrigger']);
  assert.deepEqual(sent(r.fake).at(-1), { RightTrigger: 1 });
  const all = await r.post('release');
  assert.deepEqual(all.body.released, ['RightTrigger']);
  assert.deepEqual(sent(r.fake).at(-1), {});
  assert.equal((await r.post('release', { buttons: ['Nexus'] })).status, 400);
});

test('stale video refuses new input and lets go of everything held', async t => {
  const r = await connected(t, { staleInputMs: 600 });
  await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'RightTrigger', value: 1, ttl_ms: 5000 }] });
  r.fake.freeze();
  await sleep(900);
  assert.deepEqual(sent(r.fake).at(-1), {});
  const state = (await r.post('status')).body.controller;
  assert.deepEqual(state.held, {});
  assert.equal(state.auto_release.reason, 'video stale');
  await sleep(700);
  const refused = await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'RightTrigger', value: 1 }] });
  assert.equal(refused.status, 409);
  assert.match(refused.body.reason, /video stale/);
  const packets = r.fake.packets.length;
  r.fake.resume();
  await sleep(100);
  assert.equal((await r.post('press', { epoch: r.epoch, button: 'A', duration_ms: 50 })).status, 200);
  assert.ok(r.fake.packets.length > packets);
});

test('inputs without a stream start one and ask for a look first', async t => {
  const r = await startReceiver(t, { connectMs: 300 });
  const press = await r.post('press', { epoch: randomUUID(), button: 'A' });
  assert.equal(press.status, 409);
  assert.match(press.body.reason, /call state or look first/);
  assert.equal(r.connects(), 1);
  await sleep(500);
  const { body } = await r.post('look');
  assert.equal(body.state, 'connected');
  assert.equal(r.connects(), 1);
});

test('a failed connect reports why and waits before trying again', async t => {
  const r = await startReceiver(t, { connectError: 'console_off', connectDetails: { power_state: 'ConnectedStandby' }, retryMs: 1500 });
  const first = await r.post('look');
  assert.equal(first.status, 503);
  assert.equal(first.body.state, 'retry_wait');
  assert.match(first.body.reason, /off or asleep/);
  assert.ok(first.body.retry_after_ms > 1000);
  assert.equal((await r.post('look')).status, 503);
  assert.equal(r.connects(), 1, 'no retry inside the backoff');
  const state = (await r.post('status')).body;
  assert.equal(state.state, 'retry_wait');
  assert.equal(state.last_error.code, 'console_off');
  assert.equal(state.last_error.power_state, 'ConnectedStandby');
  assert.ok(r.events.some(event => event.stage === 'connect_failed' && event.power_state === 'ConnectedStandby'));
  await sleep(1600);
  assert.equal((await r.post('look')).status, 503);
  assert.equal(r.connects(), 2);
});

test('an idle stream disconnects and removes the virtual controller', async t => {
  const r = await connected(t, { idleMs: 1200 });
  await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'A', value: 1, ttl_ms: 200 }] });
  for (let i = 0; i < 40 && (await r.post('status')).body.state !== 'idle'; i++) await sleep(100);
  const state = (await r.post('status')).body;
  assert.equal(state.state, 'idle');
  assert.equal(state.last_disconnect.reason, 'idle');
  assert.equal(r.fake.closed(), true);
  assert.deepEqual(r.fake.control.at(-1), { message: 'gamepadChanged', gamepadIndex: 0, wasAdded: false });
  assert.deepEqual(sent(r.fake).at(-1), {});
  assert.ok(r.events.some(event => event.stage === 'disconnecting' && event.controller_release === 'queued_to_peer'));
  // The next look reconnects with a new epoch.
  const { body } = await r.post('look');
  assert.equal(body.state, 'connected');
  assert.notEqual(body.epoch, r.epoch);
  assert.equal((await r.post('press', { epoch: r.epoch, button: 'A' })).status, 409);
});

test("the console's idle warning is answered with input no game sees, the stream stays, and a watcher hears of it", async t => {
  const r = await connected(t);
  const before = sent(r.fake).length;
  assert.equal(r.fake.idleWarning(), true);
  const [nudge, rest, ...more] = sent(r.fake).slice(before);
  assert.deepEqual(Object.keys(nudge), ['RightThumbXAxis']);
  assert.ok(nudge.RightThumbXAxis > 0.01 && nudge.RightThumbXAxis < 0.03, 'a 2 % stick deflection, inside every deadzone');
  assert.deepEqual([rest, more], [{}, []], 'then nothing held');
  const watched = (await r.post('state', { watch: true })).body;
  assert.equal(watched.state, 'connected');
  assert.equal(watched.epoch, r.epoch, 'same stream');
  assert.ok(watched.events.some(event => event.type === 'stream_idle_warning'));
  assert.ok(!watched.events.some(event => event.type === 'human_input_suspected'));

  // While a hold runs, the answer repeats what is held instead of letting go of it.
  await r.post('hold', { epoch: r.epoch, inputs: [{ button: 'LeftTrigger', value: 0.5, ttl_ms: 2000 }] });
  assert.equal(r.fake.idleWarning(), true);
  assert.deepEqual(Object.keys(sent(r.fake).at(-2)).sort(), ['LeftTrigger', 'RightThumbXAxis']);
  assert.deepEqual(sent(r.fake).at(-1), { LeftTrigger: 0.5 });
  await r.post('release', { epoch: r.epoch });
  assert.equal(r.fake.closed(), false);
});

test('a lost stream tears down within a second', async t => {
  const r = await connected(t);
  r.fake.kill();
  await sleep(1300);
  const state = (await r.post('status')).body;
  assert.equal(state.state, 'idle');
  assert.equal(state.last_disconnect.reason, 'stream_lost');
  assert.equal(r.fake.closed(), true);
});

test('disconnect ends a live stream, and a disconnect while connecting cancels the attempt', async t => {
  const r = await connected(t);
  const done = await r.post('disconnect');
  assert.equal(done.body.state, 'idle');
  assert.equal(done.body.last_disconnect.reason, 'operator');
  assert.equal(r.fake.closed(), true);

  const slow = await startReceiver(t, { connectMs: 1500 });
  assert.equal((await slow.post('look')).status, 202);
  await slow.post('disconnect');
  await sleep(800);
  assert.equal((await slow.post('status')).body.state, 'idle');
  assert.equal(slow.streams[0].closed(), true);
  assert.ok(slow.events.some(event => event.stage === 'connect_cancelled'));
});

test('the HTTP surface rejects browsers, missing or refused sign-ins, unknown routes and oversized bodies before acting', async t => {
  const r = await startReceiver(t);
  const route = op => r.url + '/v2/xbox/' + op;
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + r.token };
  const call = (op, init) => fetch(route(op), { method: 'POST', headers, body: '{}', ...init })
    .then(async response => ({ status: response.status, body: await response.json() }));
  for (const authorization of [undefined, 'Bearer', 'Bearer short', 'Basic ' + r.token, 'Bearer ' + 'x'.repeat(8193)]) {
    const missing = await call('look', { headers: { ...headers, authorization } });
    assert.equal(missing.status, 401, String(authorization).slice(0, 20));
    assert.equal(missing.body.state, 'sign_in_missing');
  }
  assert.equal(r.identifies(), 0, 'a malformed header never reaches Xbox Live');
  const refused = await call('look', { headers: { ...headers, authorization: 'Bearer ' + 'x'.repeat(64) } });
  assert.equal(refused.status, 401);
  assert.equal(refused.body.state, 'sign_in_refused');
  assert.match(refused.body.reason, /Reconnect your Microsoft account/);
  assert.equal((await call('status', { headers: { ...headers, authorization: 'Bearer ' + 'x'.repeat(64) } })).status, 401);
  assert.equal(r.identifies(), 1, 'a refused token is remembered');
  assert.equal((await call('look', { headers: { ...headers, origin: 'https://example.com' } })).status, 403);
  assert.equal((await call('flight_step')).status, 404);
  assert.equal((await call('look', { method: 'GET', body: undefined })).status, 405);
  assert.equal((await call('look', { headers: { ...headers, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('look', { body: JSON.stringify({ epoch: 'x'.repeat(5000) }) })).status, 413);
  assert.equal((await call('look', { body: '[' })).status, 400);
  assert.equal((await call('look', { body: '{"view":"flight"}' })).status, 400);
  for (const name of ['%E0%A4%A', '%0Aevil', encodeURIComponent('x'.repeat(65)), '%20'])
    assert.equal((await call('look', { headers: { ...headers, 'x-xbox-console': name } })).status, 400, name);
  assert.equal(r.connects(), 0);
  assert.equal(r.identifies(), 2, 'one sign-in for the valid token, reused on every call');
});

test('each Xbox account gets its own stream, controller and epoch, and reaches no other', async t => {
  const r = await startReceiver(t);
  const a = await r.postAs('ana', 'look');
  const b = await r.postAs('bo', 'look');
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.notEqual(a.body.epoch, b.body.epoch);
  assert.deepEqual(r.connected.map(entry => entry.tenant).sort(), ['uhs-ana', 'uhs-bo']);
  assert.deepEqual(r.connected.map(entry => entry.xsts).sort(), ['xsts-ana', 'xsts-bo'], 'each stream signs in as its own player');
  const [ana, bo] = ['uhs-ana', 'uhs-bo'].map(tenant => r.streams.find(fake => fake.tenant === tenant));

  // Ana's epoch means nothing on Bo's stream, and Ana's input reaches only Ana's console.
  assert.equal((await r.postAs('bo', 'press', { epoch: a.body.epoch, button: 'A', duration_ms: 50 })).status, 409);
  const boBefore = sent(bo).length;
  assert.equal((await r.postAs('ana', 'control', { epoch: a.body.epoch, action: 'take' })).body.control.owner, 'agent');
  assert.equal((await r.postAs('bo', 'state')).body.control.owner, 'none', 'taking Ana\'s controller gives nothing on Bo\'s');
  assert.equal((await r.postAs('ana', 'press', { epoch: a.body.epoch, button: 'A', duration_ms: 60 })).status, 200);
  assert.ok(sent(ana).some(packet => packet.A === 1));
  assert.ok(!sent(bo).slice(boBefore).some(packet => packet.A === 1));

  // Disconnecting one player leaves the other streaming.
  assert.equal((await r.postAs('ana', 'disconnect')).body.state, 'idle');
  assert.equal(ana.closed(), true);
  assert.equal(bo.closed(), false);
  const boStatus = (await r.postAs('bo', 'status')).body;
  assert.equal(boStatus.state, 'connected');
  assert.deepEqual(boStatus.capacity, { streaming: 1, max: 2 });
  assert.ok(r.events.filter(event => event.stage === 'connected').every(event => /^[0-9a-f]{10}$/.test(event.tenant)),
    'logs name players by a hash tag, not by their Xbox user hash');
  assert.ok(!JSON.stringify(r.events).includes('uhs-'));
});

test('a full receiver turns a new player away until a stream ends', async t => {
  const r = await startReceiver(t, { maxSessions: 1 });
  assert.equal((await r.postAs('ana', 'look')).status, 200);
  const turned = await r.postAs('bo', 'look');
  assert.equal(turned.status, 503);
  assert.equal(turned.body.state, 'busy');
  assert.match(turned.body.reason, /as many players as it can/);
  assert.equal((await r.postAs('bo', 'status')).body.state, 'idle', 'a turned-away player is not left in retry_wait');
  assert.equal(r.connects(), 1);
  await r.postAs('ana', 'disconnect');
  assert.equal((await r.postAs('bo', 'look')).status, 200);
  assert.equal(r.connects(), 2);
});

test('the console option reaches the connect, and a console choice failure lists the consoles', async t => {
  const r = await startReceiver(t, { connectError: 'console_choice', connectDetails: { consoles: ['Living Room', 'Den'] } });
  const failed = await r.post('look', {}, { 'x-xbox-console': encodeURIComponent('Living Room') });
  assert.equal(failed.status, 503);
  assert.match(failed.body.reason, /More than one console is on.*Consoles: Living Room, Den\./);
  assert.equal(r.connected[0].consoleName, 'Living Room');
  const state = (await r.post('status')).body;
  assert.deepEqual(state.last_error.consoles, ['Living Room', 'Den']);
});

test('an Xbox Live refusal says why, and a sign-in outage is retried rather than remembered', async t => {
  const child = await startReceiver(t, { identifyError: { code: 'xsts_denied', status: 401, xerr: 2148916238 } });
  const refused = await child.post('look');
  assert.equal(refused.status, 403);
  assert.match(refused.body.reason, /child account/);
  await child.post('look');
  assert.equal(child.identifies(), 1);

  const outage = await startReceiver(t, { identifyError: { code: 'xbox_sign_in_failed', status: 503 } });
  const down = await outage.post('look');
  assert.equal(down.status, 502);
  assert.equal(down.body.state, 'sign_in_unavailable');
  await outage.post('look');
  assert.equal(outage.identifies(), 2);
  assert.equal(outage.connects(), 0);
});

test('sign-ins to Xbox Live are rate limited', async t => {
  const r = await startReceiver(t, { identifyPerMinute: 2 });
  assert.equal((await r.postAs('ana', 'status')).status, 200);
  assert.equal((await r.postAs('bo', 'status')).status, 200);
  const limited = await r.postAs('cy', 'status');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.state, 'rate_limited');
  assert.equal((await r.postAs('ana', 'status')).status, 200, 'a known sign-in still works');
});

test('watchers share a stream but cannot drive, interrupt or disconnect its controller owner', async t => {
  const r = await connected(t);
  const send = (op, input = {}) => r.postRaw('player', op, input);
  const watch = await send('look');
  assert.equal(watch.status, 200);
  assert.equal(watch.body.epoch, r.epoch);
  assert.equal(watch.body.watching, true);
  assert.equal(watch.body.control_key, undefined);
  assert.equal(r.connects(), 1);
  for (const [op, input] of [
    ['control', { action: 'take' }], ['control', { action: 'give' }],
    ['press', { button: 'A' }], ['release', {}], ['stop', {}], ['disconnect', {}],
  ]) {
    const result = await send(op, op === 'disconnect' ? input : { epoch: r.epoch, ...input });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.state, 'controller_in_use');
  }
  assert.equal((await r.post('control', { epoch: r.epoch, action: 'give' })).status, 200);
  const [a, b] = await Promise.all([
    send('control', { epoch: r.epoch, action: 'take' }),
    send('control', { epoch: r.epoch, action: 'take' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const winner = a.status === 200 ? a : b;
  assert.equal((await send('press', { epoch: r.epoch, control_key: winner.body.control_key, button: 'A' })).status, 200);
});

test('retired receiver route gives migration instructions without opening a stream', async t => {
  const r = await startReceiver(t);
  const response = await fetch(r.url + '/v1/xbox/look', { method: 'POST' });
  assert.equal(response.status, 410);
  assert.match((await response.json()).reason, /current Xbox connector/);
  assert.equal(r.connects(), 0);
});

test('the internal viewer reads live video without starting streams or taking control', async t => {
  const r = await startReceiver(t);
  const url = r.url + '/internal/xbox/live.mjpeg';
  const auth = player => ({ authorization: 'Bearer ' + r.tokenOf(player) });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: auth('player') })).status, 409);
  assert.equal(r.connects(), 0);

  const previous = (await r.post('look')).body;
  const driver = await r.post('control', { epoch: previous.epoch, action: 'take' });
  assert.equal(driver.status, 200);
  assert.equal((await fetch(url, { headers: auth('different-player') })).status, 409);

  const response = await fetch(url, { headers: auth('player') });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('content-type'), /multipart\/x-mixed-replace/);
  const reader = response.body.getReader();
  try {
    const { value } = await reader.read();
    assert.match(Buffer.from(value).toString('latin1'), /^--xbox-frame\r\nContent-Type: image\/jpeg/);
    const status = (await r.post('status')).body;
    assert.equal(status.epoch, previous.epoch);
    assert.equal(status.control.owner, 'agent');
    assert.equal(r.connects(), 1);
  } finally {
    await reader.cancel();
  }
});

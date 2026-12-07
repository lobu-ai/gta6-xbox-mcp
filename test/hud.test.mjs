import { frameRoute } from '../src/perception.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bannerOf, compassOf, createSubtitleReader, readMenu, readPrompt, playerArrowHeading, routeOf, sceneOf, similar, subtitleKind } from '../src/hud.mjs';
import { parseTsv, toPgm } from '../src/ocr.mjs';
import { nextStep, summarize } from '../src/xbox-receiver.mjs';
import { routeStrip, worldFrame } from './xbox-receiver-fixture.mjs';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const world = { bearing: 0, heading: 0, progress: 0, color: 'yellow', paused: false, prompt: false };
const lines = texts => texts.map((text, i) => ({ text, conf: 95, left: 0, top: i * 40, right: 100, bottom: i * 40 + 30 }));

test('screen classes: black, letterboxed cutscene, blurred menu and gameplay', () => {
  assert.equal(sceneOf(Buffer.alloc(640 * 360 * 3)).scene, 'black');
  const cutscene = worldFrame(world);
  for (const [from, to] of [[0, 46], [314, 360]]) cutscene.fill(0, from * 640 * 3, to * 640 * 3);
  assert.equal(sceneOf(cutscene).scene, 'cutscene');
  assert.equal(sceneOf(worldFrame({ ...world, paused: true })).scene, 'blurred');
  assert.equal(sceneOf(worldFrame(world)).scene, 'gameplay');
  // A dark motel room is as flat as a blurred menu; the compass on screen says it is gameplay.
  const dark = worldFrame(world);
  for (let at = 0; at < dark.length; at += 3) {
    const y = Math.floor(at / 3 / 640);
    if (y >= 30) dark[at] = dark[at + 1] = dark[at + 2] = 18;
  }
  assert.equal(sceneOf(dark).scene, 'gameplay');
  dark.fill(18, 0, 30 * 640 * 3);
  assert.equal(sceneOf(dark).scene, 'blurred', 'without the compass a flat screen is still a menu');
  assert.throws(() => sceneOf(Buffer.alloc(10)), /frame unavailable/);
});

test('compass markers come with their colour and bearing, and a hidden compass has none', () => {
  for (const [color, bearing] of [['yellow', -60], ['blue', 25], ['pink', 90]]) {
    const { visible, markers } = compassOf(worldFrame({ ...world, color, bearing }));
    assert.equal(visible, true);
    assert.equal(markers.length, 1);
    assert.equal(markers[0].color, color);
    assert.ok(Math.abs(markers[0].bearing_deg - bearing) <= 2, `${markers[0].bearing_deg} vs ${bearing}`);
  }
  assert.deepEqual(compassOf(worldFrame({ ...world, compass: false })), { visible: false, markers: [] });
  // Against a bright sky the translucent line reads darker than its surroundings.
  const sky = worldFrame({ ...world, compass: false, color: null });
  for (let y = 0; y < 30; y++) sky.fill(220, y * 640 * 3, (y + 1) * 640 * 3);
  for (let y = 10; y < 14; y++) sky.fill(190, (y * 640 + 224) * 3, (y * 640 + 417) * 3);
  for (let y = 16; y < 26; y++) for (let x = 247; x < 253; x++) sky.set([235, 80, 170], (y * 640 + x) * 3);
  assert.deepEqual(compassOf(sky).markers.map(m => m.color), ['pink']);
  // Standing still the line fades out completely; the heading dot (white, dark outline) still marks the compass.
  const still = worldFrame({ ...world, compass: false, color: null });
  for (let y = 0; y < 30; y++) still.fill(150, y * 640 * 3, (y + 1) * 640 * 3);
  for (let y = 9; y <= 14; y++) still.fill(40, (y * 640 + 317) * 3, (y * 640 + 323) * 3);
  for (let y = 11; y <= 12; y++) still.fill(245, (y * 640 + 319) * 3, (y * 640 + 321) * 3);
  for (let y = 16; y < 26; y++) for (let x = 437; x < 443; x++) still.set([235, 205, 40], (y * 640 + x) * 3);
  assert.deepEqual(compassOf(still).markers.map(m => m.color), ['yellow']);
});

test('the GPS route on the minimap gives a bearing along the road; the objective blip alone is no route', () => {
  const right = routeOf(routeStrip([[130, 165], [215, 165]], [26, 120]));
  assert.ok(right.bearing_deg >= 70 && right.bearing_deg <= 90, JSON.stringify(right));
  assert.ok(right.off_route_px <= 12);
  // A road that turns left just ahead: aim into the turn, a car length or two along it.
  const bend = routeOf(routeStrip([[122, 160], [122, 150], [40, 150]]));
  assert.ok(bend.bearing_deg >= -60 && bend.bearing_deg <= -30, JSON.stringify(bend));
  // Off the road: head for the route, then along it.
  const away = routeOf(routeStrip([[60, 110], [215, 110]]));
  assert.ok(away.off_route_px > 50 && Math.abs(away.bearing_deg) < 12, JSON.stringify(away));
  assert.equal(routeOf(routeStrip([], [60, 130])), null);
  const teal = [76, 194, 158];
  const turn = routeOf(routeStrip([[122, 160], [122, 150], [40, 150]], undefined, teal));
  assert.deepEqual(turn, bend);
  assert.deepEqual(routeOf(routeStrip([[122, 160], [122, 150], [40, 150]], undefined, [50, 158, 132])), bend);
  assert.equal(routeOf(routeStrip([[122, 160], [122, 150], [40, 150]], undefined, [90, 155, 133])), null);
  const unverifiedScreen = Buffer.alloc(640 * 360 * 3, 80);
  assert.equal(frameRoute({ data: unverifiedScreen, minimap: routeStrip([[122, 160], [122, 120]], undefined, teal) }), null);
  assert.equal(frameRoute(null), null);
  assert.equal(routeOf(routeStrip([], [60, 130], teal)), null);
  assert.equal(routeOf(Buffer.alloc(10)), null);
});

// Real frames come from flight recordings (scripts/replay.mjs --dump): the 256x216 minimap strip, raw RGB, gzipped.
const realMinimap = name => gunzipSync(readFileSync(new URL(`./fixtures/${name}.rgb.gz`, import.meta.url)));

test('a marker pinned to the edge of the minimap is not a route (real frame)', () => {
  // On foot at night, no route set. The home icon sits on the card's bottom-right edge, clipped to a teal sliver
  // 18 px long and 70 px from the player; live on 2026-12-05 it read as a route at +102 degrees on 106 frames.
  const strip = realMinimap('minimap-night-home-icon-no-route');
  assert.equal(routeOf(strip), null);
  assert.equal(playerArrowHeading(strip), 0);
});

test('shop icons pinned under the player are not a route, and a route along the edge still is (real frames)', () => {
  // A person driving, 2026-11-19. On the highway by day with no route set, the gun shop and clothes shop icons sit
  // on the card's bottom outline right under the car; they were read as a route behind it (+131 degrees).
  assert.equal(routeOf(realMinimap('minimap-day-highway-shop-icons-no-route')), null);
  // Leaving a yard at night: the pink route runs along the bottom edge to the left, inside the card.
  const edge = routeOf(realMinimap('minimap-night-vehicle-route-along-bottom-edge'));
  assert.ok(edge && edge.bearing_deg < -80 && edge.bearing_deg > -130, JSON.stringify(edge));
  // On the road with the route straight ahead (the person holds the stick centred).
  const ahead = routeOf(realMinimap('minimap-night-vehicle-route-ahead'));
  assert.ok(ahead && Math.abs(ahead.bearing_deg) <= 12 && ahead.off_route_px <= 15, JSON.stringify(ahead));
  // By day, off the road with the teal route passing on the right (the person steers hard right).
  const right = routeOf(realMinimap('minimap-day-vehicle-route-to-the-right'));
  assert.ok(right && right.bearing_deg > 60 && right.bearing_deg < 100, JSON.stringify(right));
});

test('the player arrow measures heading relative to the camera', () => {
  for (const degrees of [-40, 0, 40]) {
    const strip = routeStrip([]);
    const radians = degrees * Math.PI / 180;
    for (let y = -6; y <= 6; y++) for (let x = -6; x <= 6; x++) {
      const across = x * Math.cos(radians) + y * Math.sin(radians);
      const along = -x * Math.sin(radians) + y * Math.cos(radians);
      if (along > 3 || along + 6 < Math.abs(across) * 2.3) continue;
      const pixel = ((172 + y) * 256 + 122 + x) * 3;
      strip.fill(degrees === 0 ? 144 : 194, pixel, pixel + 3);
    }
    const heading = playerArrowHeading(strip);
    assert.notEqual(heading, null);
    assert.ok(Math.abs(heading - degrees) <= 10, `${heading} vs ${degrees}`);
  }
  assert.equal(playerArrowHeading(routeStrip([])), null);
});

test('text readers: prompts, menu hints, objectives, banners and the pause menu', () => {
  assert.deepEqual(readPrompt(lines(['LINDA LT'])), { menuHints: false, prompt: { text: 'LINDA', button: 'LeftTrigger' } });
  assert.deepEqual(readPrompt(lines(['Enter vehicle Y'])).prompt, { text: 'Enter vehicle', button: 'Y' });
  assert.deepEqual(readPrompt(lines(['Talk'])).prompt, { text: 'Talk', button: null });
  assert.equal(readPrompt(lines(['SELECT', 'BACK'])).menuHints, true);
  assert.equal(readPrompt([]).prompt, null);
  assert.equal(subtitleKind('Go to the store.'), 'objective');
  assert.equal(subtitleKind('Lose the cops.'), 'objective');
  assert.equal(subtitleKind('Just bring me my money and we are good.'), 'dialogue');
  assert.equal(subtitleKind('Uh.'), 'dialogue');
  assert.equal(subtitleKind('Follow Vicki'), 'objective');
  assert.equal(subtitleKind('get it. one, too. Tommy.'), 'dialogue', 'a verb that opens a run-on line');
  assert.equal(subtitleKind('Go home, Jason.'), 'dialogue');
  assert.equal(subtitleKind('Stop?'), 'dialogue');
  assert.equal(subtitleKind('buremba has started playing remotely.'), null);
  assert.equal(subtitleKind('AG)'), null);
  assert.equal(subtitleKind('playing rer EAN'), null, 'a half-faded toast');
  assert.equal(subtitleKind('bring heat'), 'dialogue', 'the second line of a wrapped line of dialogue starts lowercase');
  assert.equal(subtitleKind('OPEN BUCKME'), 'dialogue', 'map and menu labels are in capitals');
  assert.equal(subtitleKind('Stop resisting!'), 'dialogue', 'a shout');
  assert.equal(subtitleKind('Hold to interact with Moses'), 'dialogue', 'a button hint with its button glyph dropped');
  assert.equal(subtitleKind('Return to Moses'), 'objective');
  assert.equal(readPrompt(lines(['at'])).prompt, null);
  assert.equal(bannerOf('MISSION PASSED'), 'mission_passed');
  assert.equal(bannerOf('Map updated'), 'map_updated');
  assert.equal(bannerOf('Nice car'), null);
  const pause = readMenu(lines(['CHAPTER 2', 'OVERNIGHT CHARGES', 'Retry Checkpoint', 'Map', 'Game', 'Store', 'Help',
    'Photo Studio', 'Settings', 'PHOTO STUDIO SELECT BACK']));
  assert.equal(pause.screen, 'pause_menu');
  assert.equal(pause.chapter, 2);
  assert.equal(pause.mission, 'OVERNIGHT CHARGES');
  assert.equal(readMenu(lines(['CONTROLLER DISCONNECTED', 'Reconnect your controller'])).screen, 'disconnected');
  assert.equal(readMenu(lines(['GAME', 'Load Game', 'New Game', 'SELECT Back'])).screen, 'menu');
});

test('OCR output keeps confident lines only, and repeated readings of one line count as the same line', () => {
  const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '5\t1\t1\t1\t1\t1\t10\t10\t40\t20\t96\tJust', '5\t1\t1\t1\t1\t2\t60\t10\t40\t20\t94\tbring',
    '5\t1\t2\t1\t1\t1\t10\t60\t40\t20\t40\tx#&', '5\t1\t3\t1\t1\t1\t10\t90\t40\t20\t91\t|',
  ].join('\n');
  assert.deepEqual(parseTsv(tsv).map(line => line.text), ['Just bring']);
  assert.ok(similar('Just bring me my money.', 'Just bring me my money'));
  assert.ok(similar('I would love to trust you', 'I would love to trust you, but'));
  assert.ok(!similar('Uh huh.', 'Go to the store.'));
  const pgm = toPgm(new Float32Array(4 * 2).fill(10), 4, 2, 3);
  assert.equal(pgm.subarray(0, 11).toString(), 'P5\n12 6\n255');
});

// Readings of the subtitle strip from a live session (GTA VI, "Moses"), one array of OCR lines per reading.
test('an objective is the last line of the strip, read the same way twice; fragments of dialogue are not', () => {
  const reader = createSubtitleReader();
  const read = texts => reader.read(lines(texts));
  const objective = () => reader.objective();

  assert.deepEqual(read(['Alright then. Whenever you ready, come meet me round the back.', 'Follow Moses']),
    { dialogue: 'Alright then. Whenever you ready, come meet me round the back.', objective: null, pending: true });
  assert.deepEqual(read(['Alright then. Whenever you ready, come meet me round the back.', '7 Follow Moses']).objective,
    { text: 'Follow Moses', change: 'changed' }, 'two readings agree; stray glyphs at the ends do not count');
  assert.equal(objective(), 'Follow Moses');
  for (const partial of [['Follow I'], ['I We ain\'t done yet.', 'Follow'], ['Eollow Moses'], ['Fo llow']]) {
    assert.deepEqual(read(partial).objective, null, partial.join(' / '));
    assert.equal(read(partial).pending, false, `${partial.join(' / ')} is the same objective, read in part`);
  }
  assert.equal(objective(), 'Follow Moses');
  assert.equal(read(['So, tell me. You into cars?']).dialogue, 'So, tell me. You into cars?');

  // Dialogue that wraps onto a second line, and a line read once with words dropped, never become the objective.
  for (const once of [
    ['So I can get you set up with what you brought in, you can go', 'Get somethin\' else if you wanna switch it'],
    ['you can go get somethin\' else if you wanna switch it'], ['take that Montagne from round'], ['bring heat'],
    ['OPEN BUCKME'], ['Hold to interact with Moses'],
  ]) {
    read(once);
    read(once);
    assert.equal(objective(), 'Follow Moses', once.join(' / '));
  }
  read(['Call investment.']);
  read(['Hey, if it\'s free, you can call it whatever you want.']);
  read(['Alright. What over']);
  read(['Hold over']);
  read(['TRACKER']);
  assert.equal(objective(), 'Follow Moses', 'read once, then gone');
  read(['Call investment.']);
  assert.equal(read(['Call it an investment.']).objective, null, 'two readings with different words do not agree');
  assert.equal(objective(), 'Follow Moses');

  // A new objective counts on the second reading; a longer reading of it later fills in the dropped word.
  assert.equal(read(['Return']).pending, true);
  assert.deepEqual(read(['Return']).objective, { text: 'Return', change: 'changed' });
  read(['Return to Moses']);
  assert.deepEqual(read(['Return to Moses']).objective, { text: 'Return to Moses', change: 'upgraded' });
  assert.equal(objective(), 'Return to Moses');
  assert.equal(read(['Return to']).objective, null);
  assert.equal(objective(), 'Return to Moses');
});

test('the summary line names screen, mission, objective, prompt, compass and task', () => {
  const line = summarize({
    screen: 'gameplay', screen_s: 12, mission: { chapter: 2, name: 'OVERNIGHT CHARGES', age_s: 30 },
    objective: { text: 'Go to the store.', age_s: 4.2 }, subtitles: [{ text: 'Uh huh.', kind: 'dialogue', age_s: 1 }],
    prompt: { text: 'LINDA', button: 'LeftTrigger' }, help: null, menu: null,
    compass: { visible: true, markers: [{ color: 'yellow', bearing_deg: 12 }, { color: 'green', bearing_deg: -40 }] },
  }, { task: 'go', target: 'yellow', status: 'moving', elapsed_s: 3.1, reason: null });
  assert.equal(line, 'screen: gameplay for 12s; mission: OVERNIGHT CHARGES; objective: "Go to the store." (4s ago); ' +
    'prompt: "LINDA" [LeftTrigger]; last line: "Uh huh." (1s ago); compass: yellow +12°, green -40°; task: go yellow moving after 3.1s');
  const driving = summarize({ screen: 'gameplay', screen_s: 40, subtitles: [], compass: { visible: true, markers: [{ color: 'pink', bearing_deg: -81 }] },
    route: { bearing_deg: 27, off_route_px: 26 } }, { task: 'go', target: 'pink', status: 'moving', steering: 'route', elapsed_s: 6, reason: null });
  assert.equal(driving, 'screen: gameplay for 40s; compass: pink -81°; GPS route: +27°; task: go pink moving along the GPS route after 6s');
});

test('next always names a call that moves the game forward', () => {
  const base = { screen: 'gameplay', screen_s: 5, mission: { chapter: 2, name: 'OVERNIGHT CHARGES' }, objective: { text: 'Go to the store.' },
    prompt: null, subtitles: [], compass: { visible: true, markers: [{ color: 'green', bearing_deg: -40 }, { color: 'yellow', bearing_deg: 12 }] } };
  const go = { task: 'go', target: 'yellow', mode: 'on_foot', status: 'moving', reason: null };
  const next = (snap, task = null, flags = {}) => nextStep({ ...base, ...snap }, task, { epoch: 'e1', ...flags });
  const call = (...args) => { const { call, input } = next(...args); return { call, input }; };

  assert.deepEqual(call({}), { call: 'go', input: { epoch: 'e1', target: 'yellow' } });
  assert.match(next({}).why, /yellow marker at \+12° for "Go to the store\."/);
  assert.deepEqual(call({}, go), { call: 'wait', input: { epoch: 'e1' } });
  assert.equal(call({}, { ...go, status: 'searching' }).call, 'wait');
  assert.deepEqual(call({ screen: 'cutscene', compass: null }), { call: 'wait', input: { epoch: 'e1', for: ['cutscene_end'] } });
  assert.deepEqual(call({ screen: 'black', compass: null }).input.for, ['gameplay']);
  assert.deepEqual(call({ screen: 'pause_menu', compass: null }).input, { epoch: 'e1', action: 'resume' });
  assert.deepEqual(call({ screen: 'disconnected', compass: null }).input, { epoch: 'e1', button: 'A' });
  assert.equal(call({ screen: 'menu', compass: null }).call, 'look');
  const prompt = { prompt: { text: 'LINDA', button: 'LeftTrigger' } };
  assert.deepEqual(call(prompt, { ...go, status: 'arrived', reason: 'prompt: LINDA' }, { ended: true }),
    { call: 'interact', input: { epoch: 'e1', expect: 'LINDA' } });
  assert.deepEqual(call(prompt, null, { interacted: true }), { call: 'wait', input: { epoch: 'e1', timeout_ms: 3000 } });
  assert.deepEqual(call({}, null, { control: 'none' }), { call: 'control', input: { epoch: 'e1', action: 'take' } });
  assert.deepEqual(call({ prompt: { text: 'LINDA' } }, null, { control: 'person' }), { call: 'state', input: { epoch: 'e1', watch: true } });
  assert.equal(call({}, { ...go, status: 'stopped', reason: 'stopped_by_agent' }).call, 'wait');

  const stuck = { ...go, status: 'stuck', reason: 'no progress after 3 recoveries' };
  assert.equal(call({}, stuck, { ended: true }).call, 'look', 'look once right after getting stuck');
  const drawn = { bearing_deg: -64, off_route_px: 40 };
  assert.deepEqual(call({ route: drawn }, stuck, { ended: true }), { call: 'go', input: { epoch: 'e1', target: 'yellow', mode: 'vehicle' } },
    'stuck on foot with a GPS route drawn: probably in a car, try vehicle mode');
  assert.match(next({ route: drawn }).why, /GPS route is on the minimap: if you are in a vehicle, add mode vehicle/);
  assert.equal(call({}, stuck).call, 'go', 'then go again');
  assert.equal(call({}, { ...go, status: 'stopped', reason: 'target_gone_ahead' }, { ended: true }).call, 'look');
  assert.equal(call({}, { ...go, status: 'stopped', reason: 'lease_expired' }).call, 'go', 'pick up again after going quiet');

  assert.deepEqual(call({ mission: null }).input, { epoch: 'e1', action: 'read_mission' });
  assert.equal(call({ mission: null }, null, { missionAsked: true }).call, 'go', 'free roam: no mission, do not ask again');
  assert.deepEqual(call({}, { ...go, target: 'green', mode: 'vehicle', status: 'stopped', reason: 'max_time' }).input,
    { epoch: 'e1', target: 'green', mode: 'vehicle' }, 'keeps the colour and the vehicle mode');
  const car = { ...go, target: 'pink', mode: 'vehicle', status: 'stopped', reason: 'max_time' }, route = { bearing_deg: 27, off_route_px: 4 };
  assert.match(next({ compass: { visible: true, markers: [{ color: 'pink', bearing_deg: -81 }] }, route }, car).why,
    /pink marker at -81°, along the GPS route \(\+27°\)/);
  assert.deepEqual(call({ compass: { visible: true, markers: [] }, route }, car), { call: 'go', input: { epoch: 'e1', target: 'pink', mode: 'vehicle' } });
  assert.deepEqual(call({ compass: { visible: false, markers: [] } }).input, { epoch: 'e1', target: 'yellow' });
  assert.equal(call({ compass: { visible: true, markers: [] } }).call, 'look');
});

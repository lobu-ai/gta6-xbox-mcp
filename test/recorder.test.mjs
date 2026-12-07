import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRecorder, recordingPlan } from '../src/recorder.mjs';
import { startReceiver } from './xbox-receiver-fixture.mjs';

const lines = async path => (await readFile(join(path, 'trace.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

test('nothing is recorded unless the operator names both a directory and the players', () => {
  assert.equal(recordingPlan({}), null);
  assert.equal(recordingPlan({ XBOX_RECORD_DIR: '/recordings' }), null);
  assert.equal(recordingPlan({ XBOX_RECORD_TENANTS: 'aaaaaaaaaa' }), null);
  assert.equal(recordingPlan({ XBOX_RECORD_DIR: '/recordings', XBOX_RECORD_TENANTS: '*, everyone' }), null);
  const plan = recordingPlan({ XBOX_RECORD_DIR: '/recordings', XBOX_RECORD_TENANTS: 'aaaaaaaaaa' });
  assert.equal(plan('bbbbbbbbbb'), null);
});

test('a recording keeps the decoder bytes in order and stamps what happened with the newest frame', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xbox-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 5, 17, 0, 0);
  const recorder = await createRecorder({ dir, tag: 'aaaaaaaaaa', maxBytes: 10, clock: () => now });
  assert.equal(recorder.name, '20261205T170000Z-aaaaaaaaaa');
  recorder.video(Buffer.from('abcd'));
  now += 125;
  recorder.frame({ id: 1 });
  recorder.note({ stage: 'tick', bearing: -12 });
  recorder.video(Buffer.from('efgh'));
  // Past the cap the video stops and the trace says where; the stream itself is never affected.
  recorder.video(Buffer.from('ijkl'));
  recorder.frame({ id: 2 });
  await recorder.close('idle');
  recorder.note({ stage: 'late' });
  assert.equal(await readFile(join(recorder.path, 'video.h264'), 'utf8'), 'abcdefgh');
  const trace = await lines(recorder.path);
  assert.deepEqual(trace.map(line => line.k), ['start', 'frame', 'note', 'full', 'frame', 'end']);
  assert.deepEqual(trace[1], { t: 125, k: 'frame', id: 1, bytes: 4 });
  assert.deepEqual(trace[2], { t: 125, k: 'note', frame: 1, stage: 'tick', bearing: -12 });
  assert.deepEqual(trace[5], { t: 125, k: 'end', reason: 'idle', frames: 2, bytes: 8 });
});

test('older recordings make room, oldest first', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xbox-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 5, 17, 0, 0);
  for (let i = 0; i < 3; i++) {
    const recorder = await createRecorder({ dir, tag: 'aaaaaaaaaa', maxBytes: 1000, totalBytes: 2600, clock: () => now });
    recorder.video(Buffer.alloc(900));
    await recorder.close('idle');
    now += 60_000;
  }
  assert.deepEqual((await readdir(dir)).sort(), ['20261205T170100Z-aaaaaaaaaa', '20261205T170200Z-aaaaaaaaaa']);
});

test('a recorded player gets the session reports and the inputs on disk; other players get nothing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'xbox-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const asked = [];
  const r = await startReceiver(t, {
    recording: tag => { asked.push(tag); return asked.length === 1 ? createRecorder({ dir, tag }) : null; },
  });
  const first = await r.post('look');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const { epoch } = first.body;
  assert.equal((await r.post('control', { epoch, action: 'take' })).status, 200);
  assert.equal((await r.post('press', { epoch, button: 'A', duration_ms: 40 })).status, 200);
  assert.equal((await r.post('disconnect')).status, 200);
  const [name] = await readdir(dir);
  assert.equal(name.slice(-10), asked[0]);
  const trace = await lines(join(dir, name));
  const stages = trace.filter(line => line.k === 'note').map(line => line.stage);
  for (const stage of ['recording', 'connected', 'agent_took_control', 'input', 'press', 'disconnected'])
    assert.ok(stages.includes(stage), `${stage} missing from ${stages}`);
  const input = trace.find(line => line.stage === 'input');
  assert.deepEqual({ op: input.op, button: input.button, value: input.value, duration_ms: input.duration_ms },
    { op: 'press', button: 'A', value: 1, duration_ms: 40 });
  assert.deepEqual(trace.at(-1), { ...trace.at(-1), k: 'end', reason: 'operator' });
  // The second player is not one the operator records.
  assert.equal((await r.postAs('other', 'look')).status, 200);
  assert.equal(asked.length, 2);
  assert.notEqual(asked[1], asked[0]);
  assert.equal((await readdir(dir)).length, 1);
});

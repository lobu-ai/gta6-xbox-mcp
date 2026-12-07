import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

test('standalone entrypoint is synthetic-only and drains an active session on SIGTERM', async t => {
  const main = new URL('../src/main.mjs', import.meta.url).pathname;
  const forbidden = spawnSync(process.execPath, [main], { encoding: 'utf8',
    env: { PATH: process.env.PATH, XBOX_MODE: 'xbox' }, timeout: 5000 });
  assert.equal(forbidden.status, 1); assert.match(forbidden.stderr, /Live Xbox mode is not enabled/);
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [main], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, PORT: '0', BIND_HOST: '127.0.0.1', XBOX_SYNTHETIC_GRANT: token } });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const exited = new Promise((resolve, reject) => { child.once('exit', (code, signal) => resolve({ code, signal })); child.once('error', reject); });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  const end = Date.now() + 8000;
  while (!stdout.includes('http://')) { assert.equal(child.exitCode, null, stderr); assert.ok(Date.now() < end, 'startup timed out'); await sleep(20); }
  const url = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const call = async (path, input = {}) => {
    const r = await fetch(url + path, { method: 'POST', headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json' }, body: JSON.stringify(input) }); assert.equal(r.status, 200); return r.json();
  };
  const s = await call('/v1/sessions', { console_id: 'synthetic-console', request_id: 'entrypoint-test' });
  while (!(await call(`/v1/sessions/${s.session_id}/status`)).ready) {
    assert.ok(Date.now() < end, 'peer startup timed out'); await sleep(25);
  }
  await call(`/v1/sessions/${s.session_id}/hold`, { controls: { A: 1 }, duration_ms: 2500 });
  child.kill('SIGTERM');
  let timer;
  try {
    const result = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('shutdown timed out')), 5000); })]);
    assert.deepEqual(result, { code: 0, signal: null }, stderr);
  } finally { clearTimeout(timer); }
  assert.equal(stdout.includes(token), false); assert.equal(stderr.includes(token), false);
  await assert.rejects(fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) }));
});

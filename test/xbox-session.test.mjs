import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickConsole, signIn } from '../src/xbox-session.mjs';

const xbox = (deviceName, powerState, serverId = deviceName.replace(/\W/g, '') + '0') => ({ deviceName, powerState, serverId });
const code = fn => { try { fn(); } catch (error) { return { code: error.message, ...error }; } };

test('the console is the one named, else the only one on, else the only one there is', () => {
  const den = xbox('Den', 'On'), living = xbox('Living Room', 'ConnectedStandby');
  assert.equal(pickConsole([den, living]), den);
  assert.equal(pickConsole([den, living], 'Den'), den);
  assert.deepEqual(code(() => pickConsole([den, living], 'Living Room')),
    { code: 'console_off', power_state: 'ConnectedStandby', consoles: ['Den', 'Living Room'] });
  assert.deepEqual(code(() => pickConsole([den, living], 'Attic')), { code: 'console_not_found', consoles: ['Den', 'Living Room'] });
  assert.deepEqual(code(() => pickConsole([den, xbox('Office', 'On')])), { code: 'console_choice', consoles: ['Den', 'Office'] });
  assert.deepEqual(code(() => pickConsole([living])), { code: 'console_off', power_state: 'ConnectedStandby', consoles: ['Living Room'] });
  assert.deepEqual(code(() => pickConsole([living, xbox('Office', 'Off')])),
    { code: 'console_off', power_state: 'ConnectedStandby', consoles: ['Living Room', 'Office'] });
  assert.deepEqual(code(() => pickConsole([])), { code: 'no_console' });
  assert.deepEqual(code(() => pickConsole([{ deviceName: 'Bad', powerState: 'On', serverId: '../x' }])), { code: 'no_console' });
});

test('sign-in names the account by its XUID, so a new sign-in of the same account is the same player', async t => {
  const calls = [];
  let userHash = 'hash-of-first-sign-in';
  let home = () => ({ status: 200, body: { Token: 'xsts-token', NotAfter: '2030-01-01T00:00:00Z', DisplayClaims: { xui: [{ uhs: userHash }] } } });
  let profile = () => ({ status: 200, body: { Token: 'profile-token', DisplayClaims: { xui: [{ xid: '2535412345678901', uhs: userHash, gtg: 'Player' }] } } });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    const reply = !String(url).includes('xsts') ? { status: 200, body: { Token: 'user-token' } }
      : body.RelyingParty === 'http://xboxlive.com' ? profile() : home();
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  });
  const first = await signIn({ accessToken: 'EwA-token' });
  assert.deepEqual(first, { tenant: '2535412345678901', xsts: 'xsts-token', expiresAt: Date.parse('2030-01-01T00:00:00Z') });
  assert.equal(calls[0].body.Properties.RpsTicket, 'd=EwA-token');
  const xstsCalls = calls.filter(call => call.url.includes('xsts'));
  assert.deepEqual(xstsCalls.map(call => call.body.RelyingParty).sort(), ['http://gssv.xboxlive.com/', 'http://xboxlive.com']);
  for (const call of xstsCalls) assert.deepEqual(call.body.Properties.UserTokens, ['user-token']);
  // Xbox Live hands every sign-in its own user hash. The player must not change with it: a second player for the
  // same account opens a second stream, and the console kicks the first (KickByNewSession).
  userHash = 'hash-of-second-sign-in';
  assert.equal((await signIn({ accessToken: 'EwA-refreshed-token' })).tenant, first.tenant);

  home = () => ({ status: 401, body: { XErr: 2148916233 } });
  await assert.rejects(signIn({ accessToken: 'EwA-token' }), { message: 'xsts_denied', xerr: 2148916233, status: 401 });
  home = () => ({ status: 200, body: { Token: 'xsts-token', DisplayClaims: { xui: [{ uhs: userHash }] } } });
  profile = () => ({ status: 200, body: { Token: 'profile-token', DisplayClaims: { xui: [{ uhs: userHash }] } } });
  await assert.rejects(signIn({ accessToken: 'EwA-token' }), { message: 'xbox_sign_in_failed' });
  profile = () => ({ status: 400, body: null });
  await assert.rejects(signIn({ accessToken: 'EwA-token' }), { message: 'xbox_sign_in_failed', status: 400 });
});

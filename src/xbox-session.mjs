import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const homeOrigin = 'https://xhome.gssv-play-prod.xboxlive.com';
const regionHosts = ['uks.core.gssv-play-prodxhome.xboxlive.com', new URL(homeOrigin).hostname];
const authHeaders = { 'content-type': 'application/json', 'x-xbl-contract-version': '1' };
const homeHeaders = { 'content-type': 'application/json', 'x-gssv-client': 'XboxComBrowser' };
const endedStates = ['Terminated', 'Ended', 'Closed', 'Stopped', 'Deprovisioned', 'Failed', 'Disconnected'];
const safeState = body => typeof body?.state === 'string' && /^[A-Za-z]{1,40}$/.test(body.state) ? body.state : 'unknown';
const failure = (code, values = {}) => Object.assign(new Error(code), values);

async function token(url, headers, data, key, signal) {
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal,
    headers: { accept: 'application/json', ...headers }, body: JSON.stringify(data) });
  const body = await response.json().catch(() => null);
  // XSTS says why it refuses an account (no Xbox profile, a child account, a country without Xbox Live) in XErr.
  if (response.status === 401 && Number.isSafeInteger(body?.XErr)) throw failure('xsts_denied', { status: 401, xerr: body.XErr });
  if (!response.ok || typeof body?.[key] !== 'string' || !body[key]) throw failure('xbox_sign_in_failed', { status: response.status });
  return body;
}

// Signs in to Xbox Live with the Microsoft access token of the caller's own account and returns who that is:
// the account's XUID (tenant), the Xbox Home XSTS token and when that token expires. The user hash (uhs) names one
// sign-in, not the account: live on 2026-11-30 one account got six of them in two hours, each became its own
// player with its own stream, and the console kicked the previous one (KickByNewSession).
export async function signIn({ accessToken, signal }) {
  const user = await token('https://user.auth.xboxlive.com/user/authenticate', authHeaders, {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: 'd=' + accessToken },
    RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT',
  }, 'Token', signal);
  const authorize = RelyingParty => token('https://xsts.auth.xboxlive.com/xsts/authorize', authHeaders, {
    Properties: { SandboxId: 'RETAIL', UserTokens: [user.Token] }, RelyingParty, TokenType: 'JWT',
  }, 'Token', signal);
  // Xbox Home's token carries no XUID; the token for xboxlive.com does.
  const [auth, profile] = await Promise.all([authorize('http://gssv.xboxlive.com/'), authorize('http://xboxlive.com')]);
  const tenant = profile.DisplayClaims?.xui?.[0]?.xid;
  if (typeof tenant !== 'string' || !/^[0-9]{1,32}$/.test(tenant)) throw failure('xbox_sign_in_failed', { status: 200 });
  const expiresAt = Date.parse(auth.NotAfter);
  return { tenant, xsts: auth.Token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 3600_000 };
}

const consoleLabel = entry => typeof entry.deviceName === 'string' ? entry.deviceName.slice(0, 64) : '(unnamed)';
const powerState = entry => String(entry.powerState).slice(0, 40);

// The console to stream from: the one named, or else the only console that is on (or the only console there is).
export function pickConsole(results, consoleName) {
  const all = results.filter(entry => /^[A-Za-z0-9_-]{1,128}$/.test(entry?.serverId));
  const consoles = all.map(consoleLabel).slice(0, 8);
  if (!all.length) throw failure('no_console');
  let chosen;
  if (consoleName) {
    const matching = all.filter(entry => entry.deviceName === consoleName);
    if (matching.length !== 1) throw failure('console_not_found', { consoles });
    chosen = matching[0];
  } else {
    const on = all.filter(entry => entry.powerState === 'On');
    if (on.length > 1) throw failure('console_choice', { consoles: on.map(consoleLabel).slice(0, 8) });
    chosen = on[0] ?? (all.length === 1 ? all[0] : null);
    if (!chosen) throw failure('console_off', { power_state: powerState(all[0]), consoles });
  }
  if (chosen.powerState !== 'On') throw failure('console_off', { power_state: powerState(chosen), consoles });
  return chosen;
}

// Opens Xbox Home with the caller's XSTS token, picks the console (pickConsole), checks that no other remote play
// client is streaming from it, then provisions a session. There is no wake or power command: a console that is
// off is reported, never turned on.
export async function startHomeSession({ xsts, consoleName, report = () => {}, signal }) {
  const home = await token(homeOrigin + '/v2/login/user', homeHeaders, { token: xsts, offeringId: 'xhome' }, 'gsToken', signal);
  const headers = { ...homeHeaders, authorization: 'Bearer ' + home.gsToken };
  const get = async url => {
    const response = await fetch(url, { headers: { accept: 'application/json', ...headers }, redirect: 'error', signal });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    return { response, body, empty: !text.trim() };
  };

  const consoles = await get(homeOrigin + '/v6/servers/home');
  if (!consoles.response.ok || !Array.isArray(consoles.body?.results)) throw failure('console_list_failed', { status: consoles.response.status });
  const chosen = pickConsole(consoles.body.results, consoleName);

  const regions = home.offeringSettings?.regions ?? [];
  const base = new URL((regions.find(region => region.isDefault) ?? regions[0])?.baseUri ?? homeOrigin);
  if (base.protocol !== 'https:' || !regionHosts.includes(base.hostname) || base.port || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash) throw failure('region_unexpected');

  const active = await get(new URL('/v5/sessions/home/active', base));
  const listField = ['results', 'sessions', 'activeSessions', 'sessionList', 'value', 'data'].find(name => Array.isArray(active.body?.[name]));
  // With nothing streaming, Xbox Home answers 200 with an empty body. Any other shape it isn't a list in stays unknown.
  const sessions = active.empty ? [] : Array.isArray(active.body) ? active.body : active.body?.[listField];
  if (!active.response.ok || !Array.isArray(sessions)) throw failure('active_sessions_unavailable', { status: active.response.status });
  if (sessions.length) throw failure('console_busy', { session_count: sessions.length });
  report({ stage: 'console_ready', console_count: consoles.body.results.length });

  const created = await fetch(new URL('/v5/sessions/home/play', base), { method: 'POST', redirect: 'error', signal,
    headers: { accept: 'application/json', ...headers }, body: JSON.stringify({
      clientSessionId: randomUUID(), titleId: '', systemUpdateGroup: '', serverId: chosen.serverId,
      fallbackRegionNames: [], settings: { nanoVersion: 'V3;WebrtcTransport.dll',
        enableOptionalDataCollection: false, enableTextToSpeech: false, highContrast: 0, locale: 'en-US',
        useIceConnection: false, timezoneOffsetMinutes: 0, sdkType: 'web', osName: 'windows' },
    }) });
  const session = await created.json().catch(() => null);
  const sessionPath = typeof session?.sessionPath === 'string' ? '/' + session.sessionPath.replace(/^\//, '') : '';
  if (!created.ok || !/^\/v5\/sessions\/home\/[A-Za-z0-9_-]{1,128}$/.test(sessionPath))
    throw failure('session_create_failed', { status: created.status });
  const sessionUrl = new URL(sessionPath, base);
  const handle = { sessionUrl, headers, close: () => endSession(sessionUrl, headers, report) };
  try {
    for (;;) {
      const { response, body } = await get(new URL(sessionPath + '/state', base));
      const state = safeState(body);
      if (!response.ok || ['Failed', 'Error', 'unknown', 'ReadyToConnect'].includes(state))
        throw failure('session_failed', { status: response.status, provider_state: state });
      if (state === 'Provisioned') break;
      await sleep(500, undefined, { signal });
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  report({ stage: 'session_provisioned' });
  return handle;
}

// Deletes the session and waits until Xbox Home reports it ended, so the console is free for the next client.
async function endSession(sessionUrl, headers, report) {
  let deleteStatus, lastStatus, lastState, verify;
  try {
    const deleted = await fetch(sessionUrl, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(7000) });
    deleteStatus = deleted.status;
    await deleted.body?.cancel();
    if ([404, 410].includes(deleted.status))
      return report({ stage: 'session_cleanup', status: deleted.status, provider_state: 'gone', accepted: true });
    if (!deleted.ok) return report({ stage: 'session_cleanup', status: deleted.status, phase: 'delete', accepted: false });
    verify = AbortSignal.timeout(12_000);
    for (;;) {
      const response = await fetch(new URL(sessionUrl.pathname + '/state', sessionUrl), { headers, redirect: 'error', signal: verify });
      lastStatus = response.status;
      const state = safeState(await response.json().catch(() => null));
      lastState = state;
      if ([404, 410].includes(response.status) || endedStates.includes(state))
        return report({ stage: 'session_cleanup', delete_status: deleteStatus, status: response.status, provider_state: state, accepted: true });
      if (!response.ok) throw Error('cleanup state unavailable');
      await sleep(500, undefined, { signal: verify });
    }
  } catch {
    report({ stage: 'session_cleanup', delete_status: deleteStatus, status: lastStatus, provider_state: lastState,
      reason: verify?.aborted ? 'verify_timeout' : deleteStatus === undefined ? 'delete_error' : 'poll_error', accepted: false });
  }
}

// Portable HTTP-only code: no Node imports, sockets, peer state, or provider tokens.
export const SERVICE_ORIGIN = 'http://127.0.0.1:18743';
function serviceOrigin(value) {
  const u = new URL(value || SERVICE_ORIGIN);
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/' ||
    !(u.origin === SERVICE_ORIGIN || (u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port)))
    throw Error('Service origin is not pinned');
  return u.origin;
}
export async function executeHttp(ctx) {
  const input = ctx.input;
  let path, body;
  const exact = keys => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k)))
      throw Error('Invalid action input');
  };
  if (ctx.actionKey === 'health') {
    exact([]);
    const response = await fetch(serviceOrigin(ctx.config.service_url) + '/healthz', {
      redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return { success: false, error: 'Xbox runtime HTTP ' + response.status };
    const health = await response.json();
    if (health.ok !== true || health.mode !== 'synthetic')
      return { success: false, error: 'Expected a healthy synthetic Xbox runtime' };
    return { success: true, output: { ok: true, mode: 'synthetic' } };
  }
  if (ctx.actionKey === 'consoles') { exact([]); path = '/v1/consoles'; body = {}; }
  else if (ctx.actionKey === 'connect') {
    exact(['console_id']);
    path = '/v1/sessions'; body = { console_id: input.console_id, request_id: ctx.run.id };
  } else {
    const operation = { status: 'status', screenshot: 'screenshot', hold: 'hold', release: 'release', disconnect: 'close' }[ctx.actionKey];
    if (!operation) throw Error('Unknown action');
    exact(operation === 'hold' ? ['session_id', 'controls', 'duration_ms', 'observation_id', 'action_id'] : ['session_id']);
    if (typeof input.session_id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.session_id)) throw Error('Invalid session id');
    path = '/v1/sessions/' + input.session_id + '/' + operation;
    body = operation === 'hold' ? { controls: input.controls, duration_ms: input.duration_ms,
      observation_id: input.observation_id, action_id: input.action_id } : {};
  }
  const token = ctx.config.XBOX_RUNTIME_TOKEN;
  if (typeof token !== 'string' || token.length < 16) throw Error('Runtime grant is required');
  const res = await fetch(serviceOrigin(ctx.config.service_url) + path, { method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  let size = 0; const chunks = []; const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; if (size > 3 * 1024 * 1024) throw Error('Runtime response too large');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  if (!res.ok) return { success: false, error: 'Xbox runtime HTTP ' + res.status };
  return { success: true, output: JSON.parse(new TextDecoder().decode(bytes)) };
}

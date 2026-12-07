import { SyntheticProvider } from './synthetic.mjs';
import { XboxPool } from './pool.mjs';
import { listen } from './http.mjs';

// Deliberate review gate: this executable cannot authorize, wake, or connect a real Xbox.
if (process.env.XBOX_MODE && process.env.XBOX_MODE !== 'synthetic') throw Error('Live Xbox mode is not enabled in this MVP');
const token = process.env.XBOX_SYNTHETIC_GRANT;
if (!token || token.length < 32) throw Error('Set XBOX_SYNTHETIC_GRANT to a fresh test-only value (32+ chars)');
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const provider = await SyntheticProvider.create({ ffmpeg });
const pool = new XboxPool({ provider, ffmpeg });
const api = await listen(pool, { port: Number(process.env.PORT || 18743),
  host: process.env.BIND_HOST || '127.0.0.1',
  grants: [{ token, owner: 'synthetic-connection', account: 'synthetic-account', consoles: ['synthetic-console'] }] });
console.log('Synthetic Xbox runtime listening on ' + api.url);
let stopping;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  stopping ??= api.close().catch(() => { process.exitCode = 1; });
});

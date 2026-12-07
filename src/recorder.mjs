import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

// The flight recorder. A stream of a player the operator named in XBOX_RECORD_TENANTS (by the tag the logs show)
// is saved under XBOX_RECORD_DIR, one directory per stream: video.h264 holds the bytes the decoder was fed, in
// order, so decoding it again gives the same frames with the same ids, and trace.jsonl says when each frame
// arrived and what the receiver read, decided and sent. scripts/replay.mjs runs the detectors over a recording.
// Nobody else's video touches the disk, and nothing is recorded unless both variables are set.
const recordingName = /^\d{8}T\d{6}Z-[a-f0-9]{10}$/;

export function recordingPlan(env = process.env) {
  const tags = new Set((env.XBOX_RECORD_TENANTS ?? '').split(',').map(tag => tag.trim()).filter(tag => /^[a-f0-9]{10}$/.test(tag)));
  const dir = env.XBOX_RECORD_DIR;
  if (!dir || !tags.size) return null;
  return tag => tags.has(tag) ? createRecorder({ dir, tag }) : null;
}

async function sizeOf(path) {
  let bytes = 0;
  for (const name of await readdir(path).catch(() => [])) bytes += (await stat(join(path, name)).catch(() => ({ size: 0 }))).size;
  return bytes;
}

// Starts one recording of at most maxBytes of video. Earlier recordings are removed first, oldest first, until
// this one fits in totalBytes.
export async function createRecorder({ dir, tag, maxBytes = 320 * 2 ** 20, totalBytes = 900 * 2 ** 20, maxTraceBytes = 32 * 2 ** 20,
  clock = Date.now }) {
  const started = clock();
  const earlier = [];
  for (const name of (await readdir(dir).catch(() => [])).filter(name => recordingName.test(name)).sort())
    earlier.push({ name, bytes: await sizeOf(join(dir, name)) });
  let total = earlier.reduce((sum, item) => sum + item.bytes, 0);
  while (earlier.length && total + maxBytes > totalBytes) {
    const oldest = earlier.shift();
    await rm(join(dir, oldest.name), { recursive: true, force: true });
    total -= oldest.bytes;
  }
  const name = new Date(started).toISOString().replace(/[-:]|\.\d+/g, '') + '-' + tag;
  const path = join(dir, name);
  await mkdir(path, { recursive: true });
  const video = createWriteStream(join(path, 'video.h264'));
  const trace = createWriteStream(join(path, 'trace.jsonl'));
  let dead = false, closed = false, full = false, bytes = 0, frame = 0, traced = 0;
  // A full or failing disk ends the recording, never the stream.
  for (const stream of [video, trace]) stream.on('error', () => { dead = true; });
  const line = (value, always = false) => {
    if (dead || closed || (traced > maxTraceBytes && !always)) return;
    const text = JSON.stringify({ t: clock() - started, ...value }) + '\n';
    traced += text.length;
    trace.write(text);
  };
  line({ k: 'start', at: new Date(started).toISOString(), tag });
  return {
    name, path,
    // Every chunk written to the decoder, in order.
    video(chunk) {
      if (dead || closed || full) return;
      if (bytes + chunk.length > maxBytes) { full = true; line({ k: 'full', bytes, frame }); return; }
      bytes += chunk.length;
      video.write(chunk);
    },
    // Every frame the decoder published; bytes is how much video had been written by then.
    frame({ id }) { frame = id; line({ k: 'frame', id, bytes }); },
    // Anything the receiver read, decided or sent, stamped with the newest frame.
    note(event) { line({ k: 'note', frame, ...event }); },
    async close(reason) {
      if (closed) return;
      line({ k: 'end', reason, frames: frame, bytes }, true);
      closed = true;
      await Promise.all([video, trace].map(stream => new Promise(resolve => stream.end(resolve))));
    },
  };
}

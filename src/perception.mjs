import { promptStrip, subtitleStrip } from './flight-hud.mjs';
import { bannerOf, compassOf, panOf, thumbOf, createSubtitleReader, idleCameraHint, readMenu, readPrompt, regionSignature, regions, routeOf,
  sceneOf, signatureDistance, similar, subtitleKind } from './hud.mjs';
import { enhance, inkOf, lumaRegion, toPgm } from './ocr.mjs';
import { minimapVisible } from './xbox-look.mjs';

export function frameRoute(frame, compass) {
  if (!frame?.minimap || frame.data?.length !== 640 * 360 * 3) return null;
  if (!(compass ?? compassOf(frame.data)).visible && !minimapVisible(frame.data)) return null;
  return routeOf(frame.minimap);
}

const maxEvents = 120;
const subtitleKeepMs = 30_000;

// Where each text region is read from: the decoder's native-resolution strip when it has one, otherwise
// the 640x360 frame. `scale` upscales for tesseract, `psm` is its page segmentation mode.
const sources = {
  subtitle: frame => frame.subtitle?.length === subtitleStrip.width * subtitleStrip.height * 3
    ? { data: frame.subtitle, stride: subtitleStrip.width, box: { x: 0, y: 0, w: subtitleStrip.width, h: subtitleStrip.height }, scale: 2 }
    : { data: frame.data, stride: 640, box: regions.subtitle, scale: 3 },
  prompt: frame => frame.prompt?.length === promptStrip.width * promptStrip.height * 3
    ? { data: frame.prompt, stride: promptStrip.width, box: { x: 0, y: 0, w: promptStrip.width, h: promptStrip.height }, scale: 3 }
    : { data: frame.data, stride: 640, box: regions.prompt, scale: 4 },
  center: frame => ({ data: frame.data, stride: 640, box: regions.center, scale: 2 }),
  help: frame => ({ data: frame.data, stride: 640, box: regions.help, scale: 3, lineConf: 88 }),
  screen: frame => ({ data: frame.data, stride: 640, box: { x: 0, y: 0, w: 640, h: 360 }, scale: 2, psm: 11 }),
};
// A region with ink is read again at least this often even if its picture never holds still: subtitles sit
// over a moving world while walking or driving.
const periods = { subtitle: 700, prompt: 1000, center: 2000, help: 2500, screen: 1500 };
const regionsFor = { gameplay: ['prompt', 'subtitle', 'center', 'help'], cutscene: ['subtitle'], blurred: ['screen'], black: [],
  idle_camera: ['subtitle'] };

// Reads the screen a few times a second: the scene class and compass on every new frame, and OCR of a
// text region only when its pixels settle on something new. Keeps the latest readings and a ring buffer of
// events (new subtitle or objective, prompt shown or gone, screen changes, banners, menus).
export function createPerception({ decoder, ocr, report = () => {}, tickMs = 250, agentInput = () => false, quietIdleMs = 45_000,
  handBackMs = 8000, onPersonInput = () => {} }) {
  let lastFrameId = 0, nextEventId = 1, stopped = false;
  const events = [];
  const now = () => performance.now();
  const state = {
    // idle: false, or how the idle camera was told: 'hint' (its hint bar was read) or 'quiet' (a silent "cutscene").
    scene: null, sceneSince: now(), candidate: null, candidateCount: 0, idle: false, lineAt: 0,
    compass: { visible: false, markers: [] }, compassAt: 0, route: null,
    subtitles: [], objective: null, prompt: null, help: null, menu: null, notice: null, mission: null,
  };
  const subtitles = createSubtitleReader();
  const region = Object.fromEntries(Object.keys(sources).map(name =>
    [name, { previous: null, readSig: null, reading: false, readAt: 0, text: '' }]));
  const watchers = new Map();

  function emit(type, fields = {}) {
    const event = { id: nextEventId++, type, at: now(), ...fields };
    events.push(event);
    if (events.length > maxEvents) events.shift();
    for (const watcher of [...watchers.keys()]) watcher(event);
    report({ stage: 'event', type, text: fields.text?.slice(0, 80) });
    return event;
  }

  function setScene(scene) {
    if (scene === state.scene) return;
    const from = state.scene;
    state.scene = scene;
    if (from === null) { state.sceneSince = now(); return; }
    // The idle camera cuts between plain and letterboxed shots; to the caller it stays the idle camera until
    // the HUD comes back (see tick) or a menu or black screen replaces it.
    if (state.idle && (scene === 'gameplay' || scene === 'cutscene')) return;
    state.sceneSince = now();
    const shown = state.idle ? 'idle_camera' : from;
    state.idle = false;
    emit('screen_changed', { from: shown, to: scene });
    if (scene === 'cutscene') emit('cutscene_started');
    if (shown === 'cutscene') emit('cutscene_ended');
    if (from === 'blurred' && state.menu) {
      emit('menu_closed', { text: state.menu.screen });
      state.menu = null;
    }
  }

  function enterIdle(by) {
    if (state.idle) {
      if (by === 'hint') state.idle = 'hint';
      return;
    }
    if (state.scene !== 'gameplay' && state.scene !== 'cutscene') return;
    const from = state.scene;
    state.idle = by;
    state.sceneSince = now();
    emit('screen_changed', { from, to: 'idle_camera' });
    if (from === 'cutscene') emit('cutscene_ended');
  }

  function onSubtitle(lines) {
    const text = lines.map(line => line.text).join(' ').trim();
    // The idle camera's hint bar, read whole or in part ("SEI"), is not a line anyone says.
    if (idleCameraHint.test(text)) return enterIdle('hint');
    const kind = subtitleKind(text);
    // A line someone says has two words at least: the idle camera's night shots read as stray fragments ("rad").
    const spoken = kind && text.split(/\s+/).length >= 2;
    // A silent cutscene taken for the idle camera (see tick) that starts talking was a cutscene after all.
    if (state.idle === 'quiet' && spoken) {
      state.idle = false;
      state.sceneSince = now();
      emit('screen_changed', { from: 'idle_camera', to: state.scene });
      if (state.scene === 'cutscene') emit('cutscene_started');
    }
    if (state.idle) return;
    if (spoken) state.lineAt = now();
    const read = subtitles.read(lines);
    // Read the strip again on the next tick rather than after the usual period, so a new objective counts fast.
    if (read.pending) region.subtitle.readAt = -Infinity;
    if (read.dialogue) addDialogue(read.dialogue);
    if (read.objective?.change === 'upgraded') state.objective.text = read.objective.text;
    else if (read.objective) {
      state.objective = { text: read.objective.text, at: now() };
      state.subtitles.push({ text: read.objective.text, kind: 'objective', at: now(), seen: now() });
      if (state.subtitles.length > 8) state.subtitles.shift();
      emit('objective_changed', { text: read.objective.text });
    }
  }

  function addDialogue(text) {
    const last = state.subtitles.findLast(line => line.kind === 'dialogue');
    if (last && similar(last.text, text)) {
      // A longer reading of the same line (the second line faded in) replaces the shorter one.
      if (text.length > last.text.length) last.text = text;
      last.seen = now();
      return;
    }
    state.subtitles.push({ text, kind: 'dialogue', at: now(), seen: now() });
    if (state.subtitles.length > 8) state.subtitles.shift();
    emit('subtitle', { text });
  }

  // A prompt change counts once two readings in a row agree: the scene moving behind the strip (foliage
  // while driving) reads as stray words ("WAS", "AN Ne") for one reading, and a real prompt stays put.
  let promptCandidate = null, promptAgreed = 0;
  const samePrompt = (a, b) => (!a && !b) || Boolean(a && b && similar(a.text, b.text) && a.button === b.button);
  function onPrompt(lines) {
    const { prompt, menuHints } = readPrompt(lines);
    if (menuHints) return;
    if (samePrompt(prompt, promptCandidate)) promptAgreed++;
    else { promptCandidate = prompt; promptAgreed = 1; }
    // Read the strip again on the next tick rather than after the usual period, so a real prompt counts fast.
    if (promptAgreed < 2) { region.prompt.readAt = -Infinity; return; }
    if (prompt && (!state.prompt || !similar(state.prompt.text, prompt.text) || state.prompt.button !== prompt.button)) {
      state.prompt = { ...prompt, at: now() };
      emit('prompt_shown', { text: prompt.text, button: prompt.button });
    } else if (!prompt && state.prompt) {
      emit('prompt_gone', { text: state.prompt.text });
      state.prompt = null;
    }
  }

  function onCenter(lines) {
    const text = lines.map(line => line.text).join(' ');
    const banner = bannerOf(text);
    if (!banner) return;
    if (state.notice?.type === banner && now() - state.notice.at < 10_000) return;
    state.notice = { type: banner, text, at: now() };
    emit(banner, { text });
  }

  function onHelp(lines) {
    const text = lines.map(line => line.text).join(' ').trim();
    if (text.split(/\s+/).length < 3) {
      state.help = null;
      return;
    }
    if (state.help && similar(state.help.text, text)) return;
    state.help = { text, at: now() };
    emit('help_shown', { text });
  }

  function onScreen(lines) {
    const menu = readMenu(lines);
    const before = state.menu;
    state.menu = { ...menu, lines: lines.map(line => line.text), at: now() };
    // The pause menu names the current mission; it stays known after the menu closes. While the menu fades
    // in, OCR can drop a word ("TRIP" for "GIRLS' TRIP"), so a reading inside the known name is not a change.
    const known = state.mission && menu.mission && state.mission.chapter === menu.chapter && state.mission.name.includes(menu.mission);
    if (menu.mission && !known) {
      state.mission = { chapter: menu.chapter, name: menu.mission, at: now() };
      emit('mission_read', { text: (menu.chapter ? `chapter ${menu.chapter}: ` : '') + menu.mission });
    } else if (menu.mission) state.mission.at = now();
    if (menu.screen === 'disconnected' && before?.screen !== 'disconnected') emit('controller_disconnected');
    else if (menu.screen !== 'blurred' && (!before || before.screen !== menu.screen || before.title !== menu.title))
      emit('menu_opened', { text: menu.screen === 'pause_menu' ? 'pause menu' : menu.title ?? menu.screen,
        expected: agentInput('Menu') });
  }

  const handlers = { subtitle: onSubtitle, prompt: onPrompt, center: onCenter, help: onHelp, screen: onScreen };

  function absent(name) {
    const slot = region[name];
    if (name === 'subtitle') return;
    if (name === 'prompt') onPrompt([]);
    if (name === 'help') state.help = null;
    if (name === 'screen' && state.menu?.screen !== 'blurred') state.menu = { screen: 'blurred', items: [], lines: [], at: now() };
    slot.text = '';
  }

  // OCR a region when its picture settles on something new, or when its period has passed. Returns the
  // read in flight, if this call started one.
  function consider(name, frame, force = false) {
    const slot = region[name];
    const source = sources[name](frame);
    const sig = regionSignature(source.data, source.stride, source.box);
    const settled = signatureDistance(sig, slot.previous) < 3;
    slot.previous = sig;
    const due = force || (settled && signatureDistance(sig, slot.readSig) > 4) || now() - slot.readAt > periods[name];
    if (slot.reading || !due) return;
    const { w, h } = source.box;
    const enhanced = enhance(lumaRegion(source.data, source.stride, source.box), w, h, 8);
    slot.readSig = sig;
    const ink = inkOf(enhanced, w, h);
    if (ink.share < 0.002 || ink.bands < 2) {
      slot.readAt = now();
      return absent(name);
    }
    slot.reading = true;
    const startedScene = state.scene;
    return ocr.read(toPgm(enhanced, w, h, source.scale), source.psm ?? 6, { lineConf: source.lineConf ?? 80 }).then(lines => {
      slot.reading = false;
      slot.readAt = now();
      if (stopped || lines === null) return;
      // A menu read that finishes after the menu closed describes a screen that is gone.
      if (name === 'screen' && state.scene !== startedScene) return;
      slot.text = lines.map(line => line.text).join('\n');
      if (!lines.length) return absent(name);
      handlers[name](lines);
    }, () => { slot.reading = false; });
  }

  let lastNeutralCompass = null, lastNeutralThumb = null, pans = 0;
  function watchForHuman(compass, data) {
    // Camera motion we did not cause: compass markers shift, or the whole picture pans, while our pad is neutral.
    const at = now();
    // The game owns the camera for handBackMs after it hands control back (a cutscene, menu or idle camera ends):
    // live, it swung behind the player 5 s after a cutscene with nobody at the controller. The first screen of a
    // stream is no hand-back.
    const handBack = events.findLast(event => event.type === 'screen_changed');
    if (agentInput() || state.scene !== 'gameplay' || state.idle || (handBack && at - handBack.at < handBackMs)) {
      lastNeutralCompass = lastNeutralThumb = null;
      pans = 0;
      return;
    }
    const turn = compassTurn(compass, at);
    // The compass only helps with a marker on it, and the HUD can be hidden: live, a take went through while the
    // compass was empty. A picture that slides sideways on two readings in a row is the camera turning too.
    // Readings 0.4 to 1.5 s apart, so a slow turn moves the picture far enough to tell.
    let pan = null;
    if (!lastNeutralThumb || at - lastNeutralThumb.at > 1500) { lastNeutralThumb = { at, thumb: thumbOf(data) }; pans = 0; }
    else if (at - lastNeutralThumb.at >= 400) {
      const thumb = thumbOf(data);
      pan = panOf(lastNeutralThumb.thumb, thumb);
      lastNeutralThumb = { at, thumb };
      pans = pan.panned ? pans + 1 : 0;
    }
    if (turn < 10 && !(pan?.panned && pans >= 2)) return;
    // Every hand turn counts for who has the controller; the event is said at most every 15 s.
    onPersonInput();
    const recent = events.findLast(event => event.type === 'human_input_suspected');
    if (!recent || at - recent.at > 15_000)
      emit('human_input_suspected', turn >= 10
        ? { text: 'the camera turned while the agent sent no input', turn_deg: Math.round(turn) }
        : { text: 'the picture panned while the agent sent no input', shift_px: pan.shift_px });
  }

  // The smallest shift of the compass markers since the last reading 0.8 to 1.5 s ago, in degrees.
  function compassTurn(compass, at) {
    if (!compass.markers.length) { lastNeutralCompass = null; return 0; }
    if (!lastNeutralCompass || at - lastNeutralCompass.at > 1500) { lastNeutralCompass = { at, markers: compass.markers }; return 0; }
    if (at - lastNeutralCompass.at < 800) return 0;
    // A turn shifts every marker by the same angle. Each marker is matched to its nearest earlier marker of its colour
    // (live, two pink shops 123° apart read as a turn on every reading), and the camera turned only when even the
    // smallest shift is 10° or more: a marker coming into view on a still camera is not a turn either.
    const shifts = compass.markers.flatMap(marker => {
      const same = lastNeutralCompass.markers.filter(old => old.color === marker.color);
      return same.length ? [Math.min(...same.map(old => Math.abs(old.bearing_deg - marker.bearing_deg)))] : [];
    });
    lastNeutralCompass = { at, markers: compass.markers };
    return shifts.length ? Math.min(...shifts) : 0;
  }

  function tick() {
    const frame = decoder.latest;
    if (!frame || frame.id === lastFrameId || frame.data?.length !== 640 * 360 * 3) return;
    lastFrameId = frame.id;
    const { scene } = sceneOf(frame.data);
    // A scene must hold for two readings, so a single odd frame does not flap the class. That holds for the
    // first reading too: the first frames of a new stream can be letterboxed while the video settles.
    if (scene === state.candidate) state.candidateCount++;
    else { state.candidate = scene; state.candidateCount = 1; }
    if (state.candidateCount >= 2) setScene(scene);
    // The idle camera does not always show its hint bar (its night shots never did, live), and its letterboxed shots
    // read as a cutscene. A cutscene in which nobody has said a line for quietIdleMs is taken for the idle camera.
    if (state.scene === 'cutscene' && !state.idle && now() - Math.max(state.sceneSince, state.lineAt) > quietIdleMs) enterIdle('quiet');
    if (state.scene === 'gameplay') {
      state.compass = compassOf(frame.data);
      state.route = frameRoute(frame, state.compass);
      state.compassAt = now();
      watchForHuman(state.compass, frame.data);
      // The compass coming back means the HUD is back: the idle camera has ended.
      if (state.idle && state.compass.visible) {
        state.idle = false;
        state.sceneSince = now();
        emit('screen_changed', { from: 'idle_camera', to: 'gameplay' });
      }
    }
    for (const name of regionsFor[state.idle ? 'idle_camera' : state.scene] ?? []) consider(name, frame);
  }
  const timer = setInterval(() => {
    try { tick(); } catch (error) { report({ stage: 'perception_error', error: error.message.slice(0, 80) }); }
  }, tickMs);

  const age = at => Math.round((now() - at) / 100) / 10;
  return {
    // The current readings in caller-facing form.
    snapshot() {
      const at = now();
      const screen = state.idle ? 'idle_camera' : state.scene === 'blurred' ? state.menu?.screen ?? 'blurred' : state.scene ?? 'unknown';
      return {
        screen, screen_s: Math.round((at - state.sceneSince) / 1000),
        mission: state.mission ? { chapter: state.mission.chapter, name: state.mission.name, age_s: age(state.mission.at) } : null,
        objective: state.objective ? { text: state.objective.text, age_s: age(state.objective.at) } : null,
        subtitles: state.subtitles.filter(line => at - line.seen < subtitleKeepMs).slice(-3)
          .map(line => ({ text: line.text, kind: line.kind, age_s: age(line.at) })),
        prompt: state.prompt ? { text: state.prompt.text, button: state.prompt.button, age_s: age(state.prompt.at) } : null,
        help: state.help?.text ?? null,
        menu: state.scene === 'blurred' && state.menu && state.menu.screen !== 'blurred'
          ? { screen: state.menu.screen, chapter: state.menu.chapter, mission: state.menu.mission, items: state.menu.items.slice(0, 12) }
          : null,
        compass: screen === 'gameplay' ? { visible: state.compass.visible, markers: state.compass.markers } : null,
        route: screen === 'gameplay' ? state.route : null,
      };
    },
    // The compass of the newest frame, read now (the autopilot steers with this at frame rate).
    compassNow() {
      const frame = decoder.latest;
      return frame?.data?.length === 640 * 360 * 3 ? compassOf(frame.data) : { visible: false, markers: [] };
    },
    // The GPS route on the minimap of the newest frame, or null when none is drawn.
    routeNow: () => frameRoute(decoder.latest),
    scene: () => state.scene,
    // True while GTA's idle camera has the screen (the HUD is hidden until some input arrives).
    idle: () => Boolean(state.idle),
    menu: () => state.menu,
    prompt: () => state.prompt,
    lastEventId: () => nextEventId - 1,
    // Records something the receiver did (a task ending), in the same event stream as what it saw.
    note: (type, fields) => emit(type, fields),
    eventsSince(id) {
      const at = now();
      return events.filter(event => event.id > id).map(({ id: eventId, at: when, ...rest }) =>
        ({ id: eventId, ...rest, age_s: Math.round((at - when) / 100) / 10 }));
    },
    // Resolves with the first event the predicate accepts, or null after timeoutMs.
    waitFor(accept, timeoutMs, signal) {
      return new Promise(resolve => {
        if (stopped || signal?.aborted) return resolve(null);
        const done = event => {
          clearTimeout(deadline);
          watchers.delete(watcher);
          signal?.removeEventListener('abort', aborted);
          resolve(event);
        };
        const watcher = event => { if (accept(event)) done(event); };
        const aborted = () => done(null);
        const deadline = setTimeout(() => done(null), timeoutMs);
        watchers.set(watcher, done);
        signal?.addEventListener('abort', aborted, { once: true });
      });
    },
    // OCR the whole screen now, whatever the scene (menus, phone, map labels, any text on screen).
    async readScreen() {
      const frame = decoder.latest;
      if (!frame) return null;
      const source = sources.screen(frame);
      const enhanced = enhance(lumaRegion(source.data, source.stride, source.box), 640, 360, 8);
      const lines = await ocr.read(toPgm(enhanced, 640, 360, 2), 11);
      if (lines === null) return null;
      if (state.scene === 'blurred') onScreen(lines);
      return lines.map(line => line.text);
    },
    // Re-reads the prompt region now instead of waiting for it to change; resolves when the read is done.
    async refreshPrompt() {
      const frame = decoder.latest;
      if (!frame || state.scene !== 'gameplay') return;
      if (region.prompt.reading) await new Promise(resolve => setTimeout(resolve, 400));
      await consider('prompt', frame, true);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const done of [...watchers.values()]) done(null);
    },
  };
}

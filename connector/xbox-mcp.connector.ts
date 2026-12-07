import { ConnectorRuntime, type ActionContext, type ActionResult } from '@lobu/connector-sdk';
// Portable HTTP-only code: no Node imports, sockets or peer state. The receiver in the cluster holds the Xbox stream;
// this connector forwards one bounded request per action with the caller's Microsoft sign-in. Lobu hands the
// connector a placeholder for the access token and swaps the real one into the Authorization header on the way out,
// so the receiver signs in to Xbox Live as the caller and serves only that caller's console.
const operations = ['status', 'state', 'look', 'wait', 'control', 'go', 'interact', 'menu', 'stop', 'press', 'hold', 'release', 'disconnect'];

const defaultReceiver = 'http://127.0.0.1:18744';

function receiverOrigin(value: unknown = defaultReceiver) {
  if (typeof value !== 'string') throw Error('Invalid receiver origin');
  const url = new URL(value);
  const permitted = (url.protocol === 'https:' && !url.port && /\.(?:lobu\.ai|ts\.net)$/.test(url.hostname)) ||
    (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port);
  if (!permitted || url.href !== url.origin + '/') throw Error('Invalid receiver origin');
  return url.origin;
}

// The console to play on when more than one is on, sent URI-encoded so any console name fits in a header.
function consoleHeader(value: unknown): Record<string, string> {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value !== 'string' || value.length > 64 || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw Error('Invalid console name');
  return { 'x-xbox-console': encodeURIComponent(value) };
}

async function request(origin: string, path: string, headers: Record<string, string>, body: unknown, timeout: number) {
  const res = await fetch(origin + path, { method: 'POST', redirect: 'error',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  let size = 0;
  const chunks: Uint8Array[] = [];
  const reader = res.body?.getReader();
  if (!reader) throw Error('Missing receiver response');
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; if (size > 3 * 1024 * 1024) throw Error('Receiver response too large');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  // A proxy error page in front of a stopped receiver is not JSON.
  let output: Record<string, any> = {};
  try { output = JSON.parse(new TextDecoder().decode(bytes)); } catch { if (res.ok) throw Error('Invalid receiver response'); }
  return { res, output };
}

export async function executeHttp(ctx: ActionContext): Promise<ActionResult> {
  if (!operations.includes(ctx.actionKey)) return { success: false, error: 'Unknown action' };
  const token = ctx.credentials?.accessToken;
  if (typeof token !== 'string' || !/^[\x21-\x7e]{20,8192}$/.test(token))
    return { success: false, error: 'Connect your Microsoft account: sign in on this Lobu connection with the account that owns the Xbox.' };
  const { res, output } = await request(receiverOrigin(ctx.config.receiver_origin ?? undefined), '/v2/xbox/' + ctx.actionKey,
    { authorization: 'Bearer ' + token, ...consoleHeader(ctx.config.console_name) }, ctx.input ?? {}, 18_000);
  if (res.status === 202) return { success: true, output: { state: 'connecting', retry_after_ms: output.retry_after_ms,
    message: 'The Xbox stream is starting. Call state or look again in about ' + Math.ceil((output.retry_after_ms ?? 3000) / 1000) + ' seconds.' } };
  if (!res.ok) return { success: false, error: typeof output.reason === 'string' ? output.reason.slice(0, 300) :
    // No readable reason: a proxy or the edge answered for the receiver (restarting, or not running).
    [502, 503, 504].includes(res.status) ? `The Xbox receiver did not answer (HTTP ${res.status}). It may be restarting: call state again in a few seconds.`
      : 'Xbox receiver HTTP ' + res.status };
  const { base64, mime, ...metadata } = output;
  if (base64 === undefined) return { success: true, output };
  if (mime !== 'image/jpeg' || typeof base64 !== 'string' || !base64.startsWith('/9j/'))
    return { success: false, error: 'Expected a JPEG attachment' };
  return { success: true, output: { ...metadata, attachments: [{ filename: 'xbox-look.jpg', mime_type: mime, data: base64 }] } };
}

const epoch = { type: 'string', pattern: '^[a-f0-9-]{36}$',
  description: 'epoch from your latest state or look reply; it changes when the stream restarts' };
const control_key = { type: 'string', pattern: '^[a-f0-9-]{36}$',
  description: 'Private controller key returned by your successful control take. Include it in your later calls while you drive. Do not share it.' };
const padInputs = ['A', 'B', 'X', 'Y', 'Menu', 'View', 'DPadUp', 'DPadDown', 'DPadLeft', 'DPadRight', 'LeftShoulder', 'RightShoulder',
  'LeftThumb', 'RightThumb', 'LeftTrigger', 'RightTrigger', 'LeftThumbXAxis', 'LeftThumbYAxis', 'RightThumbXAxis', 'RightThumbYAxis'];
const button = { type: 'string', enum: padInputs };
const value = { type: 'number', minimum: -1, maximum: 1,
  description: 'Buttons take 1 (0 to let go). Triggers take 0..1. Stick axes take -1..1: X runs left (-1) to right (1); Y runs up (-1, stick pushed forward) to down (1, stick pulled back).' };
const watch = { type: 'boolean', description: 'Watch while the person or another agent plays (default false): you get the ' +
  'events since your previous watch without taking them from the player, no next, and your calls do not keep a running ' +
  'task alive. Reads without the driver control_key automatically watch while a driver owns the controller.' };
const image = { type: 'boolean', description: 'Also return a JPEG of the screen (default false; state already carries the text reading).' };
const markers = ['yellow', 'blue', 'green', 'pink', 'purple', 'orange', 'red'];
const waitFor = ['event', 'task_end', 'subtitle', 'objective', 'prompt', 'cutscene_end', 'gameplay', 'menu', 'banner', 'change'];
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const action = (name: string, kind: 'read' | 'write', inputSchema: Record<string, unknown>, description: string) =>
  ({ name, kind, inputSchema, description, annotations: { openWorldHint: true, idempotentHint: kind === 'read' } });

export default class XboxConnector extends ConnectorRuntime {
  readonly definition = {
    key: 'xbox-mcp', name: 'Xbox live console', version: '0.6.2',
    description: 'Watch and play your own Xbox. The connection signs in with the Microsoft account that owns the console; ' +
      'remote features must be on (Xbox Settings > Devices & connections > Remote features) and the console on. Every reply while connected carries summary (one line: screen, mission, objective, ' +
      'prompt, last subtitle, compass markers, running task), the same fields structured, events since your previous call, and ' +
      'next: {call, input, why}, the call that moves the game forward from here. Keep playing until the goal is done: after ' +
      'every reply make the next call (next, or a better one when you know more) and never end your turn while the goal is ' +
      'open. A reply without a tool call ends your turn, and a running task stops 15 s later. A refusal or a failed task is ' +
      'information, not a reason to stop: read it, call state, and try another way. Stop only when the person says so, takes ' +
      'the controller, or the goal is done. ' +
      'The agent starts without the controller and must call control take before any input: it is refused while the person ' +
      'is playing with their own controller, and when they pick it up later every input is refused (person_playing) until they ' +
      'put it down and the agent takes control again. ' +
      'Loop: state (starts the stream) -> control take -> menu read_mission if the mission is unknown -> go toward the compass marker of the ' +
      'objective -> wait -> interact when a prompt shows -> wait for cutscene_end or gameplay. go runs in the receiver at frame ' +
      'rate; keep calling wait (or state) at least every 15 s or the task stops on its own. press, hold and release drive the ' +
      'controller directly for anything else. The stream stops after five idle minutes. Before playing, read ' +
      'the installed "xbox-live-copilot" skill via client.skills.get. Use available guides for ' +
      'mission context. Where the player is in the story comes from menu read_mission, not from memory.',
    authSchema: {
      methods: [{
        type: 'oauth' as const,
        provider: 'microsoft',
        scope: 'connection' as const,
        required: true,
        description: 'Sign in on Microsoft with the personal account that owns the Xbox.',
        authorizationUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
        // Microsoft returns these spellings when redeeming an Xbox code.
        requiredScopes: ['XboxLive.signin', 'XboxLive.offline_access'],
        usePkce: true,
        tokenEndpointAuthMethod: 'client_secret_post' as const,
        clientIdKey: 'MICROSOFT_CLIENT_ID',
        clientSecretKey: 'MICROSOFT_CLIENT_SECRET',
        setupInstructions: 'Use a Microsoft app registration for personal accounts and register {{redirect_uri}} as a Web callback.',
      }],
    },
    optionsSchema: object({
      console_name: { type: 'string', maxLength: 64,
        description: 'Name of the Xbox to play on, as shown in Xbox Settings > System > Console info. Needed only when more than one of your consoles is on.' },
      receiver_origin: { type: 'string', description: 'Xbox receiver HTTPS origin (default ' + defaultReceiver + ')' },
    }, []),
    feeds: {},
    actions: Object.fromEntries(Object.entries({
      status: action('Xbox stream status', 'read', object({}),
        'Says whether the stream is idle, connecting or connected, why the last attempt failed, what the controller holds, the ' +
        'running task, and when an idle stream will stop. Never starts the stream and sends no input.'),
      state: action('Read the Xbox screen as text', 'read', object({
        epoch, control_key,
        watch,
      }, []),
        'The fast way to know where things stand, without an image. Starts the stream if idle (answers state "connecting" until ' +
        'it is up). Returns summary; screen (gameplay, cutscene, idle_camera, pause_menu, menu, disconnected, black) and how long it has been ' +
        'so; mission (chapter and name, once read from the pause menu); objective (the last instruction line, e.g. "Go to the ' +
        'store."); prompt (a proximity prompt such as "LINDA" with its button); subtitles (recent dialogue lines); help; menu ' +
        '(items when a menu is open); compass (markers with colour and bearing_deg: negative is left, positive is right of where ' +
        'the camera faces); route (the GPS route on the minimap: bearing_deg of the road ahead, off_route_px; null when none is ' +
        'drawn); task; controller; events since your previous call (each with age_s); next (the call to make now, ' +
        'with its input and why). Sends no input. Pass watch: true when someone else is playing.'),
      look: action('See the Xbox screen', 'read', object({
        epoch, control_key,
        renew_holds: { type: 'boolean', description: 'Renew sustained holds while looking (default true; never while watching).' },
        watch,
      }, []),
      'Everything state returns, plus one image covering everything since your previous look. Starts the stream if idle. Tiles ' +
        'run oldest first, left to right then top to bottom, labelled with seconds before the look; the last game tile is now. ' +
        'When a minimap is visible (look.map_cell) an enlarged MAP cell comes last; when subtitles appeared a SUB row below the ' +
        'grid shows every distinct line. Use it when the text reading is not enough. Sends no input.'),
      wait: action('Wait for something to happen on the Xbox', 'read', object({
        epoch, control_key,
        for: { type: 'array', minItems: 1, items: { type: 'string', enum: waitFor },
          description: 'What ends the wait. Default: task_end, banner and menu while a task runs; otherwise any event. ' +
            'subtitle covers dialogue and objectives; banner is mission passed/failed, wasted, busted; change is any visible change.' },
        timeout_ms: { type: 'integer', minimum: 200, maximum: 14000, description: 'Longest wait, default 8000' },
        min_change: { type: 'number', minimum: 0.2, maximum: 10, description: 'Visual change needed when waiting for change (default 1)' },
        renew_holds: { type: 'boolean', description: 'Keep sustained holds alive while waiting (default true).' },
        image,
      }, []),
      'Blocks until one of the asked events happens or timeout_ms passes, then returns the state with wait.trigger (the event, ' +
        'or timeout; no_task_running, already_gameplay or not_in_cutscene when it was already true). Waiting keeps a running go ' +
        'task alive. Use it to sit through dialogue, cutscenes and drives instead of polling. Sends no input.'),
      control: action('Take or give back the controller', 'write', object({
        epoch, control_key,
        action: { type: 'string', enum: ['take', 'give'],
          description: 'take: start sending inputs; refused (person_playing) while the person moved their controller in the last ' +
            '20 s or does during a 3 s check, or while another session holds the controller. Save the returned control_key for later calls. give: use your control_key to hand back the controller' },
      }, ['epoch', 'action']),
      'Every input (go, interact, menu other than read_screen, press, hold) needs the controller. Take it only when the person ' +
        'wants you to play. If they move their own controller, the receiver stops your task, lets go and refuses inputs ' +
        '(person_playing, event person_took_control) until they hand it back and you take it again. control.owner in every ' +
        'reply says who has it: none, agent or person.'),
      go: action('Walk or drive toward a compass marker', 'write', object({
        epoch, control_key,
        target: { type: 'string', enum: [...markers, 'forward'],
          description: 'Colour of the compass marker to head for (the objective marker is usually yellow), or forward to keep going straight.' },
        pace: { type: 'string', enum: ['walk', 'run', 'sprint'], description: 'Default run' },
        mode: { type: 'string', enum: ['on_foot', 'vehicle'], description: 'on_foot turns the camera and walks; vehicle steers and accelerates, following the GPS route on the minimap while one is drawn. Default on_foot' },
        stop_on: { type: 'array', items: { type: 'string', enum: ['prompt', 'objective', 'subtitle', 'banner'] },
          description: 'What ends the task as arrived. Default prompt and objective; a banner always ends it.' },
        max_s: { type: 'integer', minimum: 1, maximum: 120, description: 'Give up after this many seconds, default 30' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 14000, description: 'How long to wait before answering, default 6000; the task keeps running after the reply' },
        image,
      }, ['epoch', 'target']),
      'Starts a task in the receiver that steers toward the marker every frame, sends the stick inputs, backs off and turns ' +
        'when stuck, and stops at a prompt or a new objective. Answers when the task ends or after wait_ms with task (status ' +
        'moving, arrived, stopped or stuck; reason; bearing_deg; steering: route or compass; recoveries). In a vehicle it ' +
        'requires the GPS route on the minimap and stops when the route is missing or lost. While it runs, call wait (default waits for it to ' +
        'end) within every 15 s or it stops with lease_expired; a vehicle is paused when that happens. A target colour not on ' +
        'the compass ends with target_not_found. Works only in gameplay. stop, press, hold or a new go end it.'),
      interact: action('Use the prompt on screen', 'write', object({
        epoch, control_key,
        expect: { type: 'string', maxLength: 60, description: 'Text the prompt must contain (e.g. "Linda"); refuses when it does not' },
        button: { ...button, description: 'Button to press when the prompt button was not read or there is no prompt' },
        hold_ms: { type: 'integer', minimum: 30, maximum: 3000, description: 'Default 1200 for triggers, 150 for buttons' },
        image,
      }, ['epoch']),
      'Presses the button the visible prompt names (prompt.button in state), then waits up to 1.5 s for what follows. Refuses ' +
        'with the prompt text when expect does not match or no prompt is on screen. Ends a running task first.'),
      menu: action('Pause, resume or read the menu', 'write', object({
        epoch, control_key,
        action: { type: 'string', enum: ['pause', 'resume', 'read_mission', 'read_screen'],
          description: 'pause opens the pause menu; resume closes menus with B; read_mission pauses, reads chapter and mission ' +
            'name, and resumes if it was playing; read_screen reads every text line on screen without input' },
        image,
      }, ['action']),
      'Safe menu actions only: never restarts, quits or loads. Use pause before thinking about something risky mid-mission, ' +
        'read_mission when state.mission is null. Needs epoch except read_screen.'),
      stop: action('Stop the task and let go', 'write', object({ epoch, control_key }, []),
        'Ends a running go task (returned as stopped_task) and lets go of every input. Requires your control_key while a session owns the controller.'),
      press: action('Press one Xbox controller input', 'write', object({
        epoch, control_key, button, value: { ...value, description: 'Default 1. ' + value.description },
        duration_ms: { type: 'integer', minimum: 30, maximum: 1000, description: 'How long to press, default 100' },
        image,
      }, ['epoch', 'button']), 'Presses one button, trigger or stick direction for duration_ms, then lets it go. Menus: A selects, ' +
        'B backs out, D-pad moves. Ends a running task. Needs the epoch and live video.'),
      hold: action('Hold Xbox controller inputs', 'write', object({
        epoch, control_key,
        inputs: { type: 'array', minItems: 1, maxItems: 4, items: object({
          button, value,
          ttl_ms: { type: 'integer', minimum: 50, maximum: 10000, description: 'Let go after this long if not renewed, default 1200' },
          renew: { type: 'boolean', description: 'Renew on later look and wait calls (default true when ttl_ms >= 1500)' },
        }, ['button', 'value']) },
        image,
      }, ['epoch', 'inputs']), 'Holds up to four inputs at once (e.g. RightTrigger 0.8 with LeftThumbXAxis -0.4). A hold replaces ' +
        'everything held before, lets go after ttl_ms unless renewed, and lets go at once when video stalls. Ends a running task. ' +
        'Prefer go for walking or driving toward a marker.'),
      release: action('Let go of Xbox controller inputs', 'write', object({
        epoch, control_key, buttons: { type: 'array', minItems: 1, items: button, description: 'Inputs to let go; all of them if omitted' },
      }, []), 'Lets go of held inputs, or everything when buttons is omitted. Requires your control_key while a session owns the controller.'),
      disconnect: action('Stop the Xbox stream', 'write', object({ control_key }, []),
        'Stops any task, lets go of everything, removes the virtual controller and ends the stream now instead of after five idle minutes.'),
    }).map(([key, value]) => [key, { key, ...value }])),
  };
  async execute(ctx: ActionContext): Promise<ActionResult> {
    try { return await executeHttp(ctx); }
    catch { return { success: false, error: 'Xbox request failed or configuration is invalid' }; }
  }
}

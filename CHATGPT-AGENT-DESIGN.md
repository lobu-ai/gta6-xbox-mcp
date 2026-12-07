# ChatGPT plays GTA VI end to end: tool, knowledge and progress design

Status 2026-11-27, night: P2 and most of P3 are built as xbox-mcp 0.5.3, deployed, and in both workspaces (receiver [src/perception.mjs](src/perception.mjs), [src/hud.mjs](src/hud.mjs), [src/ocr.mjs](src/ocr.mjs), [src/autopilot.mjs](src/autopilot.mjs); ops in [XBOX-RECEIVER.md](XBOX-RECEIVER.md)) and pass in simulation; what has run live is in [XBOX-RECEIVER.md](XBOX-RECEIVER.md#verified). How it differs from this design:

- `go` targets a compass marker colour or `forward`, not `objective` or `waypoint`.
- There is no explicit owner state (`take_over`/`hand_back`): manual `press`/`hold` ends a task, and `human_input_suspected` is an event, not a pause.
- A vehicle pauses on lease expiry only, not on stale video.
- The labelled accuracy corpus doesn't exist yet.

The original design follows. It was built from the live ChatGPT voice session of 19:04–19:28 UTC today (receiver logs, Lobu request logs, frames) and the knowledge actually stored in buremba.

## What went wrong today, from the logs

Receiver calls 19:06:59–19:27:52: 111 `look`, 90 `hold`, 23 `press`. ChatGPT called through `run_sdk` and wrote a TypeScript script for every move.

| Finding | Evidence | Effect |
|---|---|---|
| It never saw the objective text or the map | All 111 looks were `fast: true`. A fast look hard-codes `subtitles: []` and `map_cell: false` (`src/xbox-look.mjs:103-106`). Zero SUB rows, zero MAP cells all session. | It played with no objective, no subtitles and no enlarged minimap. Nothing in the stack turns HUD pixels into text, so even a full look only gives it a picture of the text. |
| One decision per ~5–9 s, character idle in between | Gap between calls p50 5.1 s, p90 8.9 s. Server work is 0.1–0.3 s per op. The rest is ChatGPT writing a script plus an MCP re-handshake per call. `controller.held` is `{}` on every status. | Stop-and-go movement. Every correction costs a full model turn. |
| It doesn't know the controls it is pressing | 20 of 90 holds include `LeftThumb`. Sprint is a toggle in GTA VI, so each of those holds flips sprint on or off. 9 holds include `A` (jump/climb), which made it jump into walls. 24 holds were camera-only nudges of 430–2050 ms, hunting for a direction. | Erratic walking, overshoots, wall jumps. |
| It doesn't know where it is in the story | Campaign state note says Chapter 1, "Down to Earth". The copilot skill says the verified Story card was "Just Moved In" (Chapter 2, mission 3). The screen shows the motel and the store at night. | It can't say which mission, which step, or whether it's making progress. |
| No real mission knowledge | buremba has 4 notes on entity 79289, all written 05:04 today by Lobu for Mac, no source URLs, no attachments, no videos. Chapters 2–5 are mission titles only. Only "Down to Earth" has steps. | Nothing to follow step by step, and nothing to recognise "this objective means step 3 of 6". |

What it did: menu and Story-index navigation at 19:12 and 19:22, got into a car at 19:23:36, five drive holds, got out at 19:24:34, then walked around the lot. At 19:28 Lucia was next to the barrels and the red brick wall, with the store icon ahead on the compass. In 21 minutes it never entered the store.

The underlying mistake is giving a voice model a gamepad. It acts as the inner control loop at 5–9 s per tick, with no text state and no mission script. A stronger model would still lose to that loop.

## Target architecture

```
ChatGPT voice  (mission brain: what to do next, talks to the player)
   │ direct MCP tools: state, go, interact, menu, wait, look, press/hold/release
Lobu MCP  (auth, policy, audit; connector operations exposed as tools)
   │
xbox-mcp connector 0.5  (HTTP forwarder, unchanged shape)
   │
Receiver pod  (hands and eyes, frame-rate loops, no paid model)
   ├─ perception: OCR of objective/subtitle/prompt/menu text, screen classifier,
   │              compass + minimap target bearing, events
   ├─ skills:     go (walk/run/drive to target), interact, menu macros, wait
   └─ pad:        leases, guards, stale-video stop (existing)

Lobu knowledge (game → chapter → mission entities, step scripts keyed by objective text,
                campaign state written at step and mission boundaries)
```

There is one split. ChatGPT decides what to do: which mission, which step, when to hand over to the player. The receiver handles how: it steers at 8 fps and reports in text. ChatGPT makes one to three calls per objective step, not one per stick flick.

## 1. Transport: connector operations as MCP tools (Lobu change)

Lobu's MCP server only registers generic tools (`packages/server/src/tools/registry.ts`), so ChatGPT has to write `run_sdk` code for every action.

Add per-connection tool export to Lobu. A connection opts in, and each of its operations becomes an MCP tool named `<connection-alias>_<op>` (`xbox_state`, `xbox_go`, …). The tool takes the connector's JSON schema as input, the handler calls `operations.execute`, and attachments map to MCP image content. Policy (auto/ask/block), audit and auth stay as they are.

Don't put an MCP server on the receiver directly. It would be a bit faster, but it bypasses Lobu auth, policy and audit, and needs its own OAuth for ChatGPT.

Done when ChatGPT calls the xbox tools without `run_sdk`, and the call-to-call gap p50 is under 3 s.

## 2. Perception in the receiver: text, not pixels

New `src/hud.mjs`: pure functions over the native-resolution crops the decoder already produces, unit-tested on a labelled frame corpus.

- **Text (OCR).** Use local tesseract in the pod, run only when a crop's signature changes. Crops:
  - the bottom objective and subtitle strip (exists: `subtitleStrip`)
  - the top-left help box
  - the centre-bottom button prompt ("Hold Y to …")
  - the mission banners (MISSION PASSED / FAILED, WASTED, BUSTED)
  - the pause-menu and Story-index list

  Tell objectives from subtitles by colour and position: subtitles carry a speaker name, objectives highlight keywords in colour.
- **Screen class.** One of gameplay, cutscene (letterbox, no HUD), pause_menu, map, phone, loading, banner, dialog. Built from the existing `minimapVisible`, a letterbox check, menu text and banner text.
- **Target.** The bearing to the waypoint or objective icon from the top compass strip, whose x offset gives degrees from camera heading. Fall back to the minimap pin (`radarWaypoint` exists) and to the GPS route line near the player arrow, so the target is a direction to walk along the route, not a straight line through walls.
- **Player mode.** On foot, land vehicle, boat or aircraft, from the HUD layout and the minimap scale.
- **Events.** A ring buffer of `objective_changed`, `subtitle`, `prompt_shown`, `cutscene_started`/`ended`, `mission_passed`/`failed`, `wasted`, `busted`, `stuck`, `arrived`, each with a timestamp. Every tool result includes the events since the caller's previous call.

In-game settings to set once, through a `menu` macro or by the player:
- minimap always on (it auto-hides on foot by default)
- subtitles on
- HUD always shown
- GPS route on foot

## 3. Tool surface (xbox-mcp 0.5)

Every result carries a compact `state` block, so ChatGPT rarely needs an image:

```json
{ "screen": "gameplay", "mode": "on_foot",
  "objective": "Pick up the items on the list.", "objective_age_s": 41,
  "subtitles": [{ "text": "Lucia: Grab the gauze too.", "age_s": 6 }],
  "prompt": "Press Y to pick up", "help": null,
  "target": { "source": "compass", "bearing_deg": -32, "near": false },
  "activity": { "task": "go", "status": "moving", "since_s": 7, "stuck_count": 0 },
  "events": [{ "type": "objective_changed", "text": "Pick up the items on the list.", "age_s": 41 }],
  "controller": { "held": ["LeftThumbYAxis"] }, "epoch": "…" }
```

| Tool | Kind | What it does | Returns when |
|---|---|---|---|
| `state` | read | The block above, with an image only when `image: true`. Starts the stream if idle. | Immediately |
| `look` | read | Today's storyboard image (tiles, MAP, SUB) for when ChatGPT needs to see something. Always full; the `fast` option goes away. | Immediately |
| `go` | write | `{ to: "objective" \| "waypoint" \| "compass:<icon>", pace: "walk" \| "run" \| "sprint", stop_on: ["prompt", "objective_change", "arrived", "cutscene"], max_s }`. The receiver steers at frame rate, on foot or in a vehicle (mode auto-detected). Sprint is a single toggle press, never held. | When it arrives or hits a stop condition, or after ~12 s with `status: "moving"`. It keeps going under a lease until stopped, so the character never idles while ChatGPT thinks. |
| `interact` | write | `{ expect?: "enter" \| "talk" \| "pick up" \| … }`. Presses exactly the button the visible prompt names (tap or hold). Refuses when there's no prompt. | After the press, with the new state |
| `menu` | write | Deterministic macros checked against OCR'd menu text: `story_waypoint {mission?}`, `read_story_index`, `save_game`, `retry_checkpoint`, `skip_cutscene`, `close`, `settings_preset`. | When the macro finishes or fails, naming the step it failed on |
| `wait` | read | `{ for: "objective_change" \| "cutscene_end" \| "prompt" \| "any", timeout_ms }`. A semantic version of today's `watch`. | On the event or the timeout |
| `stop` | write | Cancels `go`, lets go of everything. Always allowed. | Immediately |
| `press` / `hold` / `release` | write | Raw pad, unchanged, for whatever no macro covers. | As today |

**How `go` works on foot.** At 8 fps it yaws the camera (right stick X, proportional to `bearing_deg`) until the target is within ±10°, then holds the left stick forward.

- *Stuck:* forward is held but the frame signature barely changes for 1.5 s. It backs up for 0.6 s, strafes, and tries the other side. After three tries it returns `stuck` with an image.
- *Arrived:* a prompt appears, the objective changes, or the pin reaches the player arrow.

**How `go` drives.** It uses the same bearing source with RT scaled by heading error, LT on sharp turns, and reverse when stuck. Flight, combat, chases and timed driving are out of scope. In those cases `state.activity` says `human_needed`, and ChatGPT asks the player to take over.

The 18 s connector timeout only bounds one call, not the task. A lease is renewed by any call and expires 10 s after the last one, so a dropped ChatGPT session stops the character.

## 4. Mission knowledge: structured steps keyed by on-screen text

Today: 4 unsourced notes, titles only for Chapters 2–5, no videos.

Target model in Lobu:
- Entities: `game` GTA VI (79289) → `chapter` ×5 → `mission` ×~91, with metadata `{chapter, order, giver, start_location, next, missables, save_before, human_segments}`.
- One knowledge doc per mission, titled `GTA VI mission: <name>`, so `search_memory` hits it exactly. Its step list:

```json
{ "step": 3,
  "objective": "Pick up the items on the list.",
  "match": ["pick up", "items on the list"],
  "how": "The list is in the top-left help box. Walk the aisles, press Y at each item.",
  "tools": "go compass:store; interact pick up ×8",
  "success": "objective becomes 'Pay at the counter.'",
  "fail": ["leaving the store", "Heat if you steal"],
  "human_needed": false,
  "sources": ["<guide url>#section", "<video url>&t=312"] }
```

Ingestion pipeline, run as a Lobu agent or script per chapter:
1. Text: two or three walkthroughs per mission (the GTA wiki, a long-form guide site, a trophy guide), fetched and cited.
2. Video: one full-playthrough YouTube video per chapter, processed locally and never redistributed. Run the same objective OCR from section 2 over the bottom strip at 1 fps. That gives the exact objective wording, its order, and timestamps. The objective sequence is the backbone; the text guides fill in the how. A spoken transcript is mostly useless for this game.
3. An LLM merges the sources into the schema, cites them per step, and flags disagreements. A person spot-checks one mission per chapter.
4. Order: Chapter 2 first (where the game is), then Chapter 1 leftovers, then 3–5.

## 5. Where we are and whether we're progressing

- **Ground truth for the mission.** `menu read_story_index` OCRs the Story list in the pause map. Its first incomplete entry is the current mission. Run it at session start and after any `mission_passed`.
- **Ground truth for the step.** The live objective OCR fuzzy-matched against that mission's `match` strings.
- **Campaign state.** Entity 79289 metadata: `{chapter, mission, step, of, objective, verified_by: "story_index" | "objective", verified_at}`. It's written by ChatGPT (one `save_memory`/`run_sdk` per step or mission change), replacing the free-text note. Fix the current contradiction (Down to Earth vs Just Moved In) on the first `read_story_index`.
- **Progress signals ChatGPT can say out loud.**
  - Step k of n, and time on the step against the expected time in the script.
  - `go` distance trend and stuck count.
  - No objective change for 5 minutes means not progressing: look, describe, and ask the player.

## 6. Session protocol (replaces most of the two skills)

1. `state`. If it's connecting, say "connecting to the Xbox" and call again.
2. Find out where we are: from the objective, `search_memory("GTA VI mission …")`. If there's no objective, `menu read_story_index`.
3. One sentence to the player: the mission, the step, what's next.
4. Loop: take the step's `tools` hint and call `go`, `interact`, `menu` or `wait`, then read `events`.
   - Objective changed: move to the next step.
   - `stuck` twice: `look`, describe what's in the way, ask the player.
   - `human_needed`: "take over", then `wait objective_change`.
5. `mission_passed`: update campaign state, mention any missable or save point from the mission metadata, `menu story_waypoint` for the next one.

The skills shrink to the protocol and the capability boundary. Raw controls move into the tool descriptions and the receiver. Leave out all GTA V-style control lore that the receiver now handles.

## 7. Control ownership, lag and pause

What exists today, and where:

| Need | Live receiver (what ChatGPT uses) | Older prototypes |
|---|---|---|
| Agent takes the pad | The virtual pad registers on the first look. Inputs need the current epoch and a frame under 2.5 s old. | |
| Notice a person playing | Only at connect: `console_busy` when another remote play client streams. A controller plugged into the Xbox can't be seen from the stream, and both pads drive the character at once. | Browser adapter `src/browser.ts`: a physical pad on the Mac past the deadzone switches to teleop and logs a takeover. Only works when the person plays through that same browser. |
| Lag, stale video | Holds auto-release and inputs are refused when the newest frame is over 2.5 s old. None fired today. | |
| Pause before deciding | Not built | Flight review prototype: Menu, check for the pause screen, decide, resume. Removed when the always-on receiver replaced it. |
| Long actions | `hold` up to 10 s, renewed by looks. Open loop: nothing steers or stops it during those seconds. | Browser adapter `follow`: closed loop at tick rate with stall detection (Fortnite) |

Design:

- **Ownership is a state, not a habit.** `state.controller.owner` is `player` or `agent`. `take_over` sets agent after a fresh `state`. `hand_back` (or `stop`) sets player and releases everything. Agent input is refused unless owner is agent.
- **Suspecting a person.** No single signal is proof, so each one pauses the task and makes ChatGPT ask:
  - motion we didn't cause: gameplay screen, our pad neutral, compass or minimap rotating or the player region moving for over 1 s
  - a command that gets the wrong response during `go`: we yaw right and the compass moves left
  - a pause menu or map we didn't open
  - `console_busy` at connect (exists)
- **Safe stop depends on mode.** On foot, neutral is safe. In a car, boat or plane it isn't: the car coasts and the plane keeps its bank. There the receiver presses Menu and confirms the pause screen by OCR. Triggers:
  - video over 1.5 s stale in a vehicle
  - a lease expiring with no renewal
  - suspected human input
  - ChatGPT calling `pause`
- **Resume applies the next action in the same call.** The decision is made on the frame the game froze on, so latency stops mattering. Menu is pressed only when the screen class is gameplay: in cutscenes and phone calls it does something else.
- **Long actions are goals, not durations.** `go` replaces "hold forward 10 s". Raw holds stay for menus and short nudges: at most 3 s on foot, and in a vehicle at most 1 s unless the game is paused between decisions.

## Phases

| Phase | Where | Work | Done when |
|---|---|---|---|
| P0 | Lobu data, today | Correct the campaign state from the screen and Story index. Skill: never put `LeftThumb` or `A` in a hold, use a full look once per decision so SUB and MAP appear. Have the player set minimap-always and subtitles on. | The next session reads the objective from the SUB row |
| P1 | Lobu server | Connector operations as MCP tools, per-connection opt-in | ChatGPT calls tools directly; call gap p50 < 3 s |
| P2 | Receiver | `hud.mjs` (OCR, screen class, compass and minimap target, events), the `state` op, a labelled corpus from live sessions stored privately | Objective exact-match ≥ 90% and screen class ≥ 95% on 200 labelled frames |
| P3 | Receiver | `go` on foot, then driving; `interact`; `menu` macros; `wait`; `stop`; leases; ownership; suspected-human events; pause as the safe stop in vehicles | From the motel lot, `go objective` reaches the store door 5/5 runs with no human input; a 1 km drive to a waypoint succeeds 4/5 |
| P4 | Lobu knowledge | Mission entities and step scripts, Chapter 2 first, with video objective extraction | Every Chapter 2 mission has sourced steps, and live objective OCR matches a step ≥ 90% of the time |
| P5 | End to end | ChatGPT voice completes "Just Moved In", then one driving mission | Mission passed. Logged minutes per step, handovers and calls per step |

## Risks and limits

- The stream is 720p with RTP loss: this session had 1,611 lost packets, a 3.75 s max frame gap, and 47 waits for a keyframe. OCR on the objective strip should hold up, but small prompts may not. P2 measures this before P3 depends on it.
- Combat, chases and flight stay with the player. Finishing all ~91 missions autonomously is not a near-term goal. The goal is that ChatGPT always knows the mission, the step and the next action, and drives everything that's walking, driving, interacting and menus.
- Video processing: download locally for OCR only, keep only the extracted text and the URL with a timestamp, never the frames.
- The 2026 guides are a week old and disagree. Every step carries its sources, and the in-game objective text wins over any guide.
- The ChatGPT voice model is weaker at vision than at text. This design depends on that being true: the text `state` block does the seeing.

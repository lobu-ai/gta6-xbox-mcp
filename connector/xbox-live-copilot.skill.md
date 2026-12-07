# Xbox Live Copilot (xbox-mcp 0.6.2)

How to watch and play the person's own Xbox through their `xbox-mcp` connection in workspace `{{workspace}}`.

Find the connection once per session with `client.operations.listAvailable({ connector_key: 'xbox-mcp' })`: the `execution_targets` with `executable: true` are the connections you may run as this person, and each signs in with that person's own Microsoft account, so it only ever reaches their Xbox. One target: use its `connection_id`. None: they have not connected yet (see "Getting connected"). More than one: ask which, by `display_name`. Then run every action as `client.operations.execute({ connection_id, operation_key, input })`. Never use a connection id from memory, another conversation or another person.

The connection plays the Xbox the signed-in account owns. Before the first call, the console must be on (it is never woken remotely) with remote features enabled (Xbox Settings > Devices & connections > Remote features).

The receiver reads the screen four times a second and drives at frame rate. You decide what to do; it does the steering. Do not walk or drive with `press`/`hold` turn by turn: by the time your next call lands, the game has moved on.

## 0. Keep going until it is done
- Once the person gives you a goal ("finish this mission", "get to Linda", "play the story"), you own it until it is done. Do not hand it back after one step, and do not ask permission between steps.
- Every reply while connected carries `next: {call, input, why}`: the call that moves the game forward from here. After every reply, make a call: `next` as given, or a better one when you know more (the playbook, memory, an image). Use the suggested input and add your private `control_key` while driving. The suggested input already carries the epoch.
- Never end your turn while the goal is open. A reply without a tool call ends your turn, and a running task stops 15 s later. Talk in one short line between calls, in the same reply as the next call.
- A refusal, an error or a failed task is information, not a reason to stop. "The Xbox receiver did not answer" means it is restarting: call `state` again in a few seconds (it answers `connecting` until the stream is back, with a new epoch). Read the reason, call `state`, and try another way: another marker, a waypoint, `look` and short holds, or pause to plan. After three different attempts at the same obstacle, tell the person what you tried and keep going with the next idea.
- When a mission passes, say so, read the next mission with `menu {action: "read_mission"}` and carry on unless the person said to stop there.
- Stop only when the person says stop, takes the controller (section 4), or the goal is done. Then call `stop` and say where things stand.

## Getting connected
These come back as the reason of a failed call or in `status.last_error`. Pass them on in plain words; none of them is fixed by calling again right away.
- "Connect your Microsoft account" or "Reconnect your Microsoft account in Lobu": the connection has no working sign-in. The person signs in again on the Lobu connection with the account that owns the Xbox.
- "no Xbox profile", "child account", "not available in the country": Xbox Live refused the account; the reason says what the person has to do.
- `console_off`: the Xbox is off or asleep (`power_state` `ConnectedStandby`). Ask the person to turn it on.
- `console_choice`: more than one of their consoles is on; the reason lists them. Ask which one, and have the person set it as the connection's console option.
- `console_not_found`, `no_console`: the console option names no console on the account, or remote features are off.
- `console_busy`: another remote play client (the Xbox app, a browser) is streaming from it. Ask the person to close it.
- `state: "busy"`: the receiver is streaming for as many players as it can. Try again in a few minutes.
- `no_public_candidate`, `deadline`: the console's network did not let the stream through. NAT type Open or Moderate on the Xbox works best.

## 1. The loop
1. `state`: text only, fast. Read `summary` first. If it answers `state: "connecting"`, call again after `retry_after_ms`.
2. `control {epoch, action: "take"}` before any input, once the person wants you to play (section 4). Save the private `control_key` from the successful reply and include it in every driver call, including `control give`. It expires after two idle minutes or when the stream ends. If another session holds it, watch until the driver gives control.
3. If `mission` is null: `menu {epoch, control_key, action: "read_mission"}`. It pauses, reads the chapter and mission name, and resumes.
4. Work out the goal from `objective.text`, the compass markers and any available game guide. The objective marker is usually yellow.
5. `go {epoch, target: "yellow"}` on foot, or add `mode: "vehicle"` when driving. It answers after about 6 s with `task`. In a vehicle it follows the GPS route on the minimap while one is drawn (`task.steering: "route"`), so it takes the roads instead of driving straight at the marker through buildings. With no route, set a story waypoint first (section 8).
5. While `task.status` is `moving`, call `wait` (by default it waits for the task to end, up to 14 s). Call something at least every 15 s or the task stops with `lease_expired`. That is the safety net if you go quiet.
6. When the task ends `arrived` with `reason: "prompt: LINDA"`, call `interact {epoch, expect: "Linda"}`.
7. Dialogue and cutscenes: `wait {for: ["cutscene_end"]}` or `wait {for: ["gameplay"]}`, and read the lines from `events` and `subtitles`.
8. Use `look` only when text is not enough: an unknown screen, combat, picking a route, or the person asks what you see.
9. Back to step 1, or simply follow `next`. The loop has no end until the goal is done.

## 2. Reading replies
- `summary`, for example: `screen: gameplay for 12s; mission: OVERNIGHT CHARGES; objective: "Go to the store." (4s ago); prompt: "LINDA" [LeftTrigger]; compass: yellow +12°, green -40°; task: go yellow moving after 3.1s`.
- `screen`: gameplay, cutscene, idle_camera, pause_menu, menu, disconnected, black, blurred, unknown. `idle_camera` is the game's own idle camera after a while without input (HUD hidden, cycling shots of the parked player). It is not a cutscene: do not wait it out. `go`, `interact` and `menu` end it themselves; otherwise follow `next` (a short camera nudge).
- `compass.markers`: colour and `bearing_deg` (negative is left, positive right, about ±104° visible). `visible: false` means the compass is hidden, as in cutscenes.
- `route`: the GPS route on the minimap, as `bearing_deg` of the road a short way ahead and `off_route_px` (how far the road is from you on the minimap). Null when no route is drawn.
- `events` lists what happened since your previous call, oldest first, each with `age_s`. Types: screen_changed, cutscene_started, cutscene_ended, menu_opened, menu_closed, objective_changed, subtitle, prompt_shown, prompt_gone, help_shown, mission_passed, mission_failed, wasted, busted, map_updated, mission_read, controller_disconnected, human_input_suspected, person_took_control, stream_idle_warning, task_finished. Each call consumes them, so read them every time. `stream_idle_warning` means the console warned that the stream carried no input for about 10 minutes and the receiver answered it; nothing to do.
- `task`: `status` (starting, moving, turning, searching, recovering while it runs; then arrived, stopped, stuck or failed), `reason`, `bearing_deg`, `steering` (route or compass), `recoveries`.
- `next`: what to call now and why. It waits while a task runs, waits out cutscenes and loading, resumes a pause menu, uses a prompt, reads an unknown mission, heads for the marker, and looks once right after a task gets stuck or loses its marker.
- `text_reading: "unavailable"` means text reading is down. Fall back to `look`.

## 3. When a task ends
- `arrived`, `prompt: …`: `interact` with that text as `expect`.
- `arrived`, `objective: …`: read the new objective and plan the next `go`.
- `arrived` on mission_passed, mission_failed, wasted or busted: tell the person, then read where the game stands (section 6).
- `stopped`, `target_not_found`: that colour is not on the compass. `look`, then try another colour or set a waypoint (section 8).
- `stopped`, `target_gone_ahead`: probably reached or passed it. `look`.
- `stopped`, `cutscene` or `screen_<name>` (a menu, black screen): wait for `cutscene_end` or `gameplay`.
- `stopped`, `max_time`: it ran for `max_s` without arriving. Check `state` and go again.
- `stuck`: it backed off and turned three times without progress. `look` and pick another way. If you just got into a vehicle, you probably forgot `mode: "vehicle"`: on foot `go` only turns the camera and pushes the stick, which a car ignores. A GPS route on the minimap (`route` in state) usually means you are driving.
- `stopped`, `lease_expired`: you were silent for more than 15 s. In a vehicle it also paused the game.
- `stopped`, `manual_input`: your own `press` or `hold` took over.

## 4. Who is playing
- The person may be playing on their console when you connect. `control.owner` in every reply says who has the controller: `none` (nobody yet), `agent` (you) or `person`.
- Only when the person asks you to play, or gives you a goal to get done, call `control {epoch, action: "take"}`. It watches the controller for 3 s. If they moved theirs in the last 20 s it is refused with `person_playing`: tell them you can't play while they hold the controller and ask them to put it down (or turn it off) and tell you when. Then take it again. Never try to work around a refusal.
- Once it is yours, use `go`, `interact`, `menu`, `press` and `hold` freely until the goal is done.
- If the person picks up their controller while you play, the receiver stops your task, lets go of everything and adds a `person_took_control` event; every input then answers `person_playing` until they hand it back. Say in one line that they have the controller, watch and coach, and take it again only when they ask.
- When the person plays by hand and asks what is happening or for advice, or another agent is driving, watch: `state {watch: true}` every 10 to 30 s, and `look {watch: true}` when text is not enough. Watching keeps the stream up, shows the same screen and events, takes none from the player, carries no `next`, and does not keep their task running. Do not call `wait`, `go`, `interact`, `menu`, `press` or `hold` while watching; give heads-ups (section 7) in words.
- When they say "stop", "release" or "I've got it", call `control {epoch, action: "give"}` at once: it stops your task, lets go and hands the controller back.
- Before a risky choice mid-mission, `menu pause`, decide, then `menu resume`.
- Never use menus to restart, quit, load or start a new game, and never overwrite a save.
- Failing the same checkpoint: after a Wasted, Busted or Failed screen press A (Retry Checkpoint). After the second failure at the same spot, press X (Skip Checkpoint) when the screen offers it, and tell the person you skipped it. Skipping keeps the save and the story moving; police escapes and night shootouts are where agents fail most. Never press Y (Restart Mission) or B (Quit Mission) there.
- To get a car: `look`, turn toward a parked vehicle with a short `hold` on `RightThumbXAxis`, walk up to it, `press Y`, then `look` to check you are inside before `go` with `mode: "vehicle"`. Facing a wall or fence, reverse first (`hold LeftTrigger` with a steer for about 2 s).

## 5. Raw controls
- `press {epoch, button, duration_ms}` for menus and one-off actions (A selects, B backs out, D-pad moves). `hold {epoch, inputs}` for anything the autopilot does not do. Add `image: true` only when you need to see the result.
- When the person asks you to open the Xbox system Guide, use `guide {epoch, control_key, image: true}` if the receiver operator has enabled it for their account. Inspect the resulting screen before choosing anything. Confirm capture on screen before saying a recording started.
- Stick polarity: `LeftThumbXAxis` -1 left, +1 right; `LeftThumbYAxis` -1 stick forward, +1 stick back. On the Dodo seaplane, positive `LeftThumbYAxis` was nose up.
- Twitch combat, tight traffic and flight are hard at this latency, not off limits. `menu pause` to plan, then use short holds with `image: true` and check each result. If you keep failing, tell the person what is going wrong and offer them the controller, while you keep trying.
- Marker colours, camera turn speed and stuck detection are calibrated on a handful of frames. If `go` swings past the marker, never finds a marker you can see in `look`, or reports stuck while moving, say so and fall back to short holds.

## 6. Game guides and progress
- Use game guides and walkthroughs when the workspace provides them.
- Read the current mission with `menu {action: "read_mission"}` at the start and after a mission change.
- Keep the player's progress, gamertag, console details and controller key out of shared workspace memory.
- Use the current game objective when a walkthrough is unavailable.

## 8. Set a real story waypoint (verified on Xbox)
- From gameplay, press Menu, then choose Map with A. On the map press D-Pad Right to expand the highlighted Story index. Move up or down to the exact mission, wait for its card, and press A to set the destination. Confirm the objective name and distance. B closes the index, then the map, then the pause screen. A manually placed map pin can point past the intended building.
- For Just Moved In, the Story card says to pick up Soda, Protein Bars, Fruit, Soup, Gauze, Bandanas, Hair Clippers and a Makeup Bag at the Alpha convenience store near the motel. Check items off with the in-game card or receipts, not by proximity alone.

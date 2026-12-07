# Design notes

An agent can read a mission objective and decide to follow a waypoint. The Xbox receiver handles the steering corrections while the agent waits for a result.

## Read frames in the receiver

Xbox Remote Play sends video to the receiver. The receiver decodes it and reads visible cues such as the compass, minimap, interaction prompts and objective text. `state` returns a structured summary and recent events. `wait` can return when an objective changes or a task ends, so the agent only needs to check the screen when it has a reason to.

A single screenshot can miss a prompt or cutscene that appeared while the agent was busy. The receiver compares successive frames and keeps a bounded history of scenes. Similar scenes merge as the history fills. `look` returns one JPEG containing up to six frames, arranged oldest to newest, with the latest view and selected earlier changes. When available, the image also includes a minimap crop and recent subtitle strips. This keeps visual context small while giving the agent a chance to notice what happened between calls.

See [frame selection](../src/frame-history.mjs) and [the receiver operations](../src/xbox-receiver.mjs).

## Driving experiments

| Approach | What we measured or observed | Where it fits |
| --- | --- | --- |
| Chat agent issuing controller calls | In one ChatGPT voice trace, the median gap between calls was **5.1 s**. The receiver operations sampled in that trace took about **0.1–0.3 s**. Driving one press at a time felt stop-and-go. | Mission choices, menu actions, and deliberate recovery inputs. |
| Gemini Decision 1 | **430–790 ms** per warm request with one low-resolution frame and a reused HTTPS connection. Example scores for “blocked” were **0.75–0.92** at obstacles and **0.12** on open road. Route choice across screen columns yielded **0.24–0.52** confidence. | Narrow state checks such as “blocked” or “in vehicle.” The low route-choice confidence led us to keep the GPS line for routing. |
| Gemini Flash-Lite through our prototype's visual inspection call | **1.5–1.8 s** for a JSON scene description. It helped find a way out of the water and misidentified the target vehicle at night. | Scene interpretation when a minimap or HUD cue is insufficient. |
| Behaviour cloning | A prototype predicted stick and button inputs from a short stack of recorded frames and a minimap crop. Steering direction matched on roughly **8–23%** of held-out examples where the human moved the steering stick, across prototype runs. The truck wobbled in live play. | Recorded driving became a way to tune and compare the receiver's steering. |
| Minimap feedback in the receiver | The loop ticks every **125 ms** (about **8 Hz**) and adjusts steering and throttle from the latest available frame. It can keep driving while the agent waits. | The current vehicle mode of `go`. |

These are observations from different prototypes and sessions. The Gemini figures are request durations, the voice figure is a gap between tool calls, and 125 ms is a scheduled receiver interval. None measures time from Xbox rendering a frame to the console applying a correction. A warm Decision 1 reply took about **3–6 receiver intervals** before allowing for frame delivery and controller input. Confidence scores above are example model outputs. We did not measure classification accuracy on a labelled test set.

The key distinction is the model's output. Our Decision 1 prototype answered questions about one frame. It did not produce a continuous steering signal. The imitation model did output controller values and showed how errors could accumulate once the truck drifted into views unlike those in the demonstrations. If we revisit decision models, a useful test is to run one asynchronously for a specific question such as whether the truck is blocked, while the receiver continues steering. The current receiver reads the minimap directly.

## What happened on I-404

In one live run the agent set a GPS waypoint **0.18 mi** away, beyond an overpass. The first `go` attempt from the median stalled after three recovery attempts. The agent used short throttle and steering inputs to get the pickup moving and rejoin the northbound lanes. Two `go` calls then followed the GPS line under the overpass and through the waypoint. The HUD went from **218 ft** to **115 ft** before the waypoint and route disappeared. The operation reported `route_not_found` at that point. The agent checked the frames, pulled onto the shoulder, and released the controller. This run included a manual recovery by the agent and illustrates how the receiver reports a disappearing route, including when the game clears a waypoint.

## Replay and validate

1. Use [replay.mjs](../scripts/replay.mjs) on a compatible recording to inspect the route and minimap readings. Use [score-driving.mjs](../scripts/score-driving.mjs) with a recorded session containing controller inputs to compare the receiver's proposed steering with the recorded inputs.
2. Repeat a route in live play. Record arrival from the HUD, any recoveries or interventions, and the final stop reason. Agreement with recorded steering measures the choices on those frames. Live runs show whether those choices keep the truck on course once they change what the next frame looks like.
3. Check controller handoff and route loss. The [movement loop](../src/autopilot.mjs) stops when it cannot recover the route. Stale video expires held inputs, and physical controller input ends the agent's task. A watch-only agent can keep reading the game while someone else plays.

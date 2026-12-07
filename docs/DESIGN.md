# Design notes

An agent can read a mission objective and decide to follow a waypoint. The Xbox receiver handles the steering corrections while the agent waits for a result.

## Read frames in the receiver

Xbox Remote Play sends video to the receiver. The receiver decodes it and reads visible cues such as the compass, minimap, interaction prompts and objective text. `state` returns a structured summary and recent events. `wait` can return when an objective changes or a task ends, so the agent only needs to check the screen when it has a reason to.

A single screenshot can miss a prompt or cutscene that appeared while the agent was busy. The receiver compares successive frames and keeps a bounded history of scenes. Similar scenes merge as the history fills. `look` returns one JPEG containing up to six frames, arranged oldest to newest, with the latest view and selected earlier changes. When available, the image also includes a minimap crop and recent subtitle strips. This keeps visual context small while giving the agent a chance to notice what happened between calls.

See [frame selection](../src/frame-history.mjs) and [the receiver operations](../src/xbox-receiver.mjs).

## Put steering next to the video

In an early version, the model decided the next controller input after looking at the game. That worked for discrete actions like a button press. Steering was stop-and-go because every small correction waited for another model decision and tool call.

We also tried training a driver to imitate recorded controller inputs from game frames. That prototype did not steer consistently in live play. The current driver uses a feedback loop that we tuned against recordings of a person driving. The [offline scorer](../scripts/score-driving.mjs) compares the steering the receiver would choose with the recorded input. Live drives are still needed to test whether those choices keep a car on the road.

When the agent calls `go`, the [movement loop](../src/autopilot.mjs) checks the latest frame on a roughly 125 ms interval. On foot it turns the camera toward the target and moves forward when aligned. In a vehicle it uses the GPS line and the player arrow on the minimap to adjust steering and throttle. If the route disappears and the receiver cannot reacquire it, the task stops and reports why.

The agent can then inspect the scene, try another step, or hand back the controller. The receiver releases held inputs when video goes stale and ends the task when it detects input from the physical controller. A watch-only agent can keep reading the game while someone else plays.

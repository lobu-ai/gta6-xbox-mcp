# GTA VI Xbox MCP

Play GTA VI on your Xbox with an AI agent.

[![Sign in with Microsoft](https://img.shields.io/badge/Sign_in_with_Microsoft-107c10?style=for-the-badge)](https://play.lobu.ai/auth/login?provider=microsoft&callbackUrl=%2Fxbox-setup&invitationOrg=Lobu%20Play&intent=sign-in)

## Gameplay demo

https://github.com/user-attachments/assets/d7a9578c-05d0-4eec-b59e-49e12d514d22

Two runs, one layout. Gameplay stays on the left, with the action log and controller inputs on the right.

- **0:00 · Driving.** The agent gets into the pickup, crosses the Gellhorn bridge, and pulls over. The log shows the Xbox adapter’s recorded actions.
- **2:01 · MCP payout.** Codex collects an in-game payout and hands back the controller. The terminal replays the recorded Lobu MCP calls.

## Connect your Xbox

1. **Sign in to Play** with the Microsoft button above.
2. **Connect your Xbox.** Turn on **Settings → Devices & connections → Remote features** on your console and launch GTA VI. On the [Xbox connector page](https://play.lobu.ai/connectors/xbox-mcp), click **Connect account** and grant Xbox access with the Microsoft account that owns your console.
3. **Paste this into your agent.** Authorize **Play** in the [Lobu app for ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94), or add `https://lobu.ai/mcp` to Codex or Claude and authorize **Play**.

```text
Use Lobu MCP in the Play workspace to look at my connected Xbox and tell me what’s on screen. Watch only and leave the controller with me.
```

Your Xbox connection is private to you.

## Run locally

Clone this repo and run the Xbox receiver and Lobu on the same machine. Bring your own Microsoft OAuth app, then connect Codex, Claude Code, or OpenCode to your local Lobu runtime. The bundled Xbox skill shows the agent how to watch, drive, and hand back control. You can call the same operations from the Lobu CLI.

[Local setup and CLI example →](docs/DEVELOPMENT.md#run-lobu-and-the-xbox-receiver-locally)

## How it works

![Six gameplay frames showing the player entering a store and reaching the register, ordered from 35.1 seconds before the look to the latest frame.](docs/xbox-look-storyboard.jpg)

*The receiver’s `look` code selected these six screenshots from 288 frames sampled over 36 seconds of the payout recording. Labels show how many seconds before the look each frame appeared.*

### Methodology

1. **Select frames by what changed.** The receiver compares decoded Xbox Remote Play frames locally. It groups similar frames, gives sudden changes more weight, and keeps the latest frame. `look` sends up to six tiles in one JPEG, ordered oldest to newest, with a minimap crop and subtitle strips when available. `state` returns the HUD and recent events as text.
2. **Try different ways to drive.** Asking a model for every controller correction made steering stop and start between calls. We also trained a prototype to imitate recorded controller inputs, and its steering was inconsistent in live play.
3. **Run steering next to the video.** The agent chooses a goal and reacts to game events. The receiver follows the GPS line and player arrow on the minimap, adjusting steering and throttle about eight times a second. We tune the loop against recorded drives and use live drives to check whether it stays on course. Physical controller input ends the agent’s task, and held inputs expire if video stalls.

[Read the design notes and driving experiments →](docs/DESIGN.md)

## Connector tools

| Operation | Required inputs | Optional inputs | Result |
| --- | --- | --- | --- |
| `status` | None | None | Stream status without starting it. |
| `state` | None | `epoch`, `control_key`, `watch` | Read the HUD and recent events. |
| `look` | None | `epoch`, `control_key`, `renew_holds`, `watch` | See recent frames and the minimap. |
| `wait` | None | `epoch`, `control_key`, `for`, `timeout_ms`, `min_change`, `renew_holds`, `image` | Wait for an event or timeout. |
| `control` | `epoch`, `action` | `control_key` | Take or give back the controller. |
| `go` | `epoch`, `target` | `control_key`, `pace`, `mode`, `stop_on`, `max_s`, `wait_ms`, `image` | Walk to a marker or follow a GPS route. |
| `interact` | `epoch` | `control_key`, `expect`, `button`, `hold_ms`, `image` | Use the on-screen prompt. |
| `menu` | `action` | `epoch`, `control_key`, `image` | `pause`, `resume`, `read_mission`, or `read_screen`. |
| `press` | `epoch`, `button` | `control_key`, `value`, `duration_ms`, `image` | Tap a button, trigger, or stick. |
| `guide` | `epoch`, `control_key` | `image` | Tap the Xbox Guide button on an account enabled by the receiver operator. |
| `hold` | `epoch`, `inputs` | `control_key`, `image` | Hold up to four inputs. |
| `release` | None | `epoch`, `control_key`, `buttons` | Release some or all inputs. |
| `stop` | None | `epoch`, `control_key` | Stop movement and release inputs. |
| `disconnect` | None | `control_key` | Close the stream. |

Agents can load `xbox-live-copilot` and `gta-vi-playbook` from Play with `client.skills.get({ name })`. When driving, use the latest `epoch` and the private `control_key` from `control take`. See the [full schema](connector/xbox-mcp.connector.ts) and [agent guide](connector/xbox-live-copilot.skill.md).

## Development

[Run the receiver, configure self-hosting, and run the tests.](docs/DEVELOPMENT.md)

## License and credits

[MIT](LICENSE) for the source code. See the [third-party notices](THIRD_PARTY_NOTICES.md) for dependencies and game footage.

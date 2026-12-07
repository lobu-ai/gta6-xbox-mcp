# GTA VI Xbox MCP

Ask ChatGPT, Codex, or another MCP client to watch and control GTA VI on your own Xbox. The hosted receiver uses Xbox Remote Play.

[![Connect Xbox with Microsoft](https://img.shields.io/badge/Connect_Xbox_with_Microsoft-107c10?style=for-the-badge)](https://play.lobu.ai/connectors/xbox-mcp)

[Open Lobu in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94) · [Connect another MCP client](https://lobu.ai/mcp/)

## Gameplay demo

https://github.com/user-attachments/assets/a551c17f-fc1c-45fa-b9b5-2c54ff8a2235

Codex enters the store, collects $52, and hands back the controller. The terminal replays the recorded MCP calls beside the gameplay and controller inputs. [Download the 47-second MP4](docs/lobu-play-demo.mp4).

## Connect your Xbox

1. On your Xbox, enable **Settings → Devices & connections → Remote features**. Turn on the console and launch GTA VI.
2. Open the [Xbox connector on Lobu Play](https://play.lobu.ai/connectors/xbox-mcp). If you're new to Play, choose **Join Lobu Play** and sign in to Lobu if prompted.
3. Choose **Connect account** to open Microsoft sign-in. Use the personal Microsoft account that owns your console. Your Xbox connection is private to you.
4. Open the [Lobu app in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94) and authorize the Play workspace. For Codex, Claude, or another MCP client, connect to `https://lobu.ai/mcp` and authorize that same workspace.
5. Ask **“What’s on my Xbox right now? Watch only.”** When you're ready, ask the agent to take the controller and give it a goal.

The hosted setup runs the receiver and Microsoft OAuth app for you. The local receiver is for developers who want to run or modify the stack.

## How it works

1. The agent discovers the Xbox connections available to your Lobu account and calls the `xbox-mcp` connector through Lobu MCP.
2. The receiver streams frames from your Xbox over Remote Play. It gives the agent screenshots and text from the screen, including prompts and objectives.
3. The agent chooses what to do. The receiver sends virtual controller inputs and handles steering between calls when there is a GPS route on the minimap.
4. The agent checks the result on screen and can give the controller back. Say **“Give me the controller”** at any time.

## Connector tools

Lobu MCP exposes these through its `run_sdk` tool. In the authorized Play workspace, the agent calls `client.operations.listAvailable({ connector_key: "xbox-mcp" })` to discover its available Xbox connection and operation schemas. It then calls `client.operations.execute({ connection_id, operation_key, input })` with the connection it discovered. For example, `operation_key: "state"` with `input: { watch: true }` reads the screen in watch mode.

| Operation | When to use it |
| --- | --- |
| `status` | Check whether the stream is idle, connecting, or connected without starting it. |
| `state` | Read prompts, objectives, subtitles, markers, and recent events as structured text. Starts the stream if idle. |
| `look` | See recent frames and the current screen in one JPEG. Includes an enlarged minimap when visible. |
| `wait` | Wait for a specific event such as a prompt, the end of a cutscene, or a task result, with a timeout. |
| `control` | Take the controller with `take` or hand it back with `give`. |
| `go` | Walk toward a compass marker or drive along a visible GPS route. Returns task progress and a stop reason. |
| `interact` | Press the button named by the on-screen prompt. Supply `expect` to require matching prompt text. |
| `menu` | Pause, resume, read the mission from the pause menu, or read the current screen text. |
| `press` | Tap one button, trigger, or stick direction for a specified duration. |
| `hold` | Set up to four simultaneous inputs, each with an expiry. |
| `release` | Release specific held inputs or all of them. |
| `stop` | Cancel the movement task and release held inputs while keeping the stream open. |
| `disconnect` | End the stream and remove the virtual controller. |

### Design decisions

- **Text for routine decisions, images for visual context.** `state` gives the agent a compact view of the HUD and recent events. `look` adds a contact sheet so the agent can see a transient prompt or scene change that occurred between calls. `wait` lets the receiver watch for an event through a cutscene or during a drive.
- **The agent chooses the goal, the receiver handles steering.** The receiver reads frames and adjusts the virtual sticks between MCP calls. This keeps steering responsive to the onscreen route while the agent decides what to do next. Vehicle `go` needs a visible GPS route and stops if it loses the route. Timed `press` and `hold` calls handle moves outside that task.
- **Watching and driving have different permissions.** `state` and `look` accept `watch: true`. Watch calls leave the driver's event history and task timer alone. A successful `control take` returns a private controller key for later inputs. When the receiver detects the player taking over with their physical controller, it stops the task and releases the virtual inputs.
- **Inputs expire if the agent goes quiet.** Calls use a stream epoch so inputs from an old stream are rejected after reconnecting. Held inputs expire and release if video stalls. A running `go` task stops after 15 seconds without a call from its driver that keeps it alive. The idle stream closes after five minutes.
- **Each player signs in with their own Microsoft account.** Lobu creates a private connection and the receiver scopes the stream and controller to the signed-in Xbox account. The connector gives the agent access to the game screen and controller through Remote Play.

A typical turn is `state` → `control take` → `go` → `wait` for a prompt → `interact` → verify with `state` or `look` → `control give`. See the [connector schema](connector/xbox-mcp.connector.ts) for inputs and limits and the [agent instructions](connector/xbox-live-copilot.skill.md) for the full loop.

## Development

[Run the receiver, configure self-hosting, and run the tests.](docs/DEVELOPMENT.md)

## License and credits

This project’s source is available under the [MIT License](LICENSE). Dependencies retain their own licenses. Game footage and minimap captures depict third-party game material and are outside the software license. See [third-party notices](THIRD_PARTY_NOTICES.md).

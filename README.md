# GTA VI Xbox MCP

Ask ChatGPT, Codex, or another MCP client to watch and control GTA VI on your own Xbox. The hosted receiver uses Xbox Remote Play.

[![Connect Xbox (invite required)](https://img.shields.io/badge/Connect_Xbox-invite_required-107c10?style=for-the-badge)](https://app.lobu.ai/play/connectors/xbox-mcp)

[Open Lobu in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94) · [Connect another MCP client](https://lobu.ai/mcp/)

## Gameplay demo

https://github.com/user-attachments/assets/a551c17f-fc1c-45fa-b9b5-2c54ff8a2235

Codex enters the store, collects $52, and hands back the controller. The terminal replays the recorded MCP calls beside the gameplay and controller inputs. [Download the 47-second MP4](docs/lobu-play-demo.mp4).

## Connect your Xbox

**Hosted Xbox access is currently invitation-only.** If you already have access to the Play workspace:

1. On your Xbox, enable **Settings → Devices & connections → Remote features**. Turn on the console and launch GTA VI.
2. In Lobu Play, open the [Xbox connection](https://app.lobu.ai/play/connectors/xbox-mcp) and sign in with the personal Microsoft account that owns the console.
3. Open the [Lobu app in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94) and authorize the Play workspace. For Codex, Claude, or another MCP client, connect to `https://lobu.ai/mcp` and authorize that same workspace.
4. Ask **“What’s on my Xbox right now? Watch only.”** When you're ready, ask the agent to take the controller and give it a goal.

The hosted setup runs the receiver and Microsoft OAuth app for you. The local receiver is for developers who want to run or modify the stack.

## How it works

1. The agent discovers the Xbox connections available to your Lobu account and calls the `xbox-mcp` connector through Lobu MCP.
2. The receiver streams frames from your Xbox over Remote Play. It gives the agent screenshots and text from the screen, including prompts and objectives.
3. The agent chooses what to do. The receiver sends virtual controller inputs and handles steering between calls when there is a GPS route on the minimap.
4. The agent checks the result on screen and can give the controller back. Say **“Give me the controller”** at any time.

## Connector tools

These are operations on `xbox-mcp` in Lobu. MCP clients discover the caller's available connection through `operations.listAvailable` and invoke each operation through `operations.execute`.

| Operation | What it does |
| --- | --- |
| `status` | Check the stream without starting it. |
| `state` | Read the game state as text, including prompts, objectives, and recent events. |
| `look` | Get the current screen and recent frames, with the minimap when visible. |
| `wait` | Wait for a prompt, cutscene, task result, or other screen event. |
| `control` | Take or give back the controller. |
| `go` | Walk toward a compass marker or drive along a visible GPS route. |
| `interact` | Use the prompt on screen. |
| `menu` | Pause, resume, read the mission, or read the screen text. |
| `press` | Briefly press a button, trigger, or stick direction. |
| `hold` | Hold up to four inputs simultaneously. |
| `release` | Release specific held inputs or all of them. |
| `stop` | Stop a task and release held inputs. |
| `disconnect` | End the Xbox stream and release the controller. |

`state` and `look` support `watch: true` for observing the game while someone else plays. The agent uses `control` before sending inputs. See the [connector schema](connector/xbox-mcp.connector.ts) and the [agent instructions](connector/xbox-live-copilot.skill.md) for details.

## Development

[Run the receiver, configure self-hosting, and run the tests.](docs/DEVELOPMENT.md)

## License and credits

This project’s source is available under the [MIT License](LICENSE). Dependencies retain their own licenses. Game footage and minimap captures depict third-party game material and are outside the software license. See [third-party notices](THIRD_PARTY_NOTICES.md).

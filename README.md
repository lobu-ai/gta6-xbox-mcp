# GTA VI Xbox MCP

Play GTA VI on your Xbox with an AI agent.

[![Sign in with Microsoft](https://img.shields.io/badge/Sign_in_with_Microsoft-107c10?style=for-the-badge)](https://play.lobu.ai/auth/login?provider=microsoft&callbackUrl=%2Fxbox-setup&invitationOrg=Lobu%20Play&intent=sign-in)

## Gameplay demo

https://github.com/user-attachments/assets/a551c17f-fc1c-45fa-b9b5-2c54ff8a2235

Codex earns $52 in-game and hands back the controller. The terminal replays the recorded MCP calls. The clip has an instrumental soundtrack. [Download the 47-second demo](docs/lobu-play-demo.mp4).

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

- **Read the game locally.** The receiver processes the Xbox Remote Play frames. `state` returns the HUD and recent events as text. `look` packs up to six frames into one image, keeping the latest view and earlier changes the agent might have missed.
- **Let the agent set the goal.** In early tests, asking the model for each correction made movement stop and start. The receiver now uses the latest frame to adjust the sticks about eight times a second while the agent decides what to do next.
- **Hand back control.** Watch calls leave the driver’s task alone. Detected human controller input ends the agent’s task, and held inputs expire if the video stalls.

[Read the design notes and driving experiments →](docs/DESIGN.md)

## Connector tools

In Lobu MCP's `run_sdk`, call `client.operations.listAvailable({ connector_key: "xbox-mcp" })` to get your connection ID and the schemas.

```ts
await client.operations.execute({
  connection_id,
  operation_key: "state",
  input: { watch: true },
});
```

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
| `hold` | `epoch`, `inputs` | `control_key`, `image` | Hold up to four inputs. |
| `release` | None | `epoch`, `control_key`, `buttons` | Release some or all inputs. |
| `stop` | None | `epoch`, `control_key` | Stop movement and release inputs. |
| `disconnect` | None | `control_key` | Close the stream. |

Agents can load `xbox-live-copilot` and `gta-vi-playbook` from Play with `client.skills.get({ name })`. When driving, use the latest `epoch` and the private `control_key` from `control take`. See the [full schema](connector/xbox-mcp.connector.ts) and [agent guide](connector/xbox-live-copilot.skill.md).

## Development

[Run the receiver, configure self-hosting, and run the tests.](docs/DEVELOPMENT.md)

## License and credits

[MIT](LICENSE) for the source code. See the [third-party notices](THIRD_PARTY_NOTICES.md) for dependencies and game footage.

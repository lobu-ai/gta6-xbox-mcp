# GTA VI Xbox MCP

Let an AI agent watch and control GTA VI on your Xbox through Remote Play.

[![Connect Xbox with Microsoft](https://img.shields.io/badge/Connect_Xbox_with_Microsoft-107c10?style=for-the-badge)](https://play.lobu.ai/connectors/xbox-mcp)

## Gameplay demo

https://github.com/user-attachments/assets/a551c17f-fc1c-45fa-b9b5-2c54ff8a2235

Codex enters the store, collects $52, and hands back the controller. The terminal replays the recorded MCP calls beside the gameplay and controller inputs. [Download the 47-second MP4](docs/lobu-play-demo.mp4).

## Connect your Xbox

1. On your Xbox, enable **Settings → Devices & connections → Remote features**. Turn on the console and launch GTA VI.
2. [Connect your Xbox on Lobu Play](https://play.lobu.ai/connectors/xbox-mcp). Join Play if prompted, then choose **Connect account** and sign in with the Microsoft account that owns your console. Open [Lobu in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94) or add `https://lobu.ai/mcp` to Codex or Claude, then authorize the **Play** workspace.
3. Ask **“What’s on my Xbox right now? Watch only.”** When you're ready, give the agent a goal and ask it to take the controller.

Lobu hosts the receiver and Microsoft sign-in flow. Your Xbox connection is private to you.

## How it works

1. The agent discovers the Xbox connections available to your Lobu account and calls the `xbox-mcp` connector through Lobu MCP.
2. The receiver streams frames from your Xbox over Remote Play. It gives the agent screenshots and text from the screen, including prompts and objectives.
3. The agent chooses what to do. The receiver sends virtual controller inputs and handles steering between calls when there is a GPS route on the minimap.
4. The agent checks the result on screen and can give the controller back. Say **“Give me the controller”** at any time.

## Connector tools

In Lobu MCP's `run_sdk`, call `client.operations.listAvailable({ connector_key: "xbox-mcp" })` to find your `connection_id` and the machine-readable schemas. Then call an operation with that connection ID. For example, this reads the screen in watch mode.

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
| `state` | None | `epoch`, `control_key`, `watch` | Prompts, objectives, subtitles, markers, and events. Starts the stream if idle. |
| `look` | None | `epoch`, `control_key`, `renew_holds`, `watch` | Recent and current frames in one JPEG, with an enlarged minimap when visible. |
| `wait` | None | `epoch`, `control_key`, `for`, `timeout_ms`, `min_change`, `renew_holds`, `image` | State and the event or timeout that ended the wait. |
| `control` | `epoch`, `action` | `control_key` | `take` claims the controller and returns its key. `give` hands it back and requires that key. |
| `go` | `epoch`, `target` | `control_key`, `pace`, `mode`, `stop_on`, `max_s`, `wait_ms`, `image` | Walk toward a compass marker or follow a GPS route. Returns progress and the stop reason. |
| `interact` | `epoch` | `control_key`, `expect`, `button`, `hold_ms`, `image` | Use the prompt. `expect` checks its text and `button` supplies a fallback input. |
| `menu` | `action` | `epoch`, `control_key`, `image` | `pause`, `resume`, `read_mission`, or `read_screen`. Only `read_screen` works without an epoch and controller key. |
| `press` | `epoch`, `button` | `control_key`, `value`, `duration_ms`, `image` | Tap a button, trigger, or stick axis for 30–1,000 ms. |
| `hold` | `epoch`, `inputs` | `control_key`, `image` | Hold 1–4 inputs. Each has `button` and `value`, with optional `ttl_ms` (50–10,000) and `renew`. |
| `release` | None | `epoch`, `control_key`, `buttons` | Release the named inputs or all inputs when `buttons` is omitted. |
| `stop` | None | `epoch`, `control_key` | Cancel movement and release inputs while keeping the stream open. |
| `disconnect` | None | `control_key` | End the stream and remove the virtual controller. |

`epoch` comes from the latest `state` or `look`. Pass the private `control_key` returned by `control take` on subsequent driver calls. The receiver enforces controller ownership separately from the schema's required fields. `watch`, `image`, `renew`, and `renew_holds` are booleans.

- **`wait`** accepts a `for` array with `event`, `task_end`, `subtitle`, `objective`, `prompt`, `cutscene_end`, `gameplay`, `menu`, `banner`, or `change`. Set `timeout_ms` from 200 to 14,000 and `min_change` from 0.2 to 10 for visual change.
- **`go`** accepts `yellow`, `blue`, `green`, `pink`, `purple`, `orange`, `red`, or `forward` as `target`. The `pace` is `walk`, `run`, or `sprint`. The `mode` is `on_foot` or `vehicle`. The `stop_on` array accepts `prompt`, `objective`, `subtitle`, and `banner`. Set `max_s` from 1 to 120 and `wait_ms` from 0 to 14,000.
- **Controller values** use `0` or `1` for buttons, `0` to `1` for triggers, and `-1` to `1` for stick axes. A negative Y value pushes the stick forward. See the [full connector schema](connector/xbox-mcp.connector.ts) for the accepted button names, defaults, and limits.

### Design decisions

- **Text for routine decisions, images for visual context.** `state` gives the agent a compact view of the HUD and recent events. `look` adds a contact sheet so the agent can see a transient prompt or scene change that occurred between calls. `wait` lets the receiver watch for an event through a cutscene or during a drive.
- **The agent chooses the goal, the receiver handles steering.** The receiver reads frames and adjusts the virtual sticks between MCP calls. This keeps steering responsive to the onscreen route while the agent decides what to do next. Vehicle `go` needs a visible GPS route and stops if it loses the route. Timed `press` and `hold` calls handle moves outside that task.
- **Watching and driving have different permissions.** `state` and `look` accept `watch: true`. Watch calls leave the driver's event history and task timer alone. A successful `control take` returns a private controller key for later inputs. When the receiver detects the player taking over with their physical controller, it stops the task and releases the virtual inputs.
- **Inputs expire if the agent goes quiet.** Calls use a stream epoch so inputs from an old stream are rejected after reconnecting. Held inputs expire and release if video stalls. A running `go` task stops after 15 seconds without a call from its driver that keeps it alive. The idle stream closes after five minutes.
- **Each player signs in with their own Microsoft account.** Lobu creates a private connection and the receiver scopes the stream and controller to the signed-in Xbox account. The connector gives the agent access to the game screen and controller through Remote Play.

A typical turn is `state` → `control take` → `go` → `wait` for a prompt → `interact` → verify with `state` or `look` → `control give`. See the [agent instructions](connector/xbox-live-copilot.skill.md) for the full loop.

## Development

[Run the receiver, configure self-hosting, and run the tests.](docs/DEVELOPMENT.md)

## License and credits

This project’s source is available under the [MIT License](LICENSE). Dependencies retain their own licenses. Game footage and minimap captures depict third-party game material and are outside the software license. See [third-party notices](THIRD_PARTY_NOTICES.md).

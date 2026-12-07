# GTA VI Xbox MCP

Control GTA VI on your own Xbox from Codex or another MCP client. The receiver streams the game, reads the screen, and sends controller inputs over Xbox Remote Play.

[![Open Lobu Cloud](https://img.shields.io/badge/Open-Lobu_Cloud-24292f?style=for-the-badge)](https://app.lobu.ai/) [![Test the receiver locally](https://img.shields.io/badge/Test-receiver_locally-186343?style=for-the-badge)](#test-without-an-xbox)

## Gameplay demo

https://github.com/user-attachments/assets/a551c17f-fc1c-45fa-b9b5-2c54ff8a2235

Codex enters the store, collects $52, and hands back the controller. The terminal replays the recorded MCP calls alongside the game and controller inputs. [Download the 47-second MP4](docs/lobu-play-demo.mp4).

## How it works

1. Give Codex a goal. It calls the Xbox connector through Lobu MCP to read the screen or request an action.
2. The receiver streams video from your Xbox using Remote Play. It returns screenshots and reads the visible HUD, including objectives and button prompts.
3. Codex decides what to do next. The receiver sends button and stick inputs through a virtual Xbox controller. For waypoint driving, the receiver makes steering adjustments from the minimap between agent calls.
4. Codex checks the result on screen and can hand the controller back to you.

## Using Lobu Cloud

Open your Lobu Cloud workspace and install the [Xbox connector source](connector/xbox-mcp.connector.ts) as a custom connector. Live play requires a Microsoft OAuth app for personal accounts, the Microsoft account that owns your Remote Play-enabled Xbox, and a receiver reachable from Lobu Cloud. Set `receiver_origin` to the receiver’s HTTPS address. The Xbox gameplay connector currently requires this setup in each workspace. Use the test receiver below to check the API without an Xbox or Microsoft sign-in.

## Run the receiver

Install Node.js 26+, Bun, FFmpeg and Tesseract with English language data. Then install the locked dependencies and start the receiver.

```sh
bun install --frozen-lockfile
npm start
```

The receiver binds to `127.0.0.1:18744`. In another terminal, verify that the status route responds with HTTP 401 and `"state":"sign_in_missing"` without a Microsoft session.

```sh
curl -i -X POST http://127.0.0.1:18744/v2/xbox/status
```

Live play requires a Remote Play-enabled Xbox, the Microsoft account that owns it, and a Lobu connection configured with [the Xbox connector](connector/xbox-mcp.connector.ts) and Microsoft OAuth. The connector defaults to the local receiver. Set `receiver_origin` for a remote deployment. The bundled connector accepts HTTPS under `.lobu.ai` or `.ts.net`, plus HTTP on `127.0.0.1` for a connector running on the same machine. The receiver defaults to loopback. Set `XBOX_BIND_HOST` and `XBOX_PORT` if your reverse proxy needs a different bind address or port.

Run the automated checks without connecting an Xbox.

```sh
npm test
npm run check:connector
```

## Test without an Xbox

The local test receiver streams a generated test pattern. You can open a session, fetch a screenshot, and send controller inputs to the test endpoint. To have an agent play GTA VI with this project, you need a Remote Play-enabled Xbox running the game.

For playing GTA VI yourself without owning a console, check [Xbox Cloud Gaming availability and requirements](https://news.xbox.com/en-us/2026/11/23/grand-theft-auto-vi-xbox-cloud-and-remote-play/). This project currently connects through Xbox Remote Play only.

To test the receiver, install Node.js 26+, Bun and FFmpeg. Run the following from the repo root:

```sh
bun install --frozen-lockfile
export XBOX_SYNTHETIC_GRANT="$(openssl rand -hex 32)"
printf 'Test grant: %s\n' "$XBOX_SYNTHETIC_GRANT"
npm run start:synthetic
```

In a second terminal with `curl` and `jq`, paste the test grant from the first terminal:

```sh
XBOX_SYNTHETIC_GRANT='<test grant from the first terminal>'
post() {
  curl -fsS "http://127.0.0.1:18743$1" \
    -H "Authorization: Bearer $XBOX_SYNTHETIC_GRANT" \
    -H 'Content-Type: application/json' --data "$2"
}

session=$(post /v1/sessions \
  "{\"console_id\":\"synthetic-console\",\"request_id\":\"$(openssl rand -hex 16)\"}" \
  | jq -er .session_id)

frame=$(mktemp)
for attempt in $(seq 1 40); do
  if post "/v1/sessions/$session/screenshot" '{}' 2>/dev/null > "$frame"; then
    break
  fi
  sleep 0.5
done

jq -er .base64 "$frame" | base64 -d > xbox-test-frame.jpg
rm "$frame"
post "/v1/sessions/$session/hold" '{"controls":{"A":1},"duration_ms":150}'
post "/v1/sessions/$session/close" '{}'
```

Open `xbox-test-frame.jpg` to see the test pattern. The input call returns a timestamp indicating when the hold expires. Stop the test receiver with Ctrl+C when you're done.

The receiver [agent tool design](CHATGPT-AGENT-DESIGN.md) explains the screen-to-action loop. The [copilot skill](connector/xbox-live-copilot.skill.md) describes tool usage and controller handoff.

## Optional local viewer

The included viewer can read frames from a separate local adapter that already implements `GET /frame`. The viewer cannot connect to an Xbox by itself. If you have a compatible adapter running, pass its endpoint file to the viewer.

```sh
node viewer/server.mjs /path/to/adapter/.state/endpoint.json
```

Open the loopback URL printed by the viewer and keep the generated viewing key private.

## License and credits

This project’s source is available under the [MIT License](LICENSE). Dependencies retain their own licenses. Game footage and minimap captures depict third-party game material and are outside the software license. See [third-party notices](THIRD_PARTY_NOTICES.md).

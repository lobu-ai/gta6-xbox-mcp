# GTA VI Xbox MCP

Control GTA VI on your own Xbox from Codex or another MCP client. The receiver streams the game, reads the screen, and sends controller inputs over Xbox Remote Play.

[![Open Lobu Cloud](https://img.shields.io/badge/Open-Lobu_Cloud-24292f?style=for-the-badge)](https://app.lobu.ai/) [![Try locally](https://img.shields.io/badge/Try-local_simulator-186343?style=for-the-badge)](#try-it-without-an-xbox)

## Gameplay demo

https://github.com/user-attachments/assets/a551c17f-fc1c-45fa-b9b5-2c54ff8a2235

Codex enters the store, collects $52, and hands back the controller. The terminal replays the recorded MCP calls alongside the game and controller inputs. [Download the 47-second MP4](docs/lobu-play-demo.mp4).

## Using Lobu Cloud

Open your Lobu Cloud workspace and install the [Xbox connector source](connector/xbox-mcp.connector.ts) as a custom connector. Live play requires a Microsoft OAuth app for personal accounts, the Microsoft account that owns your Remote Play-enabled Xbox, and a receiver reachable from Lobu Cloud. Set `receiver_origin` to the receiver’s HTTPS address. The Xbox gameplay connector currently requires this setup in each workspace. Use the simulator below to try the receiver without an Xbox or Microsoft sign-in.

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

## Try it without an Xbox

The synthetic runtime generates its own frames and exercises the session, screenshot and controller APIs. In one terminal:

```sh
export XBOX_SYNTHETIC_GRANT="$(openssl rand -hex 32)"
printf 'Synthetic test grant: %s\n' "$XBOX_SYNTHETIC_GRANT"
npm run start:synthetic
```

In a second terminal, use the grant from the first terminal to list the simulated console.

```sh
curl http://127.0.0.1:18743/healthz
XBOX_SYNTHETIC_GRANT='<grant printed by the first terminal>'
curl -fsS -X POST http://127.0.0.1:18743/v1/consoles \
  -H "Authorization: Bearer $XBOX_SYNTHETIC_GRANT" \
  -H 'Content-Type: application/json' --data '{}'
unset XBOX_SYNTHETIC_GRANT
```

The receiver [agent tool design](CHATGPT-AGENT-DESIGN.md) explains the screen-to-action loop. The [copilot skill](connector/xbox-live-copilot.skill.md) describes tool usage and controller handoff.

## Optional local viewer

The included viewer can read frames from a separate local adapter that already implements `GET /frame`. The viewer cannot connect to an Xbox by itself. If you have a compatible adapter running, pass its endpoint file to the viewer.

```sh
node viewer/server.mjs /path/to/adapter/.state/endpoint.json
```

Open the loopback URL printed by the viewer and keep the generated viewing key private.

## License and credits

This project’s source is available under the [MIT License](LICENSE). Dependencies retain their own licenses. Game footage and minimap captures depict third-party game material and are outside the software license. See [third-party notices](THIRD_PARTY_NOTICES.md).

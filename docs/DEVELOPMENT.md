# Development

## Run Lobu and the Xbox receiver locally

You’ll need an Xbox with Remote features enabled, the personal Microsoft account that owns it, and a machine with Node.js 26+, Bun, FFmpeg, and Tesseract with English language data. Use two terminals in the same checkout.

```sh
git clone https://github.com/lobu-ai/gta6-xbox-mcp.git
cd gta6-xbox-mcp
bun install --frozen-lockfile
npm start
```

In the second terminal, generate a local encryption key on first setup, then start Lobu. Keep the same key across restarts so Lobu can still read your saved Microsoft connection.

```sh
if [ ! -e .env ]; then
  (umask 077; printf 'ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)" > .env)
fi
npx --yes @lobu/cli@26.0.1 run
```

If you already have the Lobu CLI installed, you can use `lobu run`. This starts Lobu with its embedded database and loads the bundled connector and `xbox-live-copilot` skill. Your external agent supplies the model. Open the local dashboard URL printed by Lobu. On the **Xbox live console** connector page, configure a Microsoft OAuth app and connect your personal Microsoft account. Register an app that supports personal Microsoft accounts, use the exact **Web** callback shown in the connector setup, and enter the app’s client ID and secret in Lobu. The receiver default is `http://127.0.0.1:18744`, so leave `receiver_origin` empty on a same-machine install.

Use the MCP URL for the local Lobu workspace. With the default port and workspace it is `http://127.0.0.1:8787/mcp/local-install`. For Codex:

```sh
npx --yes @lobu/cli@26.0.1 connect codex --url http://127.0.0.1:8787/mcp/local-install
```

Use `claude-code` or `opencode` in place of `codex` for those clients. Complete any client handoff printed by the CLI. Open your agent and ask **“Load the xbox-live-copilot skill and tell me what’s on my Xbox. Watch only.”** The skill also lives in [this repo](../connector/xbox-live-copilot.skill.md).

For a CLI-only check after connecting your account, run:

```sh
npx --yes @lobu/cli@26.0.1 call run_sdk --context local --org local-install \
  --arg title='Check my Xbox connection' \
  --arg script='export default async (_, client) => {
    const { operations } = await client.operations.listAvailable({ connector_key: "xbox-mcp" });
    const targets = operations.find(op => op.operation_key === "status")?.execution_targets
      ?.filter(target => target.executable) ?? [];
    if (targets.length !== 1) return { available_xboxes: targets };
    const result = await client.operations.execute({
      connection_id: targets[0].connection_id, operation_key: "status", input: {}
    });
    return result.output;
  }'
```

`status` checks the connection without opening a stream. To read the game once your console is on, use `state` with `{ watch: true }`. If you have multiple connections, select the one you want using the returned targets.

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

Live play requires a Remote Play-enabled Xbox, the Microsoft account that owns it, and a Lobu connection configured with [the Xbox connector](../connector/xbox-mcp.connector.ts) and Microsoft OAuth. The connector defaults to the local receiver. Set `receiver_origin` for a remote deployment. The bundled connector accepts HTTPS under `.lobu.ai` or `.ts.net`, plus HTTP on `127.0.0.1` for a connector running on the same machine. The receiver defaults to loopback. Set `XBOX_BIND_HOST` and `XBOX_PORT` if your reverse proxy needs a different bind address or port.

To enable the `guide` operation on a receiver you run, set `XBOX_GUIDE_TENANTS` to the comma-separated account tags from the receiver logs. The default leaves it disabled for every account. Each call sends one short Xbox button press after releasing held inputs. Use `look` to verify the console’s response and check whether **Capture & share** is available in that session.

Run the automated checks without connecting an Xbox.

```sh
npm test
npm run check:connector
```

## Test the receiver locally

The local test receiver streams a generated test pattern. You can open a session, fetch a screenshot, and send controller inputs to the test endpoint. Use this only to test the local API.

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

## Optional local viewer

The included viewer reads frames from a separate local adapter that implements `GET /frame`. The hosted workflow uses the Xbox connector directly. If you have a compatible adapter running, pass its endpoint file to the viewer.

```sh
node viewer/server.mjs /path/to/adapter/.state/endpoint.json
```

Open the loopback URL printed by the viewer and keep the generated viewing key private.

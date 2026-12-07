# Development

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

# Connect in five minutes

Five connections take an operator from nothing to a working fleet-v2 client:
a signed-in CLI, a Claude Code session, a Cursor session, a CI job and an
inbound webhook. Each one names where the bearer comes from and where it
never goes.

Nothing in this runbook carries a credential. A token is shown once, at its
creation, and is kept only as a hash. Every example below names a variable or
a file, never a value.

## CLI

The operator contract of an installed fleet-v2 has three commands:

- `fleet-v2 login --cloud <url>` starts the device-code login against the
  hosted API at `<url>`.
- `fleet-v2 logout` drops the stored credential.
- `fleet-v2 whoami` names the organisation the signed-in session belongs to.

The bearer is kept in the OS keychain of the operator's machine, so no file in
a repository ever holds it.

fleet-v2 login, fleet-v2 logout and fleet-v2 whoami are not registered in this tree.

### Scopes

Every `/v1` route and every MCP tool checks its scope on the server, so the
client never decides authority. The frozen scopes are:

read, message, hook, verdict, operate, orchestrate, tail

- A call that lacks the scope its route needs is HTTP 403 with the body
  `{ error: "Forbidden: scope required" }`. The body does not name the scope
  and never echoes the bearer.
- A call without a usable `Authorization` header is HTTP 401 from
  `authenticationFailure`, with one of these bodies:
  - `Unauthorized: missing Authorization header`
  - `Unauthorized: invalid Authorization format`
  - `Unauthorized: api token not configured`
  - `Unauthorized: invalid bearer token`
- `orchestrate` is refused with `orchestrate-not-registered` unless the token
  record carries `registeredOrchestrator`; an interactive session never mints
  it, so `decideApiTokenUse` refuses that use.

## Claude Code

Claude Code launches the MCP server as a subprocess and speaks the protocol
over stdin and stdout. The tracked example (`.mcp.json.example`) carries four
fields and no credential:

- `command` — the program to run.
- `args` — the arguments, the server entry and its `--kind` flag.
- `env.FLEET_API_URL` — the API base URL, a loopback address with an explicit
  port.
- `env.FLEET_API_TOKEN_FILE` — the absolute path of the file whose first line
  holds the token.

The server builds one transport, `StdioServerTransport`, and nothing else.
The HTTP transport is not in apps/mcp/src/server.ts.

A hosted API answers over HTTP instead, so a hosted client takes a URL:

```json
{
  "mcpServers": {
    "fleet-v2": {
      "url": "https://<cloud-host>/<mcp-path>"
    }
  }
}
```

The hosted example carries the URL and nothing else: no `headers`, no
`Authorization`, no `env` and no `command`. The client asks the operator for
the bearer when it connects.

## Cursor

Cursor takes the same hosted URL. The operator pastes this into Cursor's MCP settings:

```json
{
  "mcpServers": {
    "fleet-v2": {
      "url": "https://<cloud-host>/<mcp-path>"
    }
  }
}
```

This repository adds no `.cursor/` file, so nothing configures Cursor on the
operator's behalf: the paste is the step.

## CI

A CI job never commits a bearer. The job reads it from its own environment and
passes it on:

```yaml
env:
  FLEET_API_TOKEN: ${FLEET_API_TOKEN}
```

The bearer stays in the CI environment and is never committed; a workflow file
carries the variable, never the value.

The API and the MCP client read a token from a file, named by
`FLEET_API_TOKEN_FILE`, and never from an environment variable that holds the
value. `readApiTokenFromFile` reads `FLEET_API_TOKEN_FILE` and does not read
`FLEET_API_TOKEN`. No module in this tree reads FLEET_API_TOKEN.

## Webhooks

An inbound webhook is verified with
`verifyWebhookSignature({ secret, body, signatureHeader })`:

- `secret` — a `string` or `Uint8Array` of 16 to `MAX_SECRET_BYTES` (4096)
  UTF-8 bytes, read from the operator's environment and never from the
  request.
- `body` — the raw request bytes, at most 1 MiB. An oversized body is refused
  before any HMAC work.
- `signatureHeader` — the header value: `sha256=` followed by 64 lowercase hex
  digits, so `SIGNATURE_LENGTH` is 71 characters.

A verified body answers `{ ok: true }`. A refused one answers
`{ ok: false, reason }` with one of:

- `secret-invalid`
- `header-missing`
- `header-malformed`
- `body-invalid`
- `body-too-large`
- `mismatch`

A refused verification is never a success. Call `createReplayCache` only
after `{ ok: true }`, so an unauthenticated sender cannot fill the cache. Its
`check(deliveryId, nowMs)` answers `fresh`, `replay` or `invalid`; a rejected
delivery id or `nowMs` is `invalid`, never `fresh`. A `capacity` or `ttlMs`
outside its accepted range throws `RangeError`, so a cache that never started
has no verdict at all.

`decideWebhookDelivery` never sees the body and never computes the HMAC. It
takes the boolean outcome as `signatureVerified` and refuses with
`signature-invalid` when that is not `true`.

# Dusk REST API

Read-only, server-to-server API served by the Dusk bot process. Tracking issue: [#2292](https://github.com/tonykslee/ClashCookies/issues/2292).

- Contract: [openapi.json](openapi.json) (OpenAPI 3.1: schemas, parameters, errors)
- Synthetic examples: [commands.json](examples/commands.json), [fwa-layouts.json](examples/fwa-layouts.json)

**Status:** implemented, disabled by default, not deployed. There is no public URL yet; HTTPS ingress is a separate, owner-approved step.

## Endpoints

| Request | Returns |
| --- | --- |
| `GET /api/v1/commands` | Slash command directory from the bot's registry and `/help` metadata |
| `GET /api/v1/fwa/layouts?townhall=&type=&limit=` | Canonical FWA layouts with semantic freshness |

Every request needs `Authorization: Bearer <service key>`.

## Frontend integration

### Develop against fixtures now

From a ClashCookies checkout (Node 18+, no install needed):

```
node scripts/dusk-api-fixture-server.js
```

It serves the example files at `http://127.0.0.1:8081/api/v1/` and accepts the key `local-fixture-key`. It ignores query filters and is not the real server.

In the website's server environment (for example `.env.local` with `vercel dev`):

```
DUSK_API_URL=http://127.0.0.1:8081/api/v1
DUSK_API_KEY=local-fixture-key
```

### Command directory

The website's existing `api/commands.js` proxy accepts this response unchanged: it reads `categories[].commands[]` with `name`, `description`, `options` and `permission`. Set the two variables above; no website code change is needed for the current page. `usage`, `examples` and `defaultAudience` are extra fields the proxy currently drops; pass them through in `command()` to display them.

Categories are derived: each command with subcommands is its own category, and single commands are grouped under `General`.

### FWA layouts

Call it from a serverless function, never from page JavaScript:

```js
module.exports = async (req, res) => {
  const r = await fetch(`${process.env.DUSK_API_URL}/fwa/layouts`, {
    headers: { Authorization: `Bearer ${process.env.DUSK_API_KEY}` },
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) return res.status(200).json({ source: "none" });
  const { layouts } = await r.json();
  res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=86400");
  return res.status(200).json({ source: "dusk", layouts });
};
```

Handle these cases:

- `link`, `imageUrl` and `description` can be `null`.
- `title` and `description` are plain text: mentions, handles, IDs, links, email addresses and markup are removed. Still escape them when rendering.
- `link` is rebuilt from the layout ID; any other stored URL parts are dropped.
- `imageUrl` is `null` unless it is an `https` image on a public host with no query string. Images hosted on Discord are always `null`.
- `freshness.status: "unknown"` means there is no evidence either way. Show it as unknown, not as old or new.
- `503` and `504` mean Dusk could not answer. Keep the last good copy; do not render "no layouts".

### Permissions

`defaultAudience` and `permission` describe built-in defaults for display. They are not an authorization check: a Discord server can grant or remove roles, and some options need more access than the command itself. Never gate anything on them.

## Operator configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DUSK_API_ENABLED` | off | Set to `true` to start the listener |
| `DUSK_API_KEYS` | none | 1–4 comma-separated service keys, each at least 32 characters |
| `DUSK_API_HOST` | `127.0.0.1` | Bind address |
| `DUSK_API_PORT` | `8081` | Port; must differ from `HEALTHCHECK_PORT` |

Generate a key:

```
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

**Rotate:** add the new key to `DUSK_API_KEYS`, restart, switch the website, remove the old key, restart. **Revoke:** remove the key and restart.

If the API is enabled without a usable key, or the port is taken, it logs `[dusk-api] event=not_started` or `event=listener_error` and the bot keeps running. The listener is separate from the healthcheck; it only reads the local database and never polls upstream services.

It runs in the active runtime only. With `POLLING_MODE=mirror` it does not start (`event=not_started reason=mirror_mode`), because the layout tables are not mirrored.

Inside a container, the loopback default is reachable only from within that container. Publishing it is part of the separate ingress step; keep TLS in front of it because the key is sent on every request.

## Limits and telemetry

| Limit | Value |
| --- | --- |
| Requests per key | 120 per minute |
| Failed authentications (all callers) | 30 per minute, then `429` |
| Concurrent reads | 8 |
| Open connections | 64 |
| Read deadline | 5 s |
| URL / headers | 1024 characters / 8 KiB |
| Request body | not accepted |

Each request logs `[dusk-api] event=request` with request ID, route, status, code and duration (`debug`, or `warn` for 5xx) and adds to the existing API telemetry rollups under namespace `dusk_api`. Keys, query values, addresses and payloads are not logged.

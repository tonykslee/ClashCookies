# Dusk REST API

Read-only, server-to-server API served by the Dusk bot process. Tracking issue: [#2292](https://github.com/tonykslee/ClashCookies/issues/2292).

- Contract: [openapi.json](openapi.json) (OpenAPI 3.1: schemas, parameters, errors)
- Interactive documentation: `https://api.duskhq.xyz/docs` (Swagger UI with Try it out and Bearer authorization). It serves this `openapi.json` as is; see [below](#interactive-documentation).
- Synthetic examples: [commands.json](examples/commands.json), [fwa-layouts.json](examples/fwa-layouts.json)

**Status:** implemented and disabled by default. The hosted base URL will be `https://api.duskhq.xyz/api/v1`. HTTPS ingress is prepared in the repository ([runbook](../runbooks/dusk-api-https-ingress.md)) but not yet active; production activation needs the owner's approval, so the URL does not answer until it is announced in [#2292](https://github.com/tonykslee/ClashCookies/issues/2292).

## Use the hosted API

Consumers need only the base URL and a service key issued by the owner. No ClashCookies checkout, install or fixture server is required.

```
curl -H "Authorization: Bearer $DUSK_API_KEY" "https://api.duskhq.xyz/api/v1/fwa/layouts?townhall=18"
```

Keep the key in a server-side secret (a Vercel environment variable, never `NEXT_PUBLIC_*` and never browser code). Without a valid key every route returns `401`. Only `GET /api/v1/commands` and `GET /api/v1/fwa/layouts` exist; anything else is `404` (`405` for other methods). If Dusk is restarting or unavailable the response is `503` with the standard error envelope; keep serving your last good copy.

## Interactive documentation

`https://api.duskhq.xyz/docs` (live only once the ingress is activated) renders [openapi.json](openapi.json) with Swagger UI. Press **Authorize**, paste a service key, then use **Try it out**. The page is static, served by the ingress with pinned local files (no CDN, no extra service), and calls the API from the same origin. The key is kept in page memory only: nothing is stored in the browser, a reload forgets it, and requests go nowhere but this server. Reading the page needs no key; every API call still does. Treat it as a tool for you at your own keyboard: your website must still call the API from server code, because no CORS headers are sent.

## Endpoints

| Request | Returns |
| --- | --- |
| `GET /api/v1/commands` | Slash command directory from the bot's registry and `/help` metadata |
| `GET /api/v1/fwa/layouts?townhall=&type=&limit=` | Canonical FWA layouts with semantic freshness |

Every request needs `Authorization: Bearer <service key>`.

## Frontend integration

### Optional: develop offline against fixtures

Only if you want to work without network access. The hosted API above does not need this. From a ClashCookies checkout (Node 18+, no install needed):

```
node scripts/dusk-api-fixture-server.js
```

It serves the example files at `http://127.0.0.1:8081/api/v1/` and accepts the key `local-fixture-key`. It ignores query filters and is not the real server.

In the website's server environment (for example `.env.local` with `vercel dev`), the fixture values are:

```
DUSK_API_URL=http://127.0.0.1:8081/api/v1
DUSK_API_KEY=local-fixture-key
```

For the hosted API use `DUSK_API_URL=https://api.duskhq.xyz/api/v1` and the key you were given.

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
- `title` and `description` are plain text: mentions, handles, IDs, links, email addresses, Clash player tags and markup are removed. Still escape them when rendering.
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
| `DUSK_API_HOST` | `127.0.0.1` | Bind address. Behind the ingress, production uses `0.0.0.0` *inside the container*; the port is never published to the host |
| `DUSK_API_PORT` | `8081` | Port; must differ from `HEALTHCHECK_PORT` |

Generate a key:

```
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Better: `bash ops/ingress/dusk-api-keys.sh ENV_FILE generate` writes a new key to the private runtime file and prints it once; `status` lists fingerprints and `revoke FINGERPRINT` removes one.

**Rotate:** add the new key to `DUSK_API_KEYS` in an approved activation, switch the website, remove the old key in the next one. **Revoke:** stop the ingress for an immediate cut-off, then remove the key at the next activation. In production the file is applied only by an activation, not by a restart. Details: [HTTPS ingress runbook](../runbooks/dusk-api-https-ingress.md).

If the API is enabled without a usable key, or the port is taken, it logs `[dusk-api] event=not_started` or `event=listener_error` and the bot keeps running. The listener is separate from the healthcheck; it only reads the local database and never polls upstream services.

It runs in the active runtime only. With `POLLING_MODE=mirror` it does not start (`event=not_started reason=mirror_mode`), because the layout tables are not mirrored.

Inside a container, the loopback default is reachable only from within that container. TLS is terminated by the Caddy ingress in front of it ([runbook](../runbooks/dusk-api-https-ingress.md)); never publish the raw listener, because the key is sent on every request.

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

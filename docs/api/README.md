# Dusk REST API

Read-only, server-to-server API served by the Dusk bot process. Tracking issue: [#2292](https://github.com/tonykslee/ClashCookies/issues/2292).

- Contract: [openapi.json](openapi.json) (OpenAPI 3.1: schemas, parameters, errors)
- Interactive documentation at `https://api.duskhq.xyz/docs` uses the same OpenAPI file
- Synthetic examples for [commands](examples/commands.json), [FWA layouts](examples/fwa-layouts.json), [member context](examples/member-context.json), and [weight health](examples/fwa-weight-health.json)
- [Historical FWA war archive](fwa-war-archive.md) documents the private audit endpoints and coverage semantics.
- [FWA weight health and submission zones](fwa-weight-health.md) is a separately approved, member-restricted read.
- [Rising Dawn member integration](member-context.md) includes the Vercel adapter, ownership checks, and activation requirements
- [Clans and rosters](clans-and-rosters.md) covers the directory and roster reads, their evidence rules and Vercel examples
- [CWL](cwl.md) covers rotation, current round and participant reads, their separate approval and Vercel example

The hosted base URL is `https://api.duskhq.xyz/api/v1`. The listener is off by default. Member context requires its own credentials and authorized activation through the existing [HTTPS ingress runbook](../runbooks/dusk-api-https-ingress.md).

## Use the hosted API

For commands and layouts, server-side consumers need the base URL and a general service key issued by the owner. For protected member context, use the [Vercel adapter](member-context.md) and its dedicated credentials. The blacklist registry has its own read-only credential and exact route scope for a privileged Tampermonkey runtime; never use a general or member credential in a browser. The actual userscript integration remains pending source review. None of these integrations requires a ClashCookies checkout.

```
curl -H "Authorization: Bearer $DUSK_API_KEY" "https://api.duskhq.xyz/api/v1/fwa/layouts?townhall=18"
```

Keep credentials in server-side secrets. Authentication failures return `401`. The ingress admits only the paths below and accepts GET. During an outage a command or layout proxy may serve its last good copy. Member context always requires a new request and uses `Cache-Control: no-store`.

## Interactive documentation

`https://api.duskhq.xyz/docs` renders [openapi.json](openapi.json) with Swagger UI. Click **Authorize**, paste a general service key, then **Try it out** on commands or FWA layouts. The key stays in the open page's memory and goes only to this API. Member, blacklist registry and historical archive operations are documentation-only in Swagger; their dedicated credentials are never collected by the docs page.

## Endpoints

| Request | Returns |
| --- | --- |
| `GET /api/v1/commands` | Slash command directory from the bot's registry and `/help` metadata |
| `GET /api/v1/fwa/layouts?townhall=&type=&limit=` | Canonical FWA layouts with semantic freshness |
| `GET /api/v1/changelog` | Public fields from immutable published release notes |
| `GET /api/v1/fwa/blacklist-clans` | Complete, bounded, single-read active and inactive blacklist registry snapshot |
| `GET /api/v1/fwa/wars?clanTag=&limit=&cursor=` | Private paged completed FWA history (not exposed by the current public ingress) |
| `GET /api/v1/fwa/wars/{warId}/roster` | Private own-clan archived roster and evidence status |
| `GET /api/v1/fwa/weight-health?tag=&limit=&cursor=` | Member-restricted tracked FWA weight health and submission zones |
| `GET /api/v1/members/me` | Signed-in Discord subject, RD membership, approved roles, canonical linked accounts and persisted profiles |
| `GET /api/v1/clans?type=fwa\|cwl` | Tracked clan directory ([details](clans-and-rosters.md)) |
| `GET /api/v1/clans/{tag}/members` | Member-restricted persisted clan roster |
| `GET /api/v1/rosters`, `GET /api/v1/rosters/{id}` | Member-restricted published roster index and detail |
| `GET /api/v1/cwl/clans/{tag}/rotation\|round\|participants` | Member-restricted CWL plan, observed round and season roster ([details](cwl.md)) |

Every request except the public changelog requires a scoped bearer key. The changelog allows browser reads only from `https://duskhq.xyz`; drafts and publication evidence are never returned. Member context and the member-restricted roster and CWL routes additionally require a signed `Dusk-Identity` header. The blacklist registry route accepts only its dedicated bearer; it does not accept general or member credentials.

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

The loopback member fixture uses a separate bearer key of 43 lowercase `m` characters and accepts a nonempty `Dusk-Identity` header without checking its signature. Set `DUSK_FIXTURE_MEMBER_CASE` to `member`, `guest`, or `unavailable` before starting the fixture. Responses always use the synthetic IDs in the examples. For the copyable client, use that synthetic subject and guild, and any distinct synthetic 43-character signing value. The real HTTP tests exercise credential and signature verification.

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
| `DUSK_API_BLACKLIST_READ_KEY` | unset | Optional dedicated 43-character URL-safe bearer accepted only for the complete blacklist snapshot route. Keep it out of page JS and userscript source; future consumers must enter/store it through private Tampermonkey runtime APIs. Unset or invalid configuration disables this route. |
| `DUSK_API_FWA_ARCHIVE_READ_KEY` | unset | Optional independent 43-character URL-safe bearer for the private archive routes only |
| `DUSK_API_FWA_ARCHIVE_GUILD_IDS` | unset | Comma-separated explicit source guild IDs for that bearer; both settings are required |
| `DUSK_API_APPLICATIONS_ENABLED` | off | Accept approved [developer applications](developer-access.md) and open `/developer` |
| `DUSK_API_HOST` | `127.0.0.1` | Bind address. Behind the ingress, production uses `0.0.0.0` *inside the container*; the port is never published to the host |
| `DUSK_API_PORT` | `8081` | Port; must differ from `HEALTHCHECK_PORT` |
| `DUSK_MEMBER_API_KEY` | unset | Dedicated bearer key for the member endpoint |
| `DUSK_MEMBER_API_SIGNING_SECRET` | unset | Independent HS256 signing secret for Vercel's identity assertions |
| `DUSK_MEMBER_API_ROLE_IDS` | unset | Comma-separated Discord role IDs approved for disclosure in the existing `GUILD_ID` |
| `DUSK_API_ROSTER_ROLE_IDS` | unset | Comma-separated role IDs allowed to read rosters. Unset keeps those routes off |
| `DUSK_API_CWL_ROLE_IDS` | unset | Comma-separated role IDs allowed to read CWL data. Unset keeps those routes off |
| `DUSK_API_WEIGHT_HEALTH_ROLE_IDS` | unset | Separate comma-separated role IDs allowed to read FWA weight-health data. Unset keeps the route off |

Generate a key:

```
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Better: `bash ops/ingress/dusk-api-keys.sh ENV_FILE generate` writes a new key to the private runtime file and prints it once; `status` lists fingerprints and `revoke FINGERPRINT` removes one.

**Rotate:** add the new key to `DUSK_API_KEYS` in an approved activation, switch the website, remove the old key in the next one. **Revoke:** stop the ingress for an immediate cut-off, then remove the key at the next activation. In production the file is applied only by an activation, not by a restart. Details: [HTTPS ingress runbook](../runbooks/dusk-api-https-ingress.md).

If the API is enabled without a usable key, or the port is taken, it logs `[dusk-api] event=not_started` or `event=listener_error` and the bot keeps running. Bad member configuration disables member context while the general routes remain available. Generate the member pair separately from the general keys and follow the [member activation and rotation instructions](member-context.md#legacy-coexistence-and-activation).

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

Each request logs `[dusk-api] event=request` with request ID, route, status, code and duration. HTTP 5xx and partial source failures use `warn`. Routes are labeled `commands`, `fwa_layouts`, `blacklist_clans`, `clans`, `members_me`, `clan_members`, `rosters`, `roster_detail`, `cwl_rotation`, `cwl_round` or `cwl_participants`, never with a tag or ID. The `members_me` route can report `unavailable_sources` as a fixed list of `discord`, `links` or `profiles`. Partial failures count as failures in the existing `dusk_api` telemetry rollup even when the response includes useful evidence. Logs omit credentials, Discord and player identifiers, query values, addresses and payloads.

### Blacklist registry snapshot

The endpoint returns one complete snapshot in normalized tag order. It reads at most 5,001 rows and returns no snapshot when the registry exceeds 5,000 rows. The serialized JSON response, including its final newline, is capped at 1 MiB. Any overflow, timeout, malformed row or other error is an error response; consumers must keep unreturned status `UNKNOWN`, never infer absence from a failed request. `snapshotObservedAt` is the time the successful read completed. `registeredAt` is the Dusk registry row creation time, not the official FWA blacklist-added date. `firstObservedAt` and `lastObservedAt` are registry evidence dates. The public `source` is one of `confirmed_war`, `manual_or_bulk`, or `other`; internal source labels and identifiers are not returned.

The optional credential lives only in the private runtime environment and is revoked by removing or replacing it during an approved activation. This feature work does not issue or activate a production credential. Future userscript work must use Tampermonkey's private runtime prompt/storage APIs and must not copy the token into page DOM, page JavaScript, local/session storage, or userscript source.

# Clans and rosters

Phase 2 of the [Dusk REST API](README.md), tracked by [#2391](https://github.com/tonykslee/ClashCookies/issues/2391). The [OpenAPI contract](openapi.json) has every field. All responses are persisted Dusk data: a request never refreshes anything from Clash of Clans or writes to Dusk.

| Request | Credential | Returns |
| --- | --- | --- |
| `GET /api/v1/clans?type=fwa\|cwl` | general service key | Tracked clans, persisted member counts, and for CWL the league and observed participant count |
| `GET /api/v1/clans/{tag}/members` | member key and roster identity | Persisted game roster of one tracked clan |
| `GET /api/v1/rosters?type=cwl\|fwa` | member key and roster identity | Published, non-archived rosters of the RD server |
| `GET /api/v1/rosters/{id}` | member key and roster identity | Groups, counts and a page of signups |

`{tag}` is the clan tag without `#`.

## Three different kinds of roster

| Question | Field | Source |
| --- | --- | --- |
| Who signed up? | `signups[]` | The Discord roster |
| Who is in the clan in game? | `currentClanMember`, `/clans/{tag}/members` | Last persisted clan member sync |
| Who has been seen playing CWL? | `observedInCurrentCwlEvent`, `observedCwlParticipants` | The clan's current CWL event |

Do not derive one from another. `observedInCurrentCwlEvent: false` means not observed so far.

## Missing and stale data

- A null count, `status: "unknown"` or null flag means Dusk has no evidence. Show it as unknown, never as zero or "not in clan".
- `freshness.status: "stale"` is six hours or older. CWL clans that are not also FWA clans are synced only when someone refreshes the CWL list in Discord, so their member data can be old or unknown.
- A CWL directory with no clans means the current season is not registered yet. Dusk never substitutes last month's clans.
- A roster does not record a CWL season. The `cwl` block and `observedInCurrentCwlEvent` are context from the roster clan's current event. They do not show that the roster was made for that season, and Dusk has no field that would. Label them as current event data.
- `groupsTruncated: true` means the roster has more than 50 groups. The `groups` list is partial and a signup's `groupId` may be missing from it. `signupCount` still covers every signup.
- `503` means Dusk could not answer. Keep the last good copy of the directory and show protected data as unavailable.

## Paging

Lists take `limit` and `cursor` (clans and rosters: default 25, max 50; signups: default 50, max 100). Pass `nextCursor` back unchanged with the same filters. Rosters are ordered by descending ID and signups by player tag, so neither order is chronological and roster cursors hold no timestamp. A cursor from another list, another roster or an earlier CWL season returns `400`; start again without it. Clan members are never paged, because a clan holds at most 50.

## What is never published

Discord user IDs and names, player links, weights, channel, message and role IDs, rep or leadership accounts, eligibility settings and notes. A badge is returned only when it is a single unicode emoji.

FWA rosters publish no stored title or group name (built-in groups show the literal names Confirmed and Substitute), and no roster timestamp or signup window. Clan member `freshness` still says when Dusk last synced that clan. These are field-level exclusions, not a general guarantee of FWA compliance: player and clan names are game text, CWL titles and group names are filtered free text, and database IDs are opaque but not designed to hide when a record was created.

## Who may read rosters

Roster routes use the same [signed delegation](member-context.md#identity-and-access) as member context, with `scope` set to `rosters:read:member`. A self-context token is refused here, and a roster token is refused on `/members/me`. On every request Dusk reads the subject's membership in the RD server and requires one of the roles in `DUSK_API_ROSTER_ROLE_IDS`. Non-members, pending members and members without an approved role get `403`; unverifiable membership gets `503`. The general service key is refused. The routes answer `404` until the operator sets the variable.

The approved audience sees every published roster and tracked clan roster in full. These requests count against the member key's shared limit of 120 per minute, so page on demand instead of crawling.

## Vercel integration

The hosted site owns seasons, registrations and clan assignments; these reads sit beside that data and do not replace it.

Directory, replacing the hardcoded family list. Copy [rising-dawn-clans.cjs](examples/rising-dawn-clans.cjs) to `api/_lib/dusk-clans.js`:

```js
const { fetchDuskClans } = require("./_lib/dusk-clans");

module.exports = async (req, res) => {
  try {
    const { season, clans } = await fetchDuskClans(req.query.type === "cwl" ? "cwl" : "fwa");
    res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=86400");
    return res.status(200).json({ source: "dusk", season, clans });
  } catch {
    return res.status(200).json({ source: "none" });
  }
};
```

Rosters, next to the site's own registrations. Use the [member client](examples/rising-dawn-member-context.cjs) as `api/_lib/dusk-member.js`:

```js
const { fetchDuskRosterData } = require("./_lib/dusk-member");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const session = readSession(req); // The existing verified Discord session.
  if (!session) return res.status(401).json({ error: "Sign in first." });
  const id = String(req.query.id || "");
  const result = await fetchDuskRosterData(session, id ? `/rosters/${id}` : "/rosters", {
    cursor: req.query.cursor || undefined,
  }).catch(() => ({ status: 503, data: null }));
  if (result.status === 403) return res.status(403).json({ error: "Rosters are for RD members." });
  if (result.status !== 200) return res.status(result.status).json({ error: "Dusk rosters are unavailable." });
  return res.status(200).json(result.data);
};
```

Synthetic responses: [FWA clans](examples/clans-fwa.json), [CWL clans](examples/clans-cwl.json), [clan members](examples/clan-members.json), [rosters](examples/rosters.json), [roster detail](examples/roster-detail.json). The [fixture server](README.md#optional-develop-offline-against-fixtures) serves them.

## Activation

Set `DUSK_API_ROSTER_ROLE_IDS` to the owner-approved role IDs (1–32, excluding `@everyone`) in an authorized activation, alongside a working member configuration, and deploy the ingress with the new allowlist. A bad value disables only the roster routes and logs `event=roster_access_disabled`. Removing the variable turns them off again. The clan directory needs no new setting: any current general key can read it once the new build and ingress are active.

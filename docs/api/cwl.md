# CWL rotations, rounds and participants

Phase 3 of the [Dusk REST API](README.md), tracked by [#2396](https://github.com/tonykslee/ClashCookies/issues/2396). The [OpenAPI contract](openapi.json) has every field. All responses are persisted Dusk data: a request never refreshes anything from Clash of Clans, generates a plan or writes to Dusk.

| Request | Returns |
| --- | --- |
| `GET /api/v1/cwl/clans/{tag}/rotation?day=1..7` | Active plan version of the current event: starters and substitutes by day. With `day`, only that planned day plus what was observed for it |
| `GET /api/v1/cwl/clans/{tag}/round` | Observed current round, attack usage, and the next day's preparation when the two overlap |
| `GET /api/v1/cwl/clans/{tag}/participants` | Observed season roster of the current event, including players who never signed up |

`{tag}` is the clan tag without `#`. For a clan list with participant counts use [`GET /api/v1/clans?type=cwl`](clans-and-rosters.md), then read one clan on demand.

## Season and event

Each response states the current `season` (UTC month) and the clan's `eventInstanceId` for it. A clan that is not registered for this season returns `404`. There is no historical query. Early in a month, before the clan's new event has been observed, `status` is `no_event`; Dusk never substitutes last month's event.

## Four different kinds of lineup

| Question | Field | Source |
| --- | --- | --- |
| Who is planned to play? | `rotation` → `days[].planned` | The active rotation plan |
| Who was seen playing? | `rotation?day=` → `observed`, `round` | Stored war lineups |
| Who signed up? | [`/rosters/{id}`](clans-and-rosters.md) | Discord roster signups |
| Who is in the clan in game? | [`/clans/{tag}/members`](clans-and-rosters.md) | Last persisted clan member sync |

Do not derive one from another. `assignment: "substitute"` means the player is in the plan but not scheduled that day.

## Status values

| `status` | Meaning |
| --- | --- |
| `no_event` | No current event for this season |
| `no_plan` | An event exists and it has no active plan (rotation only). Observations are still returned with `day` |
| `unknown` | An event exists but Dusk has no usable observation |
| `preparation`, `battle_day` | Phase of the stored current round |
| `ended` | The stored day 7 round has ended. An earlier gap with no current round is `unknown`, not ended |

## Attacks and missing data

- `attacksAvailable` is the total allowance for the war. `attacksRemaining` is what is left.
- `attacksRemaining` is a number only when the stored start and end times are both present and ordered, the observation was made between them, and the end has not passed. `0` means the attacks were used.
- A member allowance that disagrees with the round's stored attacks per member is dropped, and a missing or non-positive team size gives no totals.
- Preparation days have `null` attack fields. Completed days keep used and available counts and have no remaining count.
- `null` means Dusk has no evidence. Never show it as zero, missed or complete.
- Totals are `null` unless the stored lineup matches a positive team size and every entry has valid counts. `lineupComplete: false` marks a partial lineup.
- `freshness.status: "stale"` means the observation is six hours or older, or its phase has already passed. Show the stored values as of `observedAt`, and do not run a countdown from a stale or `null` time.
- `observedLineupDays: 0` means the player has not been seen in a lineup so far.

## Completed rounds: what is not proven

`freshness` dates the round header. `lineupFreshness` dates the lineup and attack counts. They match for the current round and for preparation snapshots, which the polling runtime writes together with their lineups. A mirrored (non-polling) database does not give that guarantee: the mirror sync reads each source table separately. For a completed round (`source: "completed_round"`, or `status: "ended"`), `lineupFreshness` is always `unknown`.

Dusk writes completed round headers and their members in separate transactions, and member rows keep no observation timestamp. A request can see a new header with the members stored by an earlier refresh. One consistent database snapshot does not prevent that. Treat completed lineups and counts as the last stored values, not as confirmed final results. Dusk cannot currently prove they are final.

Member rows stored for another season are left out, which makes the lineup partial or unobserved.

## Paging and errors

`participants` takes `limit` (default 50, max 100) and `cursor`. A cursor belongs to one clan and one event, so after a rollover it returns `400`; start again without it. `503` means Dusk could not answer: show CWL data as unavailable.

## What is never published

Discord user IDs and names, player links, weights, plan warnings, notes and metadata, excluded accounts and their reasons, channel or role IDs, and FWA sync timing.

## Who may read CWL data

The CWL routes use the [roster delegation](clans-and-rosters.md#who-may-read-rosters) (`scope: "rosters:read:member"`, member key, fresh membership check) with a **separate** role allowlist, `DUSK_API_CWL_ROLE_IDS`. Roster approval does not grant CWL access, and CWL approval does not grant roster access. The general service key is refused. The routes answer `404` until the operator sets the variable.

The approved audience sees every tracked CWL clan's plan, lineups and attack usage for the current season. Requests count against the member key's shared limit of 120 per minute, so read on demand.

## Vercel integration

Use the [member client](examples/rising-dawn-member-context.cjs) as `api/_lib/dusk-member.js`:

```js
const { fetchDuskCwlData } = require("./_lib/dusk-member");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const session = readSession(req); // The existing verified Discord session.
  if (!session) return res.status(401).json({ error: "Sign in first." });
  const resource = String(req.query.view || "round"); // rotation, round or participants
  const result = await fetchDuskCwlData(session, String(req.query.tag || ""), resource, {
    day: req.query.day || undefined,
    cursor: req.query.cursor || undefined,
  }).catch(() => ({ status: 503, data: null }));
  if (result.status === 403) return res.status(403).json({ error: "CWL data is for approved RD members." });
  if (result.status !== 200) return res.status(result.status).json({ error: "Dusk CWL data is unavailable." });
  return res.status(200).json(result.data);
};
```

Synthetic responses: [rotation](examples/cwl-rotation.json), [round](examples/cwl-round.json), [participants](examples/cwl-participants.json). The [fixture server](README.md#optional-develop-offline-against-fixtures) serves them.

## Activation

Set `DUSK_API_CWL_ROLE_IDS` to the owner-approved role IDs (1–32, excluding `@everyone`) in an authorized activation, alongside a working member configuration, and deploy the ingress with the new allowlist. A bad value disables only the CWL routes and logs `event=cwl_access_disabled`. Removing the variable turns them off again.

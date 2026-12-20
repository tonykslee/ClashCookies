# Rising Dawn member context

`GET https://api.duskhq.xyz/api/v1/members/me` is the protected self-context contract for [#2380](https://github.com/tonykslee/ClashCookies/issues/2380). Use the hosted URL after the owner activates the member route and provisions its credentials. The website needs Node.js 22 on Vercel and the existing Discord session code. The [copyable client](examples/rising-dawn-member-context.cjs), [OpenAPI contract](openapi.json) and [synthetic responses](examples/member-context.json) are available independently of activation.

## Identity and access

At Rising Dawn revision [bb52062d](https://github.com/DipsonAdhikari/risingdawn/tree/bb52062d09733781f6e06f828be12ab71318d85b), the Discord OAuth callback checks state and PKCE, exchanges the code, fetches Discord `/users/@me`, and sets an HttpOnly, HMAC-signed Discord session. It discards the Discord tokens. The Vercel function calls `readSession(req)` to verify the cookie signature and expiration and delegates only the resulting Discord ID. The separate password/staff cookie has no authority here. Keep the OAuth callback and cookie handling server-side and isolate `SESSION_SECRET` from preview deployments and the Dusk credentials.

Dusk trusts the authorized Vercel deployment to sign only its verified Discord session. Treat access to both member credentials or control of that deployment as authority to impersonate its subjects. A captured browser session retains the existing website session's lifetime. Logout clears that browser's cookie, and rotation of `SESSION_SECRET` invalidates issued cookies. The adapter mints a separate delegation for every Dusk request.

Send both `Authorization: Bearer <member key>` and `Dusk-Identity: <signed JWS>`. The member key is scoped to this route. The JWS uses compact serialization with the exact UTF-8 header `{"alg":"HS256","typ":"JWT"}`, unpadded base64url segments, and HMAC-SHA256 of `header.payload` using the signing secret as a UTF-8 string. The signed payload contains exactly these claims.

| Claim | Value |
| --- | --- |
| `iss` | `risingdawn-vercel` |
| `aud` | `dusk-api` |
| `scope` | `members:read:self` |
| `guild` | Dusk's configured RD `GUILD_ID` as a string |
| `sub` | The verified Discord session's user ID as a string |
| `iat`, `exp` | Integer Unix seconds, with a positive lifetime of at most 30 seconds. Dusk accepts issuance up to 5 seconds ahead and rejects at expiry. |
| `jti` | 16 random bytes encoded as unpadded base64url |

Use a new assertion on every request, including retries and continuation. Dusk rejects a reused nonce until expiry within the running process. Send a GET without a body, browser headers or cookies. The sole optional query parameter is `cursor`. Dusk derives the lookup from the signed subject and never reads a requested Discord ID or role from the browser. All application responses use `Cache-Control: no-store`. Avoid client-side storage, shared caches, or request/response logging for these paths.

For each valid request Dusk forces one targeted Discord member read for the configured guild. `discord.checkedAt` is the completion time of that membership read. Dusk intersects assigned roles with the operator's ID allowlist and gets their display names from the bot's gateway role registry. Role removal is reflected on the next successful read. Pending membership screening, a confirmed nonmember, or unavailable evidence yields zero roles. Use IDs only after a successful fresh server-side check for any future role policy. The owner still needs to approve the disclosure IDs and the mapping from RD roles to website capabilities. This slice leaves the existing staff panel policy in place.

Signed-in guests may read their own canonical links, including verified profiles, even when they have no RD membership. Guests receive no RD roles. The site's guest token signup remains available without Discord. Any future guild membership prerequisite for CWL participation requires an explicit policy decision.

## Response and failure behavior

| Evidence | Handling |
| --- | --- |
| `links.status: "available"` and empty accounts | No readable canonical links for this account |
| `links.status: "unavailable"` | Link source failed. Show an outage and retry. |
| `links.nextCursor` | On an available page, a cursor means more rows and null marks the end. Continue even if the current page returned no readable accounts. |
| `links.profilesStatus: "unavailable"` | Profile hydration failed. When link evidence was available, the accounts and trust fields remain usable with `profile: null`. |
| Profile fields missing | The read completed and the missing fields have no usable persisted evidence. `clan.status` distinguishes observed clanlessness from unknown. |
| `fresh`, `stale`, `unknown` | The six-hour cutoff applies only when the timestamp belongs to the selected field. Clan freshness uses the selected tracked FWA roster's `sourceSyncedAt`, or an authoritative live `PlayerCurrent` observation's `lastFetchedAt` when that live observation supplies the selected clan tag or confirms clanlessness. Fallback or mixed-field clan evidence without its own timestamp remains `unknown`. Weight retained during a roster refresh can also have an unknown date even when the value is available. |
| `weightFreshness.status: "withheld"` | The link is not in a trusted, non-revoked tier, so effective weight is omitted as a null value. |
| `401`, `429`, `503`, `504` | Authentication failed, caller limit reached, service unavailable, or deadline exceeded. Treat the context as unavailable. |

The clan `freshness` value now includes `observedAt` for supported authoritative live PlayerCurrent membership observations, including confirmed clanlessness. This is a response-semantics correction; the response shape, authorization, and OpenAPI schema are unchanged.

`ownershipVerified` requires Dusk's `PLAYER_API_TOKEN` verification, a recorded timestamp and the current subject as verifier; it remains the explicit signal for the website's ownership badge. `trustTier` and `verificationStatus` describe the stored link. Trusted and legacy links may include the same supported effective weight and freshness as verified links, while preserving `ownershipVerified: false`; untrusted links have weight withheld and revoked links are excluded. No link tier grants ownership proof. Effective weight uses Dusk's existing account-row rules, including unknown for missing or unsupported weight evidence. It is separate from the weight submitted for a website CWL signup. Escape names and other response strings as text when rendering.

Each request reads up to 20 link rows plus one lookahead, ordered by link creation time then stored player tag. Pass the returned cursor unchanged as `?cursor=<nextCursor>` on the next request. Dusk binds cursors to the subject and guild, and credential rotation can invalidate them. Invalid, altered or wrong-subject cursors return `400`. On a request failure, retry the same page with a new assertion. To start over, omit the cursor. Pagination follows the current link set, so changes during traversal can affect which links are seen. Absence from a partial traversal cannot establish ownership or its absence.

## Vercel adapter

Copy the [client](examples/rising-dawn-member-context.cjs) to the website as `api/_lib/dusk-member.js`. Set these server-side Vercel variables on the authorized deployment.

| Variable | Value |
| --- | --- |
| `DUSK_API_URL` | `https://api.duskhq.xyz/api/v1` |
| `DUSK_MEMBER_API_GUILD_ID` | Operator-provided RD guild snowflake |
| `DUSK_MEMBER_API_KEY` | Operator-provided member bearer credential |
| `DUSK_MEMBER_API_SIGNING_SECRET` | Operator-provided, independent signing secret |

### `GET /api/me`

Replace the GET branch when piloting the Dusk-backed view. This maps the profile fields used by the current CWL page and preserves its existing site registration read. Keep the GET branch ahead of the existing write handlers. Do not wire link/unlink controls in the Dusk-backed view until there's a canonical write path.

```js
// Add beside the existing imports in api/me.js.
const { fetchOwnMemberContext } = require("./_lib/dusk-member");

// Replace the GET branch in the existing no-store handler.
if (req.method === "GET") {
  if (!session) return res.status(200).json({ user: null, accounts: [] });
  const user = { id: session.id, username: session.displayName, handle: session.username };
  try {
    const requested = new URL(req.url, "https://site.invalid").searchParams.getAll("cursor");
    if (requested.length > 1 || requested[0] === "") {
      return res.status(400).json({ user, error: "Invalid member cursor." });
    }
    const { discord, links } = await fetchOwnMemberContext(session, { cursor: requested[0] });
    if (links.status !== "available") {
      return res.status(503).json({ user, error: "Linked accounts are temporarily unavailable." });
    }
    const tags = links.accounts.map(({ tag }) => `"${tag}"`).join(",");
    // Same site-owned CWL metadata read as the existing accountsFor helper.
    const registrations = tags
      ? await db(`registrations?player_tag=in.(${encodeURIComponent(tags)})&select=player_tag,weight,assigned_clan`)
      : [];
    const byTag = new Map(registrations.map((r) => [r.player_tag, r]));
    const clanNames = new Map((tags ? await clanList() : []).map((c) => [c.tag, c.name]));
    const accounts = links.accounts.map((account) => {
      const { tag, profile } = account;
      const r = byTag.get(tag);
      const observation = profile?.clan;
      const clan = observation?.tag ? { tag: observation.tag, name: observation.name } : null;
      return {
        ...account,
        name: profile?.name ?? tag,
        th: profile?.townHall ?? null,
        clan,
        source: "dusk",
        registered: Boolean(r),
        weight: r?.weight ?? null,
        assignedClan: r?.assigned_clan ? {
          tag: r.assigned_clan,
          name: clanNames.get(r.assigned_clan) ?? r.assigned_clan,
          joined: observation?.freshness.status === "fresh" ? clan?.tag === r.assigned_clan : null,
        } : null,
      };
    });
    return res.status(200).json({ user, accounts, membership: discord,
      profilesStatus: links.profilesStatus, nextCursor: links.nextCursor });
  } catch {
    return res.status(503).json({ user, error: "Linked accounts are temporarily unavailable." });
  }
}
```

Update `public/lazy-cwl.html` with the view change. Use a Load more control that calls `/api/me?cursor=` with the encoded cursor and appends accounts by tag. Keep the last successful page on an error and offer to reload from the first page if the cursor is no longer usable. Show a distinct outage for HTTP `503`, distinguish `joined: null` from a confirmed mismatch, and use `ownershipVerified` when offering Discord registration. Keep the in-game token choice visible.

### `GET /api/auth/session`

Keep the existing logout POST. Sign only after calling `readSession(req)` in the no-store handler. Keep the browser signed in during Dusk outages and return empty role evidence.

```js
// Add to api/auth/session.js.
const { fetchOwnMemberContext } = require("../_lib/dusk-member");

// Replace the GET branch.
if (req.method === "GET") {
  const session = readSession(req);
  if (!session) return res.status(200).json({ user: null });
  const user = { id: session.id, username: session.displayName, handle: session.username };
  const context = await fetchOwnMemberContext(session).catch(() => null);
  const membership = context?.discord ?? { status: "unavailable", checkedAt: null, roles: [] };
  return res.status(200).json({ user, membership });
}
```

Pages that need only the login state can keep the current session GET and consume membership from `/api/me` instead. Avoid fetching both for the same page load. Treat returned roles as display evidence. Leave privileged authorization on the server.

### `POST /api/register` ownership check

When an approved cutover switches the Discord signup path to Dusk, replace its `linkFor(session.id, tag)` check with the following. Keep normalizing the requested game tag on the server and keep the existing season, rules and signup write. The guest path still verifies the in-game API token directly.

```js
if (method === "discord") {
  const ownership = await checkOwnDuskAccount(session, tag);
  if (ownership.status === "unavailable") {
    return res.status(503).json({ error: "Discord ownership checks are temporarily unavailable. You can still verify with an in-game token." });
  }
  if (ownership.status === "unknown") {
    return res.status(409).json({ error: "This account could not be checked. Use an in-game token.", code: "ownership_unknown" });
  }
  if (ownership.status !== "verified") {
    return res.status(403).json({ error: "Use an in-game token to verify this account.", code: "ownership_unverified" });
  }
  ownershipVerifiedAt = ownership.verifiedAt;
  method = "discord_bot"; // Existing website Supabase signup enum.
}
```

Import `checkOwnDuskAccount` from `./_lib/dusk-member` in `api/register.js`. It stops on a matching link, an exhausted traversal, a source failure, or its four-page and six-second budget. When that budget prevents a decision, keep the in-game token path available and report ownership as unknown. A profile outage alone does not invalidate a successful trust read. Remove the old `link.verified_at || new Date().toISOString()` fallback for Dusk-backed signup and keep the existing signup-rule checks.

## Legacy coexistence and activation

Pilot Dusk reads as an explicit site mode with a clear legacy label wherever site-owned links are still shown. Keep existing site-only links and writes intact until a separately approved reconciliation and write cutover. Keep existing tracker link handling on its current integration until reviewed. On outage, show Dusk data as unavailable and preserve the guest token path. A fallback to the old union or staff allowlist would bypass Dusk's ownership or role evidence.

Before replacing the legacy workflow, reconcile inventories by normalized tag and Discord ID through an owner-approved process. Classify matching, website-only, Dusk-only, unverified and conflicting-owner cases. Resolve conflicts with fresh token proof or an approved admin workflow. Record the rollout and rollback decision before removing any legacy reads or changing website writes. Once cut over, retire the website's optional `BOT_LINKS_*` direct bot database integration. Dusk's canonical PlayerLink service is the shared authority.

The Dusk operator configures one consumer pair at a time. Generate two independent 32-byte random base64url values and set `DUSK_MEMBER_API_KEY` and `DUSK_MEMBER_API_SIGNING_SECRET` in the private runtime configuration. Set `GUILD_ID` to the existing RD server and `DUSK_MEMBER_API_ROLE_IDS` to the owner-approved comma-separated IDs (1–32, excluding `@everyone`). Keep production credentials out of the OpenAPI console, browser, test fixtures and preview deployments.

Coordinate rotation of both credentials in an approved runtime activation and update the authorized Vercel environment. The previous pair stops working after activation. To revoke this consumer immediately, the operator can stop the API ingress through the existing runbook. To disable only member context, remove its member settings in the next authorized activation while preserving the general content keys. Bot role or guild access removal independently clears approved-role evidence on the next member request.

Activation and validation of real Vercel, Discord and Dusk traffic are separate from this PR. Verify a consenting member and guest on the actual deployment after approval. Check no-store, general-key rejection and role removal without publishing private payloads or credentials.

# Archive history consumer candidate

Version 1.1.0, offline/tested adapter candidate. This is deliberately separate from `FwaAuditSheet.gs` and `fwaMobileRefresh_` because the current authoritative Apps Script project is not available and its v11 snapshot is not proof of the installed project.

## Accepted consumer contract

- Keep the existing FWAStats `WarMembers.json?warNo=1..3` refresh and CoC current-war fallback as-is. `fwaArchiveStartState(recentFwaStats, clanTag)` requires one exact selected own-clan tag and carries matching recent options separately and does not mutate their rows or caches.
- Every archive request uses `clanTag=<selected normalized own-clan tag>&limit=10`. The client does not impose a clan allowlist; Dusk retains its configured authorized-guild scope. A page containing a foreign clan row is rejected atomically before state changes. Switching clans clears cursor, loaded archive options, and selection.
- The selector initially offers up to ten combined choices. `fwaArchiveLoadOlder(state, transport)` raises the visible limit by ten per click, first revealing any already fetched candidates and then reading at most three pages to find more when needed. It reports only actual available choices when duplicates or empty pages prevent a full batch; buffered rows remain available even after the cursor ends. Hidden buffered choices cannot be selected or used for roster reads. There is no total history cutoff. Conflicting identities for one stable ID or unsortable chronology fail without replacing existing state.
- Dusk archive identity is a separate string `archiveWarId`, bound to own clan tag, opponent tag, and battle start. It is never converted to legacy FWAStats `warNo`. The combined default is up to ten options: up to three recent FWAStats/CoC options first, then archive options. An exact overlap is removed only when own clan, opponent, start, and end all match. If recent rows lack enough canonical facts, archive options are labeled `unverified-alternative` and excluded from the verified distinct count. Dated, exact nonmatching matchups can be labeled `verified-distinct`; opponent or warNo alone never proves overlap.
- Before roster access, select a currently offered archive identity in the current state. The adapter rejects stale/forged IDs, sequence facts, or clan tags before transport, then requests only `/api/v1/fwa/wars/{archiveWarId}/roster`, then checks returned archive ID, exact own-clan tag, opponent tag, battle start and end. It accepts `complete` only when size equals the unique validated player tag count. Dusk's `unavailable`, `incomplete`, and `ambiguous`, HTTP 401/404, foreign identity, malformed or incomplete responses become no-roster results. No current players, guessed attacks, mutable war number, or inferred roster is used.
- A newer matchup is not replaced by an older page row. Existing accepted rows retain precedence on exact duplicate IDs; identity conflict is a hard error. Selected identities are revalidated when used, so a stale option fails closed.

## Port and security boundary

`FwaArchiveHistory.gs` has no URL, key, OAuth, Script Property, cache, or live network implementation. It accepts a `readOnlyTransport` port with the narrow shape `{ get(path) -> { status, body } }`; a caller must decide how it obtains authorized read access. The fixtures implement this port in memory. Do not add a live transport or credential path until a separate owner-approved activation decision. No secret belongs in shared Apps Script source, Script Properties, sheet cells, test fixtures, or logs.

## Exact future binding seam

The available `tonykslee/FWA_Conflicts_Audit` main snapshot at `c1ada3d22018b6c03e72970045a03f53f29559a7` (read-only clone) has `fwaMobileRefresh_()` currently clears and rewrites `War Options!A2:H4`, caches the three FWAStats/CoC results through `fwaCacheWar_(warNo, result)`, and `fwaPopulateAuditSheet_()` resolves B8 back to that mutable `warNo` cache. Do not route archive choices through that cache or overwrite these functions. The safe future seam is an additive history view/control with a distinct choice kind and identity:

- FWAStats/CoC choice: existing `source`, clan, `warNo`, opponent, and current source behavior, left untouched.
- Dusk choice: `source='dusk-archive'`, exact `archiveWarId`, exact own/opponent tags, and start/end identity; roster call uses only this ID and validates the response before any future audit population.

Actual UI placement, how the authenticated port is supplied, and the verified installed-function integration remain unimplemented because the bound project and approved private transport are unavailable. Do not install this candidate into the live bound project from the old v11 snapshot. Owner-local activation must first reconcile the actual bound source against the FWA audit repo's current snapshot and use a private authorized transport; only then can the existing audit population seam be extended safely.

## Grounded Dusk contract

The current ClashCookies implementation is `src/services/api/fwaWarArchiveResource.ts`: `metadata()` projects exact war ID, clan/opponent, ISO battle times, result and nullable score; `buildFwaWarArchiveList()` returns `{apiVersion:'v1', wars, nextCursor}`; `buildFwaWarArchiveRoster()` returns `{apiVersion:'v1', war, roster}`. The list scope is authorized guild IDs on the server, and omitting `clanTag` lists all such sources. The roster implementation requires exact lookup/participation identity and one complete authorized guild copy; it does not union incomplete guilds. `docs/api/fwa-war-archive.md` and `docs/api/openapi.json` define the wire schema. Existing server tests are `tests/fwaWarArchive.api.test.ts`; they require Vitest dependencies that are not present in this isolated checkout.

## Narrow follow-up tickets to resolve before activation

1. **Reconcile bound Apps Script and install additive archive selector:** compare the owner-controlled bound project with the current `FWA_Conflicts_Audit` main snapshot, identify the live selector/population functions and safe UI region, then integrate this adapter without replacing v11 or changing the Issue Lists control. Test current FWAStats and current-war paths against a synthetic copied workbook.
2. **Approve private archive transport and owner-local credential handling:** independently choose a private reachable route and transient/owner-controlled auth mechanism; confirm authorized guild scope and egress. Keep the key out of source, Script Properties, workbook, URLs, logs, and repo. Add only the approved transport implementation and its dedicated failure tests.
3. **Verify exact historical roster population:** after ticket 1 and 2, test Dusk complete/unavailable/incomplete/ambiguous and unauthorized/foreign IDs against synthetic audit copies. Require stable archive identity provenance and never backfill from current players or warNo.

No ticket is filed here because the FWA audit repo is a separate owner-controlled project and these are proposed activation follow-ups, not permission to alter its tracker or live source.

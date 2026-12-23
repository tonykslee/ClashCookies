# FWA Audit Sheet integration patch

Version 1.1.0. Additive Apps Script patch for the FWA Conflicts Audit bound project. It does not edit a workbook, replace the installed project, write legacy `warNo` cache entries, or modify Dusk core.

## Per-audit issue adder

Run **FWA Audit Tools → Set up issue adder on this audit** on each recognized audit tab. The installer discovers the table from `Pos`, `Player Name`, `Player Tag`, `Issue 1`, and `Issue 8` headers (rows 1–200); it uses no fixed row number. It places a text entry at `AB2`, an Add Issue checkbox at `AC2`, and status at `AB3`, with labels in `AA1`, `AA2`, and `AA3`.

The control region is `AA1:AC3`. If the tab has only A:Z columns, setup appends three columns at the grid edge. If AA or AB already exists, the installer first checks the control rows for values, formulas, notes, validations, and merged cells. Any collision or hidden control column causes a safe refusal before writing the control. Existing grid cells, formulas, formatting, validation, and other script logic are preserved. Setup may be run separately on each audit tab.

Add a separate installable spreadsheet **On edit** trigger targeting `fwaAuditPatchOnEdit`; preserve every existing handler and trigger, including v11. The handler accepts only the `AC2` checkbox on a recognized audit tab. Under a document lock it confirms the checkbox is still checked, validates plain text, case/whitespace deduplicates against Issue Lists A2:A, and writes a new wording only in column A after the last nonempty entry. It then clears the control input, updates control status, and resets the checkbox. A replay after reset is a no-op. The input cell is set to plain-text format; the trigger also rejects any formula present in that cell, and formula prefixes (`=`, `+`, `-`, `@`) are rejected before Issue Lists writes. Lock contention resets the checkbox with a visible retry status. No player row or audit table cell is changed by issue submission.

The desktop menu prompt is a convenience over the same list-only operation. It also requires a recognized audit tab and writes only to Issue Lists.

## Dusk archived FWA wars

The adapter consumes the current repo’s list response from `GET /api/v1/fwa/wars?clanTag=&limit=&cursor=`. The current `metadata()` implementation in `src/services/api/fwaWarArchiveResource.ts` returns `apiVersion`, `wars`, and `nextCursor`; each war has string `warId`, `clan` and `opponent` tag/name, `battleStartedAt`, `endedAt`, nullable result, and nullable score fields. The adapter validates those fields, requests pages of ten, enforces the requested own-clan tag, sorts newest-first by end time with archive ID tie-break, and labels results `Dusk archived FWA war`. `fwaAuditGetLatestArchivedWars(clanTag)` is the consumer handoff; consumers must use exact `clanTag + warId` as identity.

The sheet adapter does **not** call `/api/v1/fwa/wars/{warId}/roster`. That current route returns `war` metadata and a roster with `complete` (size and players) or `unavailable`/`incomplete`/`ambiguous` (null size and players). The repo implementation validates exact war identity and complete authorized evidence before returning members; the existing `tests/fwaWarArchive.api.test.ts` covers complete and nonproof statuses, redaction, and stable paged listing. No roster, player, Town Hall, or position is inferred or fetched by this patch.

Both archive paths are private and are not exposed by current public HTTPS ingress. Before enabling refresh, an operator must provide an approved private HTTPS route reachable from Apps Script and a dedicated archive-read bearer key. The key is read only from Apps Script Script Properties; it is not placed in a cell, URL, source, or logs. Configure `DUSK_FWA_ARCHIVE_BASE_URL`, `DUSK_FWA_ARCHIVE_READ_KEY`, and `FWA_AUDIT_CLAN_TAGS` (comma-separated exact clan tags, up to 40). No live API call is included in tests.

## Install and synthetic dry run

1. In the authoritative bound Apps Script project, make a named versioned backup. Confirm the real bound project, actual `onOpen`/`onEdit`, and existing triggers. The project is not available in this repository checkout, so the patch must be integrated additively there after review.
2. Add `FwaAuditSheet.gs`. Preserve existing functions/triggers. Add one `onOpenFwaAuditPatch()` call inside the existing `onOpen`; do not add a second `onOpen` declaration.
3. Add the separate installable **On edit** trigger for `fwaAuditPatchOnEdit`. Do not replace or redirect v11. Run `fwaAuditInstallIssueControlForActiveAudit()` from the editor/menu on each synthetic audit tab.
4. Confirm controls appear at AA1:AC3 and the region’s preexisting contents, formulas, validation, notes, formatting, and the player table remain unchanged. Exercise a new issue, case/whitespace duplicate, blank/oversized/formula-prefixed text, lock contention, and replay of the checkbox event. Confirm only Issue Lists A2:A and the control/status cells changed; no player row changed.
5. Archive smoke test is pending approved private route/key. Do not try the public endpoint. With approved access, confirm exactly ten newest records per clan, matching clan tags, correct `warId` identity, and safe errors for non-200 or malformed responses.

## Tests

Synthetic patch tests make no sheet or API calls:

```sh
node --test integrations/fwa-audit-sheet/tests/patch.test.js
```

The current Dusk list/roster API contract also has repository tests in `tests/fwaWarArchive.api.test.ts`. The bound-project integration and synthetic-copy smoke test remain pending; this patch is not installed or production-verified.

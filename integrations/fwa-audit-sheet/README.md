# FWA Audit Sheet integration patch

Version 1.0.0; additive Apps Script files for the FWA Conflicts Audit bound project. This patch does not edit a workbook, replace the installed project, write old numeric `warNo` cache entries, or modify Dusk core.

## What it adds

- An `FWA Audit Tools` menu with a checkbox-driven `FWA Issue Input` sheet for mobile use and a desktop sidebar convenience. The checkbox workflow selects an audit tab and player position, then adds wording to the first empty Issue 1–8 cell. It discovers the table by the `Pos`, `Player Name`, `Player Tag`, `Issue 1`, and `Issue 8` headers (scans rows 1–200); it does not assume row 18/19 or old v10 row constants.
- A document lock around issue-list and cell updates. Input is trimmed, case/whitespace deduplicated against Issue Lists A2:A, and plain-text formula prefixes are rejected. New wording is appended after the last nonempty list entry, with a row appended only when necessary. Existing validation, style, and formulas remain untouched; `setValue` is used only on the selected empty issue cell and the new list cell.
- A Dusk archive client that reads bearer and base URL only from Apps Script Script Properties, validates v1 response identity and exact clan tags, and returns up to ten newest archive records for each configured tag. Each item is labeled `Dusk archived FWA war`; stable `warId` is its identity. `fwaAuditGetLatestArchivedWars(clanTag)` is the consumer handoff; cache entries expire after ten minutes and must be keyed by exact `clanTag + warId`. The functions do not mix archive IDs with FWAStats `warNo` or fabricate roster/TH/position data.

## Important API activation dependency

The repository API contract defines `GET /api/v1/fwa/wars?clanTag=&limit=&cursor=` with pages up to 50 and stable `warId`; use `limit=10` for the desired newest ten. However, this route is currently private and not exposed by the public HTTPS ingress. The Apps Script client must not be pointed at the public base expecting this route to work. Before enabling the archive refresh, an operator must provision an explicitly authorized private HTTPS route reachable from Apps Script and a dedicated archive-read bearer key. Do not put that key in cells, source, logs, URLs, or shared documents. If the approved transport cannot safely expose this route to Apps Script, leave the archive feature disabled; the issue adder works independently. This patch does not change ingress or API authorization.

## Install checklist (manual, additive, reviewed bound project only)

1. In the authoritative bound Apps Script project, make a named versioned project backup/copy. Confirm the actual project and current `onOpen`/`onEdit` functions with the owner; do not paste over those functions or replace the project with the old v10/v11 reference.
2. Add `FwaAuditSheet.gs` and `FwaAuditSidebar.html` from this directory. Keep existing `onOpen` and add exactly one call to `onOpenFwaAuditPatch()` inside it. Do not add a second `onOpen` declaration. Keep all existing edit handlers and triggers. Add a separate installable On edit trigger targeting `fwaAuditPatchOnEdit`; this bounded handler responds only to `FWA Issue Input!B5` and refreshes the position validation only when B2 changes. Do not redirect the v11 handler to this function.
3. Add a separate installable spreadsheet `On edit` trigger for `fwaAuditPatchOnEdit`; do not replace or rename the existing v11 mobile handler/trigger. Run `fwaAuditSetupIssueControls()` from the editor once on the synthetic copy. It creates a new `FWA Issue Input` tab and refuses to overwrite a tab with that name. The input tab's audit dropdown includes only tabs with recognized headers; position validation refreshes when the audit selection changes.
4. For archive use only, set Script Properties `DUSK_FWA_ARCHIVE_BASE_URL` (approved HTTPS origin/base, no trailing path needed), `DUSK_FWA_ARCHIVE_READ_KEY` (dedicated authorized secret), and `FWA_AUDIT_CLAN_TAGS` (comma-separated exact tags, optional leading `#`, at most 40). Restrict script editors to trusted audit operators. The properties are shared at script scope; do not use user-editable cells for credentials/config.
5. Save and authorize as a trusted editor. Inspect the diff in the Apps Script editor, especially existing onOpen and any existing function names, before save. This package's source is intentionally prefixed `fwaAudit` to minimize collision.
6. On a synthetic copy with the exact known header row and Issue Lists tab, run setup, select the audit tab and player position, enter wording, and check Add issue. Repeat with a whitespace/case variant; confirm one list entry, assignment to first empty Issue 1–8 cell, checkbox reset, and status. Try stale/invalid header, stale position, full row, merged first empty cell, occupied/formula cells, formula-prefixed input and competing click; confirm visible refusal and no unrelated cell changes. Also smoke-test the sidebar on desktop if used.
7. Only after private-route approval, request an archive refresh in a synthetic copy. Confirm up to ten wars per configured tag, newest-first, matching exact clan tags and distinct stable war IDs. Verify unavailable/401/429/malformed/mismatched responses show a safe failure, without exposing credentials or changing the existing FWAStats/CoC fallback.

## Dry-run and tests

No live sheet/API calls are made by the test suite. From repository root:

```sh
node --test integrations/fwa-audit-sheet/tests/patch.test.js
```

The test fixtures mock Apps Script services and synthetic archive responses. The Apps Script project still needs a manual synthetic-copy smoke test after an authorized owner installs the additive patch. This repository artifact is not installed or production-verified.

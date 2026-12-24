# Base-building contest: live pilot, screenshot plan and retention

Tracking issue: [#2567](https://github.com/tonykslee/ClashCookies/issues/2567).

**Status:** not run on live Discord. The pilot uses the **existing production Dusk bot** in the opted-in test server
`1474194205109780703`. Do not start a second production runtime. Deploying, changing production settings and running
the pilot each need the owner's authorization; this runbook grants none. Nothing here awards Duskits, roles or prizes,
or announces an event.

## Keep automated tests away from production

Automated tests use only disposable PostgreSQL and a synthetic Discord:
`tests/baseContest*.postgres.test.ts`, run by `scripts/verify-postgres-suites.sh` against a throwaway server it
identifies before writing. Never give a test variable or that script a production address.

**Never run `prisma db push` against production.** Production schema changes go only through the release's migrations
([deployment](../deployment.md)).

## Readiness checklist

Tick each line before starting. The approvals are separate, and none is given by this runbook.

- [ ] **Release.** The production commit includes [#2648](https://github.com/tonykslee/ClashCookies/issues/2648) (setup
      checks, lifting the entrant role) and `0b7a5e8` (export warnings, `/base-contest feature`). `ba05700e`, reported
      deployed on 2026-12-23, contains both. Confirm the live commit on the host before the pilot.
- [ ] **Migrations.** The three `base_contest` migrations are applied by that deployment.
- [ ] **Settings.** The owner approved the two environment entries below, and an activation applied them.
- [ ] **Commands.** In the test server, `/base-contest` lists `feature` and `/permission` is offered.
- [ ] **Server and accounts.** Forum, results channel, roles and four accounts are ready (see below).
- [ ] **Files.** Six different TH11+ layout links that are yours to use, and six screenshots under 1 MB each, so the
      export fits one page. Have a seventh of each for the refusal steps.
- [ ] **Time.** One person can stay through the deadline and the voting close (a bit over an hour with the times below).

## Before the pilot

1. The release and migration lines above are met. Merging to `dev` does neither.
2. The owner approves two entries in the production runtime's environment file. **A restart does not apply them.** A
   committed-runtime restart refuses an edited file; only the activation of a new `main` SHA applies it. Edit the file
   before starting the launcher, keep a private recovery copy, and do not touch it otherwise (same rules as
   [the API ingress activation](dusk-api-https-ingress.md#activation)). If the SHA you want is already live, the change
   needs a new promotion.

   | Setting | Value |
   | --- | --- |
   | `DISCORD_TEST_COMMAND_GUILD_IDS` | **add** `1474194205109780703`; keep any ids already listed |
   | `BASE_CONTEST_TEST_GUILD_ID` | `1474194205109780703` |

   Leave `GUILD_ID` unchanged. An opted-in test server receives the whole pilot command set: `/help`, `/announce`,
   `/dusk`, `/base-contest` and `/permission`. Contests run only in servers listed in `BASE_CONTEST_TEST_GUILD_ID`.
3. The test server is not banned by the platform guild policy.

Pilot contests, entries, votes and the judge permission are **stored in the production database** and are included in
backups. There is no delete command; do not remove rows by hand. Use a clearly synthetic contest name and layouts.

**To stop quickly:** in that server, open Server Settings → Integrations → Dusk → `/base-contest` and deny everyone.
This needs no deployment. It does not stop administrators or ballot menus already open; to close a ballot early, an
administrator runs `voting` with a `closes` time a minute ahead. Removing the id from `BASE_CONTEST_TEST_GUILD_ID` takes
effect only at the next activation. Do not edit the file and restart. Stored data and forum posts remain.

## Test server preparation

- **Forum:** the bot has View Channel, Send Messages (create posts), Send Messages in Posts, Attach Files and Read
  Message History. "Require people to select tags when posting" is off. `setup` checks all of these. Manage Threads is
  optional: it only lets the bot delete a duplicate post after a rare race.
- **Results channel** (text or announcement): View Channel, Send Messages, Read Message History.
- **Accounts:** **A** administrator; **E1**, **E2** entrants; **V** voter and judge, with no entry.
- **Roles:** `entrant` (E1, E2), `voter` (A, E1, E2, V), `judge` (V).
- Use one contest name. A typo in `setup` creates a second contest, and `contest:` is then needed everywhere.

Times accept Discord timestamps (`<t:EPOCH>`). Suggested: deadline 30 minutes ahead, voting closes 30 minutes later.
If the bot has the Administrator permission, channel denials do not apply to it, so steps 4 and 19 cannot show a refusal:
mark them not testable. Record pass or fail and the deployed commit SHA. All commands below are `/base-contest …` except `/permission`.

## Setup and gates

| # | Action | Expected |
| --- | --- | --- |
| 1 | Only if the flag is not set yet: A runs `setup` | "not enabled", or no command |
| 2 | E1 runs `setup` | Refused: no permission |
| 3 | Add a temporary forum tag, turn "Require tags" on; A runs `setup` | Says to turn it off; nothing created. Turn it off |
| 4 | Deny the bot Send Messages in Posts; A runs `setup` | Names that permission. Restore it |
| 5 | A: `setup name:Pilot forum:… deadline:… eligible-role:@entrant` | Created, cap 3 |
| 6 | A: repeat with `eligible-role:@everyone`, then `eligible-role:@entrant` | "all members eligible", then restricted again |
| 7 | A: `/permission add command:base-contest:audit role:@judge` | Saved |
| 8 | A: `voting closes:… votes-per-member:3 voter-role:@voter` | Opens at the deadline |

## Submissions (before the deadline)

| # | Action | Expected |
| --- | --- | --- |
| 9 | E1 submits three bases, then E2 three | Entries #1–3 (E1) and #4–6 (E2), one forum post each |
| 10 | E1 submits a fourth | Cap refusal |
| 11 | E1 submits #1's link again | "Already entered", no second post |
| 12 | E2 submits #1's link; V submits any base | "already entered"; "not eligible" |
| 13 | Archive #1's post; E1 `edit entry:1 title:… image:…` | Post reopens with the new title and image |
| 14 | E2 `edit entry:1` | "no entry with that number" |
| 15 | E1 `mine`; V `vote` | E1's three entries; "Voting opens …" |
| 15a | A `export` | Six images, `manifest-1.json`, and "Submissions are still open, so this is not a final copy" |
| 15b | E1 runs `feature entry:1 type:BASIC`; then A runs it | Refused: administrators only. Then "Publish this contest's results before featuring an entry" |

A failed forum post saves nothing but can leave a gap in entry numbers. If so, map the numbers in the tables below.

## Deadline and voting

After the deadline, E1's `edit` and `submit` are refused. Then each account runs `vote` and ticks:

| Voter | Ticks |
| --- | --- |
| V | 1, 4, 2 |
| A | 1, 4, 3 |
| E1 (own entries not listed) | 4, 5, 6 |
| E2 (own entries not listed) | 1, 2, 3 |

- Totals will be #1=3, #4=3, #2=2, #3=2, #5=1, #6=1.
- A ballot shows no totals. A fourth tick is refused. Unticking and re-ticking works, as does **Refresh**.
- While voting is open, `results` shows participation only and `publish channel:#results` is refused.
- Keep one ballot open past the close: using it then changes nothing.

## Judging (after voting closes)

V runs `audit action:add entry:N rule:… explanation:…` once per error, then `audit action:complete entry:N errors:K`.

| Entry | 1 | 2 | 3 | 4 | 5 | 6 |
| --- | --- | --- | --- | --- | --- | --- |
| Errors | 0 | 1 | 4 | 0 | 2 | 3 |
| Adjusted score | 3 | 1.5 | disqualified | 3 | 0.5 | 0.25 |

- Before the audits are done, A's `publish channel:#results` lists the unaudited entries and shows no button.
- A wrong `errors:` count is refused. E1's `audit` and V's `publish` are refused.

## Tie-break, publish and export

| # | Action | Expected |
| --- | --- | --- |
| 16 | A `publish channel:#results` | Tie listed: #1, #4 |
| 17 | A `tiebreak order:4`, then `order:4,1` | First refused, second saved |
| 18 | A `publish` | Private preview: #4, #1, #2, with standings |
| 19 | Deny Send Messages in #results; click **Publish results** | Names the permission, posts nothing. Restore it |
| 20 | A `publish`; double-click **Publish results** | Exactly one message, no pings |
| 21 | A `publish`; V `audit action:add …` | "already published"; audits are final |
| 22 | A `export` | "Export page 1/1 · 6 published entries", no warnings, no vote data; the manifest lists 1–6 in `publishedSequences` |
| 23 | Delete #6's post; `export` again | #6 reported unavailable |
| 24 | Delete the results message; A `publish` | Not posted again |
| 25 | A `feature entry:4 type:BASIC` | Private `/fwa layout` command and whether that slot is empty or would be replaced. **Do not run it** |
| 26 | A `feature entry:3 type:BASIC` | Refused: disqualified |

**Do not run the command from step 25.** The `/fwa layout` list is shared by every server, so a synthetic pilot layout
would replace a real one. `feature` itself changes nothing.

The export warnings for a withdrawn, unposted or out-of-date entry need a failed Discord write, which this pilot does not
force. Automated tests cover them.

Confirm that no Duskits or roles changed.

## Failure recovery

| Symptom | Action |
| --- | --- |
| "Nothing was saved" on submit | Check the forum permissions and tags; submit again |
| "not posted yet" or "being published" | Submit the identical title, link and image again |
| "saved but … thread" on edit | Run the same edit again |
| "Voting is on hold" | The entrant retries; after the deadline A runs `resolve entry:N action:retry` or `withdraw` |
| Publish "unconfirmed" | Check the channel. Posted: `reconcile action:adopt message:<link>`. Not posted: `reconcile action:discard`, then `confirm:True` |

Do not force an unconfirmed post by stopping or disconnecting the production bot. The automated lifecycle test covers
that path.

## Screenshot plan

Capture from the pilot server only. Crop member names and anything outside the contest.

| # | Capture | Expected in the image |
| --- | --- | --- |
| 1 | `setup` confirmation, and the required-tag refusal (steps 3 and 5) | Forum, cap, eligibility, lock time |
| 2 | One forum entry, before and after the edit (step 13) | Screenshot, layout link, entry number |
| 3 | A private ballot with ticks | Votes used, no totals |
| 4 | One entry's audit view | Findings and error count |
| 5 | The tie listing and the publish preview | Private standings, **Publish results** |
| 6 | The published results message | Places and adjusted points |
| 7 | The export reply at step 15a | Files and the "still open" warning |
| 8 | The export reply after step 23 | Files and the "unavailable" warning |
| 9 | The feature reply at step 25 | The command, the slot note, "Nothing was changed" |

Tick as captured: [ ] 1 [ ] 2 [ ] 3 [ ] 4 [ ] 5 [ ] 6 [ ] 7 [ ] 8 [ ] 9

## Real contest (January 2027)

The same code runs the real contest. Run the pilot first.

**Server.** `BASE_CONTEST_TEST_GUILD_ID` is the only switch, despite its name. It takes up to five comma-separated ids.
For the primary server, list `GUILD_ID` there; its commands are already registered, so it needs no
`DISCORD_TEST_COMMAND_GUILD_IDS` entry. Listing the test and contest servers in one edit avoids a second promotion.
Until an administrator runs `setup`, members are told there is no contest.

**Owner decisions before `setup`:**

- [ ] Server, contest name, forum, results channel, submission deadline and voting close.
- [ ] Entrant role and voter role (or everyone), entries per member (default 3), votes per member (default 3).
- [ ] Judges, with `/permission add command:base-contest:audit role:<judge role>`. Judges cannot audit their own entry,
      so name at least two if any judge enters.
- [ ] The written rules members see, and what counts as one error. Four or more errors disqualify.
- [ ] Announced places (default 3, up to 10) and how an organizer breaks a tie that score and errors leave.
- [ ] Prizes: whether there are any, what, for which places, who hands them out and by when. The bot awards nothing.
      Announce them before submissions open.
- [ ] How long to keep entry screenshots and forum posts, and who holds the export.

**Forum:** members need View Channel and Send Messages in Posts. Deny them Create Posts so only entries appear.
Entries are visible to members from the moment they are submitted.

**Run order:** `setup`, `voting`, `/permission add`, announce by hand, submissions, then `results` right after the
deadline (voting stays on hold while any entry is listed; use `resolve`), voting, `audit`, `tiebreak`, `publish`,
`export`, prizes by hand. With more than one contest in the server, pass `contest:` after voting closes.

## Data cleanup

There is no delete command. Contest, entry, vote and audit rows stay in the production database and its backups; do not
remove them by hand. A new contest name keeps pilot data apart from the real one.

1. `export` every page and check the files (see below).
2. Delete the pilot forum posts and, if wanted, the pilot results message. Neither is posted again.
3. Remove the temporary roles and accounts, and `/permission remove command:base-contest:audit role:<judge role>`.
4. Drop the pilot server's id from the environment file at the next activation.

## Screenshot retention

The only copy of an entry screenshot is the attachment on the bot's forum post. PostgreSQL holds its filename, size and
SHA-256, not the file, so a database backup cannot restore an image. Deleting the post, the thread or the forum loses it.
The bot stores no files in the database or on the host: with up to 10 MiB per entry and no limit on entrants, that would
grow backups without a bound.

1. After submissions close and no entry is unresolved, run `/base-contest export`, then `page:2` and so on.
2. Download every file, including each `manifest-<page>.json`, and keep them together somewhere the organizers control.
   The reply is private and temporary.
3. Read the warnings: `unavailable` means the post or attachment is gone; `changed` means the file no longer matches
   the accepted upload. The reply also warns when submissions are still open, when an entry is left out (withdrawn or not
   posted) and when a forum post is out of date. Check the manifests' `publishedSequences` against the files you hold to
   spot a missing page.
4. Delete forum posts only after checking the files. Archiving keeps the image; deleting does not.

Restoring a lost image is manual: the organizer posts the saved file. The manifest names members by Discord id, so treat
the files as private.

# Dusk weekly quest evidence assessment

> **Scope:** repository trace only, 2026-12-22 (#2606). No production data was read, so capture coverage is unmeasured.

The quest framework (`DuskQuestService`) picks one quest per member per week, pseudo-randomly and repeatably, from the eligible pool, and pays it at most once. A quest joins the pool only when persisted evidence proves who did what, and when.

| Candidate | Stored evidence | Verdict | Missing before it can pay |
| --- | --- | --- | --- |
| Three compliant FWA wars | `ClanWarParticipation`, `ClanWarHistory.syncNumber`, completed `WarPlanComplianceEvaluation`, token-proven ownership | **Eligible** (in the pool) | — |
| Donations / received | `FwaClanMemberCurrent.donated` / `received` hold only the current season counter and are overwritten; `PlayerActivity.lastDonationAt` is a change timestamp with no amount | **Not eligible** | Retained weekly baseline and end observations per account, season-reset and clan-move handling, and a rule against reciprocal farming between a member's own accounts |
| Solo district / Capital Peak clear | Final `RaidDistrictHitHistory` (one attacker, stored hits equal the district attack count, destroyed) and that account's final `RaidMemberWeekendRecord` | **Eligible** (in the pool, 2 and 3 hits) | — |
| Capital Gold looted | `RaidMemberWeekendRecord.capitalResourcesLooted` with `evidenceFinal`, per account | **Eligible** (in the pool, 20,000) | Gold *contributed* is only a current profile total, so it stays out |
| Useful Dusk activity | `TelemetryUserCommandAggregate` counts command invocations | **Not eligible** | Invocation counts are trivially spammable and do not show that anything useful happened. Needs a specific durable outcome to reward |

Raid records are made final by the post-weekend capture (`RaidFinalCaptureService`), which works without anyone opening `/raids`. An incomplete payload stays partial and pays nothing. Its completeness rules have not been checked against a live payload, so confirm `[raid-final-capture]` reports captures before relying on raid quests.

A raid clan authorized to several servers (`RAID_CLAN_GUILDS`), or an account's clan weekend also stored under another server (for example after a reassignment), cannot be attributed to one server. It earns and grants quest eligibility in none of them.

## Weekly assignment

`DuskQuestAssignment` stores one quest and threshold per server, identity and week. Active production picks at the start of the week for verified members seen in a war or raid in the last 31 days, and otherwise on first need. Raid quests need verified ownership and a final, attended record in one of the four weekends before the latest one, so the pick does not depend on when in the week it is made. War is the only quest without raid history.

## Base swaps

No stored or API data shows which base is active in game. The owner agreed (2026-12-22) that a leader's `/fwa base-swap` announcement is the evidence for **proactive** swaps: the first fully posted announcement for a war whose roster is complete. An account on that roster, but not on its list, had already swapped. It is credited automatically after the war (`DuskBaseSwapEvidence`).

### Enabling it

`DUSK_EARNING_GUILDS` alone never pays this reward or stores its evidence. It also needs `DUSK_PROACTIVE_SWAP_GUILDS=<guildId>=<ISO start with timezone>` (default off). The start must be **at or after deployment**, taken as the time `prisma migrate deploy` applied `20261222000000_add_fwa_base_swap_publication`. An earlier start, or an unknown deployment time, keeps this reward off with a warning; war, rep-work and quest earnings are unaffected. Set the start no earlier than the moment the variable is set, because capture runs only while it is configured.

### Known evidence-loss gap

Capture never delays or fails `/fwa base-swap`: it is not awaited, so a lost write is possible.

- A lost write for a fully posted announcement is detected through its rep-work event or tracked post, and the war is withheld.
- A lost write **and** a send that only partly delivered (one of two split posts) leaves no record at all. A later complete announcement would then pay accounts that had already been named.
- The same applies to partial posts sent while the gate was not configured (a start set in the past, or a rollback to an earlier image and redeploy): the recorded deployment time does not move. After a rollback, set a new start at or after the redeploy.

Nothing is clawed back automatically; use `/dusk-admin reverse`.

Nothing is paid when:

- the roster does not cover every war position, or the war identity could not be verified at posting time;
- the announcement was not confirmed as fully posted (a failed or partly sent attempt still excludes everyone it named);
- an earlier post for that war was not recorded, or the trail cannot show there was none: the evidence post itself must have its rep-work event, and no unrecorded rep-work event or tracked post for that war (or with an unidentified war) may come before it. Rep-work events do not expire with the tracked row;
- the war's prep day began before the later of the earning and proactive start times, so capture was not necessarily on;
- the list for the war type is empty or ambiguous: an FWA war needs `war-bases` and no `fwa-bases`, a BL war the reverse, and mismatch wars never qualify;
- any of the member's accounts is listed (including under base errors) in that or an earlier announcement in the same sync;
- the account lacks token-proven ownership or recorded war participation.

CWL announcements are not evidence.

**Reactive swaps (+2) are disabled.** An acknowledgement reaction does not show that the base changed, and no automatic source does. A later announcement that drops a member is not treated as proof: leaders may post follow-ups that list only some accounts. Enabling this path needs an agreed automatic signal, such as an explicit full recheck of the earlier list.

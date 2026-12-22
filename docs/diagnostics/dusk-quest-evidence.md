# Dusk weekly quest evidence assessment

> **Scope:** repository trace only, 2026-12-22 (#2606). No production data was read, so capture coverage is unmeasured.

The quest framework (`DuskQuestService`) picks one quest per member per week, pseudo-randomly and repeatably, from the eligible pool, and pays it at most once. A quest joins the pool only when persisted evidence proves who did what, and when.

| Candidate | Stored evidence | Verdict | Missing before it can pay |
| --- | --- | --- | --- |
| Three compliant FWA wars | `ClanWarParticipation`, `ClanWarHistory.syncNumber`, completed `WarPlanComplianceEvaluation`, token-proven ownership | **Eligible** (in the pool) | — |
| Donations / received | `FwaClanMemberCurrent.donated` / `received` hold only the current season counter and are overwritten; `PlayerActivity.lastDonationAt` is a change timestamp with no amount | **Not eligible** | Retained weekly baseline and end observations per account, season-reset and clan-move handling, and a rule against reciprocal farming between a member's own accounts |
| Raid efficiency | `RaidMemberWeekendRecord.attacksUsed` / `attackLimit` with `evidenceFinal`; `RaidDistrictHitHistory` | **Not yet eligible** | Records are written when the raid dashboard loads a clan, so an ended weekend may never be captured as final. Needs guaranteed final capture and an agreed definition of "efficient" |
| Capital Gold | `RaidMemberWeekendRecord.capitalResourcesLooted` with `evidenceFinal` | **Not yet eligible** (closest candidate) | Guaranteed final capture, an agreed threshold and token-proven attribution over the whole weekend. Gold *looted* is stored; gold *contributed* is only a current profile total |
| Useful Dusk activity | `TelemetryUserCommandAggregate` counts command invocations | **Not eligible** | Invocation counts are trivially spammable and do not show that anything useful happened. Needs a specific durable outcome to reward |

## Base swaps

No stored or API data shows which base is active in game. The owner agreed (2026-12-22) that a leader's `/fwa base-swap` announcement is the evidence for **proactive** swaps: the first fully posted announcement for a war whose roster is complete. An account on that roster, but not on its list, had already swapped. It is credited automatically after the war (`DuskBaseSwapEvidence`).

Nothing is paid when:

- the roster does not cover every war position, or the war identity could not be verified at posting time;
- the announcement was not confirmed as fully posted (a failed or partly sent attempt still excludes everyone it named);
- an earlier post for that war was not recorded, or the trail cannot show there was none: the evidence post itself must have its rep-work event, and no unrecorded rep-work event or tracked post for that war (or with an unidentified war) may come before it. Rep-work events do not expire with the tracked row;
- the war's prep day began before the server's earning start, so capture was not necessarily on;
- the list for the war type is empty or ambiguous: an FWA war needs `war-bases` and no `fwa-bases`, a BL war the reverse, and mismatch wars never qualify;
- any of the member's accounts is listed (including under base errors) in that or an earlier announcement in the same sync;
- the account lacks token-proven ownership or recorded war participation.

CWL announcements are not evidence.

**Reactive swaps (+2) are disabled.** An acknowledgement reaction does not show that the base changed, and no automatic source does. A later announcement that drops a member is not treated as proof: leaders may post follow-ups that list only some accounts. Enabling this path needs an agreed automatic signal, such as an explicit full recheck of the earlier list.

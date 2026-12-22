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

No stored data shows which base is active in game, before or after a prompt. A reaction on a swap post proves only the reaction. Swap rewards therefore require `/dusk-admin verify-swap`, where an administrator attests the in-game base and Dusk enforces what it can: token-proven ownership, war participation, whether the member was named in a swap post, and their acknowledgement for reactive swaps. The verifier is stored on the ledger entry.

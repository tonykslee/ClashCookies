# Dusk earning launch preflight

This is a read-only preflight for an operator. It does not enable earning, quests, or evidence capture. An owner must approve
any environment change and runtime restart. Do not use copied production data in rehearsal; the PostgreSQL suite uses only
disposable synthetic fixtures.

## Before enabling a guild

1. Confirm the exact running revision from the deployment/runtime and confirm it contains the intended earning code. The
   repository reference `f55634b6e3564acff8b7ee183579ba6b59220c40` is current dev, not proof of what production runs.
2. In the actual production database, verify the relevant Prisma migrations are complete, have no rollback or unfinished
   attempt, and match the deployed revision:
   - `20261223030000_add_dusk_follow_up_and_contribution_evidence` enables contribution observation storage. Its committed
     SQL SHA-256 at the reviewed dev and supplied production source is
     `a48d1b0f9a67b846d8155b8f9ad3ebec9eaa44149c85719ac54e96b8cc62f88f`.
   - `20261222000000_add_fwa_base_swap_publication` enables proactive-swap publication capture. Record its successful
     `_prisma_migrations.finished_at`; proactive credit fails closed if this time is unavailable.
   A source commit or a rehearsal fixture does not establish that either migration ran in the live database.
3. Confirm there is one intended active production poller, `POLLING_MODE=active`, and the resolved runtime environment is
   `prod`. Mirror, staging, dev, unknown, and duplicate runtimes must not be used to launch earning.
4. Review the exact guild IDs and zoned UTC start instants with the owner. `DUSK_EARNING_GUILDS` requires
   `guildId=YYYY-MM-DDTHH:mm:ssZ` (an explicit timezone is required). It applies to earnings, quest credit, and contribution
   observation. The start instant is a no-back-pay boundary.
5. Treat proactive swaps as a separate opt-in. Keep `DUSK_PROACTIVE_SWAP_GUILDS` unset until the owner approves it and its
   per-guild start is no earlier than both the earning start and the successful base-swap capture migration's
   `finished_at`. The complete, first-announcement evidence rules still apply; missing or ambiguous evidence withholds credit.
6. Tony approved these existing thresholds provisionally for beta: 3 compliant wars; 20,000 Capital Gold looted by one
   account in one finalized raid weekend; solo a district in 2 hits or fewer; solo Capital Peak in 3 hits or fewer; 500 net
   donated troop space; and 20,000 Capital Gold contributed by one account. Verify `DUSK_QUEST_THRESHOLDS` is unset or
   matches those values exactly; it is global across servers. There is no separate quest gate, so `DUSK_EARNING_GUILDS` also
   permits weekly quest credit. Each assigned quest pays +8 once per member/guild/UTC week, within the existing caps. Monitor
   outcomes and tune after the pilot through the normal policy process; do not change thresholds as part of this launch.
7. Confirm policy provenance is compatible with `earning-v1` (rates +4 FWA war, +2 verified rep action, +8 proactive swap,
   +8 weekly quest; routine weekly cap 30 and rep-work cap 20). A policy-definition mismatch fails closed. This threshold
   approval does not activate a flag, authorize issuance, or permit backpay. Do not create or edit policy rows manually.
8. For the live operator switch, include only the pre-authorized primary RD guild in both `GUILD_ID` and
   `DUSK_EARNING_RUNTIME_CONTROL_GUILDS`; keep its `DUSK_EARNING_GUILDS` entry at the owner-approved explicit UTC boundary.
   The durable control row is missing by default, so code deployment alone cannot enable a controlled guild. Do not add
   another guild to either list without separate owner authorization. The separate proactive gate remains independent.

## Runtime switch after code deployment

This switch is available only after the operator-control code is deployed to the active production runtime. It changes
the durable `BotSetting` for the pre-authorized primary guild; it does not change environment configuration, restart the
bot, or write the ledger. A controlled guild with a missing or unreadable state stays disabled. Guilds not listed in
`DUSK_EARNING_RUNTIME_CONTROL_GUILDS` retain the prior environment-only behavior.

```sh
docker exec clashcookies-app node dist/scripts/duskEarning.js status --guild <RD_GUILD_ID>
docker exec clashcookies-app node dist/scripts/duskEarning.js activate --guild <RD_GUILD_ID> --actor <operator-name> --reason "owner-approved launch" --confirm
```

`activate` takes effect no earlier than both the configured UTC start and the command time. For a midnight Pacific launch
on Dec 25, 2026, the configured boundary is `2026-12-25T08:00:00Z`; run `activate` at the approved launch moment after the
release gates are met. Check `status` for `enabled: true` and the expected effective start. The CLI uses the production
container's existing environment; it cannot override active-mode or production-runtime checks. Run it only through the
production host's authorized operator access; `--actor` is an audit label, not authentication.

To stop new earning and earning-evidence capture without a deployment or restart:

```sh
docker exec clashcookies-app node dist/scripts/duskEarning.js hold --guild <RD_GUILD_ID> --actor <operator-name> --reason "launch paused" --confirm
docker exec clashcookies-app node dist/scripts/duskEarning.js status --guild <RD_GUILD_ID>
```

The hold waits for transactions that already passed the shared admission lock; those in-flight writes may finish before
the hold returns. Later credit and capture attempts are rejected. This is not a maintenance database fence. Existing
ledger rows remain. After review, `resume` starts a new effective boundary at the later of the configured UTC start and
resume time; activity observed during the held interval, and eligible pre-hold activity still pending at resume, is
intentionally withheld rather than replayed. The existing ledger remains untouched.

```sh
docker exec clashcookies-app node dist/scripts/duskEarning.js resume --guild <RD_GUILD_ID> --actor <operator-name> --reason "owner-approved resume" --confirm
```

Rollback is the `hold` command above. Removing the runtime-control allowlist is not a rollback for a controlled guild,
because it restores the legacy environment-only path; keep that list in place and hold the durable row instead. To return
to legacy mode, first hold and verify the control, then perform a separately reviewed release that removes the guild from
the control list and leaves its earning environment entry off.

## Expected first credit timing

The earning scheduler runs hourly and once at startup. A qualifying +2 rep action can therefore appear on the next run.
FWA-war +4 and proactive-swap +8 evidence is evaluated only after a 24-hour settling period, then on the next scheduler run.
Proactive swap additionally requires the separate gate and complete qualifying publication evidence.

A weekly quest is assigned once per guild/member/UTC week, so an eligible +8 is not guaranteed for every member. A compliant-war
quest needs three compliant wars in its assigned week. A net-donation quest is withheld until that UTC week closes. Contribution
quests require a prior eligible week of captured observations to enter the assignment pool; starting capture during a week
cannot backfill that week. Capital contribution can pay after its threshold is met in an eligible assigned week. These are
code-path timings, not guarantees of live activity or payout.

## After owner approval

The operator should record the approved revision, migration rows/checksums/timestamps, runtime mode, guild IDs, start instants,
threshold decision, and policy version before applying settings. After restart, verify the effective environment and scheduler
health from the normal runtime observability, then inspect only live evidence and ledger entries through approved read-only
access. Missing, stale, duplicate, cross-guild, or unverified-owner evidence should remain uncredited. Do not infer success from
a synthetic fixture or dashboard alone.

For a runtime-controlled guild, use the operator `hold` command above. Legacy env-only guilds still require removing the
affected guild from `DUSK_EARNING_GUILDS` and restarting through the approved process. Existing ledger entries remain. A
later restart in legacy mode needs a newly reviewed start instant to avoid crediting activity from a gap.

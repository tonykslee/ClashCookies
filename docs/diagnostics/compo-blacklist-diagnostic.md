# Blacklist evidence diagnostic (read-only)

Companion to the [blacklist intelligence assessment](compo-blacklist-targeting.md). Date: 2026-12-10.

Status: **prepared and tested locally; not run against production.** The owner runs it; Claude must not. The SQL lives in [`ops/diagnostics/compo-blacklist-evidence.sql`](../../ops/diagnostics/compo-blacklist-evidence.sql).

## What it answers

| Section | Question | Why it matters |
| --- | --- | --- |
| 1–2 | How many stored samples are there (all time), from how many clans and opponents, and how long after the war were they last rebuilt? | Whether the existing profile means anything |
| 3 | How large is the registry, and where did entries come from? | Classification coverage |
| 4 | All wars by recorded match type, per clan | The full denominator |
| 5 | Recorded type against the registry, and whether registration preceded the war | Coverage and conflicts |
| 6 | Confirmed vs inferred on current-war rows | History does not keep this |
| 7 | How many recorded blacklist wars have a full roster, would be rejected for 181k+ accounts, or have a roster retained from the time | Whether history can be rebuilt properly |
| 8 | Wars against registered clans with no stored sample | How much the current builder drops or has not processed |
| 9 | How far back retained rosters go | Limit on any reconstruction |

Section 7 uses today's catalog weights to approximate the existing builder, and counts a retained roster as matching when at least 45 players overlap, first observed between 48 hours before the war and 24 hours after it. Treat it as candidates, not proof.

## Time windows and what the dates mean

- Sections **1, 2, 3, 8 and 9 are all time.** Sections **4, 5 and 7 are limited to the window** printed in section 0 (default last 365 days, `-v days=N`). Section 6 is current-war rows only and is not windowed. Every heading says which applies.
- Section 1's last column is `median_days_war_start_to_sample_rebuild`: median of `updatedAt - warStartTime` on `BlacklistMatchSample`. `updatedAt` is when the sample row was last rebuilt. It is **rebuild lag, not proven weight age**: it says nothing about when any weight was submitted or measured.
- Section 7 compares against today's catalog weights, which are not war-time weights. Read it as candidates, not proof.

## Safety and bounds

- One `REPEATABLE READ READ ONLY` transaction, ending in `ROLLBACK`.
- 60 s statement timeout, 1 s lock timeout.
- War sections limited to the last 365 days by default (`-v days=N`).
- Output is aggregate counts with our clans' short names. No player tags or names, opponent tags or Discord ids.

## Running it (owner, local Windows CMD)

Everything below was checked in a scratch PostgreSQL 16 database. The production database name is not recorded in the repository: use the one your existing read-only connection uses wherever `<db>` appears. Nothing else needs substituting. **Do not change grants, roles or the database for this.** If the preflight shows a missing `SELECT`, stop and send me the output.

1. Before opening the tunnel, verify that `clash-ovh` resolves to the approved host/user/port in `%USERPROFILE%\.clashcookies\deploy-main.json` and that strict known-host checking is enabled. In a dedicated CMD window, open the approved tunnel and leave it running (documented in the workflow details, section 5):

```
ssh -N -L 127.0.0.1:15432:127.0.0.1:5432 clash-ovh
```

2. In another CMD window, from the repository root, confirm the role and that all nine tables are readable. Expect `clashcookies_dusk_readonly` and nine rows of `t`. psql asks for the password; do not put it on the command line.

```
psql -X -h 127.0.0.1 -p 15432 -U clashcookies_dusk_readonly -d <db> -c "SELECT current_user, current_setting('server_version') AS server_version, current_setting('default_transaction_read_only') AS ro_default" -c "SELECT t AS tbl, has_table_privilege(current_user, quote_ident(t), 'SELECT') AS can_select FROM unnest(ARRAY['BlacklistMatchSample','BlacklistClan','ClanWarHistory','TrackedClan','CurrentWar','ClanWarParticipation','FwaPlayerCatalog','FwaWarMembersObservation','FwaWarMembersObservationMember']) AS t"
```

3. Run the diagnostic. It forces a read-only session on top of the script's own `READ ONLY` transaction, enforces a 60 s statement timeout, and writes the report outside the repository:

```
set "PGOPTIONS=-c default_transaction_read_only=on" && psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 15432 -U clashcookies_dusk_readonly -d <db> -f ops\diagnostics\compo-blacklist-evidence.sql -o "%USERPROFILE%\blacklist-evidence.txt"
```

For another window add `-v days=N` before `-d`. For example `-v days=90`.

4. Confirm it completed. This must print one line, `result=COMPLETE`:

```
findstr /C:"result=COMPLETE" "%USERPROFILE%\blacklist-evidence.txt"
```

5. Optional privacy check. It must print nothing, because the report contains aggregate counts and our clans' short names only:

```
findstr /R /C:"#[0-9A-Z][0-9A-Z][0-9A-Z]" "%USERPROFILE%\blacklist-evidence.txt"
```

6. Send me the contents of `blacklist-evidence.txt` and I will interpret it. Delete the file afterwards if you do not want to keep it.

If a step fails, stop and send the message. A timeout or a permission error is a result, not something to work around. If you would rather run it on the droplet, copy the SQL file there and use the same `psql` options against `127.0.0.1:5432`, with `PGOPTIONS='-c default_transaction_read_only=on'`.

A complete run ends with `result=COMPLETE`. The script holds no write statements; `ROLLBACK` is the last statement.

## Local validation

Done against temporary PostgreSQL databases built from the repository schema, seeded with synthetic wars whose correct answers were known (2026-12-10, PostgreSQL 18) and re-run after the label and window changes (2026-12-11, PostgreSQL 16).

| Check | Result |
| --- | --- |
| Every section against the expected values (synthetic data) | Matched |
| Run as a role holding only the `SELECT` grants above | Completed |
| Shorter window (`days=25`, `days=30`) | Window dates and windowed sections change; all-time sections do not |
| Write attempted in the forced read-only session | Rejected |
| Empty tables, and with `-q -o` output to a file | Completed, ends with `result=COMPLETE` |

Not validated: run time at production data volume, the production PostgreSQL version, and whether `clashcookies_dusk_readonly` holds the nine grants (the preflight checks it). The timeout bounds the first.

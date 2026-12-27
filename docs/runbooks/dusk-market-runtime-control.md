# Dusk Market runtime purchase control

This host-only operator control adds an immediate durable hold/open switch for the personal +1 purchase in guilds explicitly listed in `DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS`. It does not activate a guild or bypass `DUSK_MARKET_PURCHASE_GUILD_IDS`, active production mode, the role mapping and role proof, or the wallet mutation gate. Do not add a guild to any allowlist as part of a hold operation.

For a guild in the runtime-control allowlist, no BotSetting row, malformed state, or an unreadable database means **closed**. Use the CLI from the running release checkout on the authorized operator host:

```sh
npm run dusk-market-control -- status --guild <guildId>
npm run dusk-market-control -- open --guild <guildId> --actor <operator> --reason "approved pilot" --confirm
npm run dusk-market-control -- hold --guild <guildId> --actor <operator> --reason "pause reason" --confirm
```

Record the exact guild, operator, reason, result and time in the pilot record. `open` writes `mode: open`; it does not change environment configuration. `hold` blocks future new reservations immediately. A purchase that has already passed the gate and reserved funds may finish role delivery; do not attempt to cancel its role request. Existing pending purchases can be checked and resolved with the existing `/dusk-admin reconcile` flow, and verified wins can still be consumed with `/dusk-admin consume-win`. Those operations preserve the entitlement and ledger safeguards and do not reopen sales.

Before opening a real pilot, complete the existing [Market dry-run](dusk-market-test-guild-dry-run.md), verify the dedicated role and eligibility evidence with its owners, confirm the static purchase and wallet gates are already approved, and capture the current production state. Keep this switch closed until those separate owner gates are satisfied. For rollback, run `hold`, verify `status` returns `held`, then check `/duskit` shows the operator pause and no Buy control. No restart is needed. A failed or unavailable status is not evidence that the hold was stored; investigate while the durable state continues to fail closed.

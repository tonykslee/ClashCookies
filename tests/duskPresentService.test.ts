import { describe, expect, it, vi } from "vitest";
import { DuskLedgerService } from "../src/services/DuskLedgerService";
import { DuskPresentService } from "../src/services/duskPresent/DuskPresentService";
import { DUSK_DISCORD_LEVEL_PRIVACY_READY } from "../src/services/discordLeveling/contracts";
import { admitLevelPresentIssuance } from "../src/services/duskPresent/admission";

describe("Dusk level present admission", () => {
  it("keeps the code-owned admission gate closed even when effective settings request presents", async () => {
    const admitted = await admitLevelPresentIssuance("guild-a", {
      guildId: "guild-a",
      revision: 9,
      levelingEnabled: true,
      presentsEnabled: true,
      weeklyPresentIssuanceCap: 3,
    });

    expect(DUSK_DISCORD_LEVEL_PRIVACY_READY).toBe(false);
    expect(admitted).toEqual({ allowed: false, reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
  });

  it("rejects a direct ledger call before opening a transaction while privacy is unverified", async () => {
    const ledger = new DuskLedgerService();
    await expect(ledger.recordDiscordLevelPresent({
      guildId: "guild-a",
      identityId: "11111111-1111-4111-8111-111111111111",
      presentId: "22222222-2222-4222-8222-222222222222",
      amount: 4,
      idempotencyKey: "discord-level-present:22222222-2222-4222-8222-222222222222",
    })).rejects.toMatchObject({ reason: "PRIVACY_LIFECYCLE_UNVERIFIED" });
  });

  it("blocks service opening on hold without calling the ledger", async () => {
    const ledger = { recordDiscordLevelPresent: vi.fn() };
    const service = new DuskPresentService({ ledger: ledger as never });

    await expect(service.openPresent({
      presentId: "22222222-2222-4222-8222-222222222222",
      guildId: "guild-a",
      identityId: "11111111-1111-4111-8111-111111111111",
      earningHeld: true,
      ledgerSourceEventType: "discord-level-present",
      idempotencyKey: "discord-level-present:22222222-2222-4222-8222-222222222222",
    })).resolves.toEqual({ status: "blocked", reason: "EARNING_HELD" });
    expect(ledger.recordDiscordLevelPresent).not.toHaveBeenCalled();
  });
});

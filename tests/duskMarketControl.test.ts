import { describe, expect, it, vi } from "vitest";
import {
  getDuskMarketPurchaseControl,
  isDuskMarketPurchaseOpen,
  setDuskMarketPurchaseControl,
} from "../src/services/DuskMarketPurchaseControl";
import { parseDuskMarketControlArgs } from "../src/scripts/duskMarketControl";

function database(value: string | null) {
  const findUnique = vi.fn().mockResolvedValue(value === null ? null : { value });
  const upsert = vi.fn().mockResolvedValue(undefined);
  const executeRaw = vi.fn().mockResolvedValue(1);
  const transaction = vi.fn(async (work: (tx: any) => Promise<unknown>) => work({
    $executeRaw: executeRaw,
    botSetting: { findUnique, upsert },
  }));
  return { db: { botSetting: { findUnique, upsert }, $transaction: transaction } as any, findUnique, upsert, transaction, executeRaw };
}

describe("Dusk Market runtime purchase control", () => {
  it("defaults a controlled guild closed and fails closed for malformed state", async () => {
    const missing = database(null);
    const env = { DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS: "guild-1" };
    expect(await getDuskMarketPurchaseControl("guild-1", missing.db, env)).toBe("closed");
    expect(await isDuskMarketPurchaseOpen("guild-1", missing.db, env)).toBe(false);
    const malformed = database("{not-json");
    expect(await isDuskMarketPurchaseOpen("guild-1", malformed.db, env)).toBe(false);
  });

  it("keeps guilds outside the runtime-control allowlist on legacy behavior", async () => {
    const untouched = database(null);
    expect(await getDuskMarketPurchaseControl("guild-2", untouched.db, {
      DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS: "guild-1",
    })).toBe("uncontrolled");
    expect(untouched.findUnique).not.toHaveBeenCalled();
  });

  it("writes an auditable open or hold record only for allowlisted guilds", async () => {
    const controlled = database(null);
    const env = { DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS: "guild-1" };
    await setDuskMarketPurchaseControl("guild-1", "open", { actor: "operator", reason: "pilot" }, controlled.db, env);
    expect(controlled.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: "dusk_market_purchase_control:guild-1" },
      create: expect.objectContaining({ value: expect.stringContaining('"mode":"open"') }),
    }));
    expect(controlled.transaction).toHaveBeenCalledOnce();
    expect(controlled.executeRaw).toHaveBeenCalledOnce();
    await expect(setDuskMarketPurchaseControl("guild-2", "open", { actor: "operator", reason: "pilot" }, controlled.db, env)).rejects.toThrow();
  });

  it("parses explicit status, open and hold operator commands", () => {
    expect(parseDuskMarketControlArgs(["status", "--guild", "guild-1"])).toEqual({ command: "status", guildId: "guild-1" });
    expect(parseDuskMarketControlArgs(["open", "--guild", "guild-1", "--actor", "tony", "--reason", "pilot", "--confirm"])).toMatchObject({ command: "open", guildId: "guild-1", actor: "tony", reason: "pilot" });
    expect(parseDuskMarketControlArgs(["hold", "--guild", "guild-1", "--actor", "tony", "--reason", "pause", "--confirm"])).toMatchObject({ command: "hold" });
    expect(() => parseDuskMarketControlArgs(["open", "--guild", "guild-1", "--actor", "tony", "--reason", "pilot"])).toThrow();
  });
});

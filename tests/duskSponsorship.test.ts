import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageComponentInteraction } from "discord.js";

const db = vi.hoisted(() => {
  const table = () => ({ findMany: vi.fn(), findFirst: vi.fn() });
  return {
    botSetting: { findMany: vi.fn(), findUnique: vi.fn() },
    playerLink: table(),
    allianceClanMembershipInterval: table(),
    guildClan: table(),
    trackedClan: table(),
    trackedClanGuildConfig: table(),
    guildShopItem: table(),
    duskRewardGrant: table(),
    autoRoleRule: table(),
    autoRoleGuildConfig: table(),
    duskSponsorship: { findMany: vi.fn(), findUnique: vi.fn() },
  };
});
vi.mock("../src/prisma", () => ({ prisma: db }));

import { createDuskSponsorshipMarketView } from "../src/commands/duskSponsorshipMarket";
import { getDuskSponsorshipCatalogEntry } from "../src/services/duskRewards/sponsorshipCatalog";
import { duskSponsorshipEvidence } from "../src/services/duskRewards/sponsorshipEvidence";
import { DUSK_SPONSORSHIP_SALE_OPEN } from "../src/services/duskRewards/sponsorshipTerms";

const GUILD = "500000000000000005";
const USER = "600000000000000006";
const ENV = { POLLING_MODE: "active", POLLING_ENV: "prod" } as NodeJS.ProcessEnv;
const ROLE = "810000000000000001";

beforeEach(() => {
  for (const model of Object.values(db)) for (const fn of Object.values(model)) fn.mockReset().mockResolvedValue(null);
  db.botSetting.findMany.mockResolvedValue([]);
  db.duskSponsorship.findMany.mockResolvedValue([]);
});

describe("clan-wide +1 off sale", () => {
  it("is closed in code and lists no price", async () => {
    expect(DUSK_SPONSORSHIP_SALE_OPEN).toBe(false);
    await expect(getDuskSponsorshipCatalogEntry(GUILD, { env: ENV })).resolves.toMatchObject({
      key: "DUSKITS_CLAN_PLUS_ONE",
      priceDuskits: null,
      availability: { status: "off_sale" },
    });
  });

  it("stays off sale when the gate opens but the terms are not set up", async () => {
    await expect(getDuskSponsorshipCatalogEntry(GUILD, { env: ENV, saleOpen: true })).resolves.toMatchObject({
      priceDuskits: null,
      availability: { status: "off_sale", reason: expect.stringMatching(/closed|not fully set up/) },
    });
  });

  const click = (customId: string, userId = USER) => {
    const component = {
      customId, guildId: GUILD, user: { id: userId }, guild: {}, id: "700000000000000007",
      deferUpdate: vi.fn(), editReply: vi.fn(), followUp: vi.fn(), isStringSelectMenu: () => false,
    };
    return { component, asInteraction: component as unknown as MessageComponentInteraction };
  };
  const scope = { prefix: "dusk:1", guildId: GUILD, discordUserId: USER };
  const view = createDuskSponsorshipMarketView({ env: ENV, rolesFor: () => ({}) as never });

  it("explains why it is unavailable and offers only a way back", async () => {
    const { component, asInteraction } = click("dusk:1:spon");
    await view(asInteraction, scope);
    const reply = component.editReply.mock.calls[0]![0];
    expect(reply.embeds[0].data.description).toMatch(/Not on sale yet/);
    expect(reply.components.flatMap((row: any) => row.components.map((b: any) => b.data.custom_id))).toEqual(["dusk:1:market"]);
  });

  it("refuses a hand-made buy click without touching money", async () => {
    const { component, asInteraction } = click("dusk:1:spon-buy:PQL0289:1:2:700000000000000001");
    await view(asInteraction, scope);
    expect(component.editReply.mock.calls[0]![0].embeds[0].data.description).toMatch(/Not on sale yet/);
    expect(component.followUp).not.toHaveBeenCalled();
  });

  it("ignores another member's click", async () => {
    const { component, asInteraction } = click("dusk:1:spon", "999999999999999999");
    await view(asInteraction, scope);
    expect(component.deferUpdate).not.toHaveBeenCalled();
    expect(component.editReply).not.toHaveBeenCalled();
  });
});

describe("sponsorship evidence", () => {
  const NOW = new Date("2027-01-02T00:00:00Z");

  it("reads only this server's freshly observed, open memberships", async () => {
    db.allianceClanMembershipInterval.findMany.mockResolvedValue([{ playerTag: "#P2P2" }, { playerTag: "#P2P2" }, { playerTag: "#Q8Q8" }]);
    db.playerLink.findMany.mockResolvedValue([{ playerTag: "#P2P2", discordUserId: USER }]);
    await expect(duskSponsorshipEvidence.clanAccounts(GUILD, "#PQL0289", NOW)).resolves.toEqual([
      { playerTag: "#P2P2", discordUserId: USER },
      { playerTag: "#Q8Q8", discordUserId: null },
    ]);
    expect(db.allianceClanMembershipInterval.findMany.mock.calls[0]![0].where).toEqual({
      guildId: GUILD, clanTag: "#PQL0289", endedAt: null, lastObservedAt: { gte: new Date("2027-01-01T00:00:00Z") },
    });
  });

  it("needs one account's unbroken membership for the whole tenure", async () => {
    db.playerLink.findMany.mockResolvedValue([{ playerTag: "#P2P2" }]);
    const interval = (first: string) => [{
      playerTag: "#P2P2", clanTag: "#PQL0289", firstObservedAt: new Date(first), lastObservedAt: NOW, endedAt: null, endReason: null,
    }];
    db.allianceClanMembershipInterval.findMany.mockResolvedValue(interval("2026-07-01T00:00:00Z"));
    await expect(duskSponsorshipEvidence.hasTenure(GUILD, USER, 180, NOW)).resolves.toBe(true);
    db.allianceClanMembershipInterval.findMany.mockResolvedValue(interval("2026-08-01T00:00:00Z"));
    await expect(duskSponsorshipEvidence.hasTenure(GUILD, USER, 180, NOW)).resolves.toBe(false);
  });

  it("refuses the personal +1 role", async () => {
    await expect(duskSponsorshipEvidence.roleConflict(GUILD, "1570682697649754142")).resolves.toMatch(/separate from the personal/);
  });

  it.each(["guildShopItem", "duskRewardGrant", "autoRoleRule", "autoRoleGuildConfig", "trackedClan", "trackedClanGuildConfig"] as const)(
    "refuses a role that %s already owns",
    async (owner) => {
      await expect(duskSponsorshipEvidence.roleConflict(GUILD, ROLE)).resolves.toBeNull();
      db[owner].findFirst.mockResolvedValue({ id: "owner" });
      await expect(duskSponsorshipEvidence.roleConflict(GUILD, ROLE)).resolves.toMatch(/already used/);
    },
  );
});

import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import type { DuskRoleGateway, DuskRoleGrant, DuskRoleRead } from "../src/services/DuskEntitlementService";
import type { DuskSponsorshipEvidence } from "../src/services/duskRewards/sponsorshipEvidence";

/**
 * Built from migration SQL (scripts/setup-dusk-rewards-test-db.sh): the reservation triggers and the
 * one-open-entry partial index are the shipped ones. Roster evidence and Discord are stand-ins.
 */
const databaseUrl = process.env.DUSK_SPONSORSHIP_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

describe.skipIf(!databaseUrl)("Dusk clan-wide +1 sponsorship", () => {
  const ROLE = "810000000000000001";
  const CLAN = "#PQL0289";
  const ENV = { POLLING_MODE: "active", POLLING_ENV: "prod" } as NodeJS.ProcessEnv;
  const SPONSOR = "900000000000000001";
  const [A, B, C] = ["900000000000000011", "900000000000000012", "900000000000000013"];
  // Unique per run, so the suite never has to empty a table.
  let sequence = Date.now() * 1000;
  const snowflake = () => String(++sequence);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function modules() {
    const [service, handler, grants, ledger, settings] = await Promise.all([
      import("../src/services/duskRewards/sponsorshipService"),
      import("../src/services/duskRewards/sponsorshipHandler"),
      import("../src/services/duskRewards/grantStore"),
      import("../src/services/DuskLedgerService"),
      import("../src/services/DuskGuildEconomySettings"),
    ]);
    return { ...service, ...handler, grants, ledger: ledger.duskLedgerService, settings };
  }

  /** Stand-in Discord: `sends` counts role requests, `roles` is who really holds the role. */
  function discord(outcomes: Record<string, { sent?: DuskRoleGrant; lands?: boolean }> = {}) {
    const roles = new Set<string>();
    const sends: string[] = [];
    const reads = new Map<string, DuskRoleRead>();
    const gateway: DuskRoleGateway = {
      async grantProblem() {
        return null;
      },
      async read(userId) {
        return reads.get(userId) ?? (roles.has(userId) ? "present" : "absent");
      },
      async grant(userId) {
        sends.push(userId);
        const outcome = outcomes[userId] ?? {};
        if (outcome.lands ?? true) roles.add(userId);
        return outcome.sent ?? "accepted";
      },
    };
    return { gateway, roles, sends, reads };
  }

  type WorldOptions = { members?: string[]; funds?: number; price?: number | null; entryLimit?: number; roleId?: string | null };

  async function world(options: WorldOptions = {}) {
    const m = await modules();
    const guildId = snowflake();
    const members = options.members ?? [A, B];
    await m.settings.updateDuskGuildEconomySettings({
      guildId, expectedRevision: 0, actor: "test", reason: "synthetic setup", env: ENV,
      patch: { market: { mode: "open", sponsorship: { roleId: options.roleId === undefined ? ROLE : options.roleId, priceDuskits: options.price === undefined ? 500 : options.price, minTenureDays: 180, entryLimit: options.entryLimit ?? 50 } } },
    });
    const enroll = async (discordUserId: string) => {
      const identityId = await m.ledger.ensureIdentity(discordUserId);
      await prisma.duskGuildEnrollment.upsert({
        where: { guildId_identityId: { guildId, identityId } },
        create: { guildId, identityId },
        update: {},
      });
    };
    const fund = async (discordUserId: string, amount: number) => {
      await enroll(discordUserId);
      const ref = `fund-${snowflake()}`;
      await m.ledger.recordEarning({
        guildId, discordUserId, amount, sourceEventType: "test-earning", sourceEventId: ref, idempotencyKey: ref, reason: "synthetic funding",
      });
    };
    await fund(SPONSOR, options.funds ?? 500);
    const ineligible = new Set<string>();
    const evidence: DuskSponsorshipEvidence = {
      sponsorClans: async () => [{ clanTag: CLAN, name: "Synthetic" }],
      hasTenure: async () => true,
      clanAccounts: async () => members.map((discordUserId, index) => ({ playerTag: `#P${index}`, discordUserId })),
      roleConflict: async () => null,
    };
    const service = new m.DuskSponsorshipService({
      env: ENV,
      saleOpen: true,
      evidence,
      eligibilityProvider: {
        evaluate: async ({ discordUserId }) =>
          ineligible.has(discordUserId) ? { status: "unavailable", reason: "unproven" } : { status: "eligible" },
      },
    });
    const revision = 1;
    const buy = (roles: DuskRoleGateway, extra: Partial<{ requestId: string; discordUserId: string; expectedCount: number }> = {}) =>
      service.purchase({
        guildId, discordUserId: SPONSOR, clanTag: CLAN, requestId: `req-${snowflake()}`,
        expectedRevision: revision, expectedCount: members.length, roles, ...extra,
      });
    const balance = (discordUserId = SPONSOR) => m.ledger.getBalanceSummary(guildId, discordUserId);
    const states = async () =>
      (await prisma.duskRewardGrant.findMany({ where: { guildId }, orderBy: { discordUserId: "asc" } })).map((row) => row.state);
    return { ...m, guildId, service, evidence, ineligible, buy, balance, states, fund };
  }

  it("refuses to sell while the sale gate is closed in code", async () => {
    const w = await world();
    const closed = new w.DuskSponsorshipService({ env: ENV, evidence: w.evidence });
    const d = discord();
    const result = await closed.purchase({
      guildId: w.guildId, discordUserId: SPONSOR, clanTag: CLAN, requestId: "closed", expectedRevision: 1, expectedCount: 2, roles: d.gateway,
    });
    expect(result).toMatchObject({ status: "refused" });
    expect(d.sends).toEqual([]);
    expect(await w.balance()).toEqual({ balance: 500, reserved: 0, available: 500 });
  });

  it("charges once, only after every recipient is verified, and reports a repeat", async () => {
    const w = await world();
    const d = discord();
    const first = await w.buy(d.gateway, { requestId: "same" });
    expect(first).toMatchObject({ status: "accepted", order: { state: "SETTLED", total: 2, delivered: 2 } });
    expect(await w.buy(d.gateway, { requestId: "same" })).toEqual(first);
    expect(d.sends).toEqual([A, B]);
    expect(await w.balance()).toEqual({ balance: 0, reserved: 0, available: 0 });
    expect(await w.states()).toEqual(["ACTIVE", "ACTIVE"]);
  });

  it("skips unproven members and holders of the role, and refuses a changed count", async () => {
    const w = await world({ members: [A, B, C] });
    const d = discord();
    w.ineligible.add(B);
    d.roles.add(C);
    expect(await w.buy(d.gateway, { expectedCount: 3 })).toEqual({ status: "count_changed", count: 1 });
    expect((await w.balance()).reserved).toBe(0);
    await expect(w.buy(d.gateway, { expectedCount: 1 })).resolves.toMatchObject({ status: "accepted", order: { total: 1 } });
    expect(d.sends).toEqual([A]);
  });

  it("refuses more eligible members than the approved entry limit", async () => {
    const w = await world({ entryLimit: 1 });
    await expect(w.buy(discord().gateway)).resolves.toMatchObject({ status: "refused" });
    expect(await w.states()).toEqual([]);
  });

  it("charges nothing when the sponsor cannot afford it", async () => {
    const w = await world({ funds: 499 });
    const d = discord();
    expect(await w.buy(d.gateway)).toEqual({ status: "insufficient" });
    expect(d.sends).toEqual([]);
    expect(await w.states()).toEqual([]);
  });

  it.each([
    ["is absent", false],
    ["came from elsewhere", true],
  ])("returns the hold when every grant is proven refused and the role %s", async (_label, lands) => {
    const w = await world();
    const refused = { sent: "rejected" as const, lands };
    const result = await w.buy(discord({ [A]: refused, [B]: refused }).gateway);
    expect(result).toMatchObject({ status: "accepted", order: { state: "RELEASED", failed: 2 } });
    expect(await w.balance()).toEqual({ balance: 500, reserved: 0, available: 500 });
  });

  it.each([
    ["the refusal is first", A, B],
    ["the refusal is last", B, A],
  ])("keeps the whole hold after partial delivery when %s", async (_label, refusedUser, deliveredUser) => {
    const w = await world();
    const d = discord({ [refusedUser]: { sent: "rejected", lands: false } });
    const result = await w.buy(d.gateway);
    expect(result).toMatchObject({ status: "accepted", order: { state: "PENDING", delivered: 1, failed: 1, pending: 0 } });
    expect(await w.balance()).toEqual({ balance: 500, reserved: 500, available: 0 });
    expect(d.roles).toEqual(new Set([deliveredUser]));
  });

  it("never resends an unconfirmed grant, and settles once the scheduler reads it", async () => {
    const w = await world();
    const d = discord({ [B]: { sent: "unknown", lands: false } });
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ order: { state: "PENDING", delivered: 1, pending: 1 } });
    const handler = w.createSponsorshipHandler(async () => d.gateway, w.service);
    const pending = () => prisma.duskRewardGrant.findFirstOrThrow({ where: { guildId: w.guildId, state: "PENDING" } });
    expect(await handler.reconcile(await pending(), new Date())).toMatchObject({ status: "retry" });
    d.reads.set(B, "unknown");
    expect(await handler.reconcile(await pending(), new Date())).toMatchObject({ status: "retry" });
    d.reads.delete(B);
    d.roles.add(B);
    const grant = await pending();
    // Two passes racing on the last recipient still spend the hold once.
    await Promise.all([handler.reconcile(grant, new Date()), handler.reconcile(grant, new Date())]);
    expect(d.sends).toEqual([A, B]);
    expect(await w.balance()).toEqual({ balance: 0, reserved: 0, available: 0 });
    expect(await w.states()).toEqual(["ACTIVE", "ACTIVE"]);
    expect(await prisma.duskSponsorship.findFirstOrThrow({ where: { guildId: w.guildId } })).toMatchObject({ state: "SETTLED" });
  });

  it("settles when the last recipients are confirmed at the same moment", async () => {
    const w = await world({ members: [A, B, C] });
    const unsure = { sent: "unknown" as const, lands: false };
    const d = discord({ [A]: unsure, [B]: unsure, [C]: unsure });
    await w.buy(d.gateway);
    for (const user of [A, B, C]) d.roles.add(user);
    const handler = w.createSponsorshipHandler(async () => d.gateway, w.service);
    const grants = await prisma.duskRewardGrant.findMany({ where: { guildId: w.guildId } });
    await Promise.all(grants.map((grant) => handler.reconcile(grant, new Date())));
    expect(await w.balance()).toEqual({ balance: 0, reserved: 0, available: 0 });
    expect(await w.states()).toEqual(["ACTIVE", "ACTIVE", "ACTIVE"]);
  });

  it("returns the hold for an order that stopped before any role was sent", async () => {
    const w = await world();
    const d = discord();
    const broken: DuskRoleGateway = { ...d.gateway, grant: async () => { throw new Error("process stopped"); } };
    // The claim is undone to stand for a process that ended between the reservation and the first send.
    await w.buy(broken);
    await prisma.duskRewardGrant.updateMany({ where: { guildId: w.guildId }, data: { grantAttemptedAt: null } });
    // A role given by someone else in the meantime is not a delivered entry.
    d.roles.add(A);
    const handler = w.createSponsorshipHandler(async () => d.gateway, w.service);
    for (const grant of await prisma.duskRewardGrant.findMany({ where: { guildId: w.guildId } })) {
      await handler.reconcile(grant, new Date());
    }
    expect(d.sends).toEqual([]);
    expect(await w.balance()).toEqual({ balance: 500, reserved: 0, available: 500 });
  });

  it("gives a member one open entry when two sponsors buy at once, charging only the winner", async () => {
    const w = await world();
    const other = "900000000000000002";
    await w.fund(other, 500);
    const d = discord();
    const results = await Promise.all([w.buy(d.gateway), w.buy(d.gateway, { discordUserId: other })]);
    expect(results.filter((result) => result.status === "accepted")).toHaveLength(1);
    expect(await w.states()).toEqual(["ACTIVE", "ACTIVE"]);
    const held = (await w.balance()).balance + (await w.balance(other)).balance;
    expect(held).toBe(500);
    expect((await w.balance()).reserved + (await w.balance(other)).reserved).toBe(0);
  });

  it("does not reserve when the settings change before the reservation commits", async () => {
    const w = await world();
    const d = discord();
    const gateway: DuskRoleGateway = {
      ...d.gateway,
      async read(userId, roleId) {
        if (userId === B) {
          await w.settings.updateDuskGuildEconomySettings({
            guildId: w.guildId, expectedRevision: 1, actor: "test", reason: "closed while buying", env: ENV,
            patch: { market: { mode: "held" } },
          });
        }
        return d.gateway.read(userId, roleId);
      },
    };
    await expect(w.buy(gateway)).resolves.toMatchObject({ status: "refused" });
    expect(d.sends).toEqual([]);
    expect((await w.balance()).reserved).toBe(0);
  });

  it("counts each member of a 50-account roster once", async () => {
    const users = Array.from({ length: 20 }, (_, index) => String(910000000000000000n + BigInt(index)));
    const w = await world({ members: users });
    w.evidence.clanAccounts = async () => [
      ...Array.from({ length: 48 }, (_, index) => ({ playerTag: `#A${index}`, discordUserId: users[index % users.length]! })),
      { playerTag: "#U1", discordUserId: null },
      { playerTag: "#U2", discordUserId: null },
    ];
    const d = discord();
    await expect(w.service.preview({ guildId: w.guildId, discordUserId: SPONSOR, roles: d.gateway })).resolves.toMatchObject({
      status: "ready",
      roster: { accounts: 50, members: 20 },
      skipped: { unlinkedAccounts: 2 },
    });
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ order: { state: "SETTLED", total: 20 } });
    expect(d.sends).toEqual(users);
    expect(await w.balance()).toEqual({ balance: 0, reserved: 0, available: 0 });
  });

  it.each([
    ["is eligible", false, [SPONSOR, A]],
    ["is not eligible", true, [A]],
  ])("covers a sponsor who %s on the same terms as anyone", async (_label, ineligible, expected) => {
    const w = await world({ members: [SPONSOR, A] });
    if (ineligible) w.ineligible.add(SPONSOR);
    const d = discord();
    await w.buy(d.gateway, { expectedCount: expected.length });
    expect([...d.sends].sort()).toEqual([...expected].sort());
  });

  it("sells nothing when the clan's whole roster cannot be shown", async () => {
    const w = await world();
    w.evidence.clanAccounts = async () => null;
    const d = discord();
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ status: "refused", reason: expect.stringMatching(/full roster/) });
    expect(d.sends).toEqual([]);
    expect((await w.balance()).reserved).toBe(0);
  });

  it("refuses when nobody is eligible", async () => {
    const w = await world();
    w.ineligible.add(A);
    w.ineligible.add(B);
    await expect(w.buy(discord().gateway, { expectedCount: 0 })).resolves.toMatchObject({ status: "refused" });
    expect((await w.balance()).reserved).toBe(0);
  });

  it("skips a member who already holds an entry, whatever other rewards they hold", async () => {
    const w = await world({ members: [A], funds: 1000 });
    const d = discord();
    await w.buy(d.gateway);
    w.evidence.clanAccounts = async () => [A, B].map((discordUserId, index) => ({ playerTag: `#P${index}`, discordUserId }));
    await w.grants.createDuskGrant(prisma, {
      guildId: w.guildId, discordUserId: B, sourceType: "shop", sourceId: "cosmetic", effectKey: "role:820000000000000002", roleId: "820000000000000002",
    });
    // The role is gone but the entry was never ended, so the grant alone keeps A out.
    d.roles.delete(A);
    await expect(w.buy(d.gateway, { expectedCount: 1 })).resolves.toMatchObject({ order: { total: 1, delivered: 1 } });
    expect(d.sends).toEqual([A, B]);
  });

  it.each([
    ["no price", { price: null }],
    ["no role", { roleId: null }],
  ])("sells nothing with %s, even with the gate open", async (_label, options) => {
    const w = await world(options);
    const d = discord();
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ status: "refused" });
    expect(d.sends).toEqual([]);
    expect((await w.balance()).reserved).toBe(0);
  });

  it("sells nothing while an operator holds purchases", async () => {
    const w = await world();
    const { setDuskMarketPurchaseControl } = await import("../src/services/DuskMarketPurchaseControl");
    await setDuskMarketPurchaseControl(w.guildId, "held", { actor: "test", reason: "synthetic hold" }, prisma, ENV);
    const d = discord();
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ status: "refused" });
    expect(d.sends).toEqual([]);
    expect((await w.balance()).reserved).toBe(0);
  });

  it("settles on a later pass when the final settlement fails after delivery", async () => {
    const w = await world();
    const d = discord();
    const failing = vi.spyOn(w.ledger, "settle").mockRejectedValueOnce(new Error("database lost"));
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ order: { state: "PENDING", delivered: 1, pending: 1 } });
    failing.mockRestore();
    const grant = await prisma.duskRewardGrant.findFirstOrThrow({ where: { guildId: w.guildId, state: "PENDING" } });
    await w.createSponsorshipHandler(async () => d.gateway, w.service).reconcile(grant, new Date());
    expect(await w.balance()).toEqual({ balance: 0, reserved: 0, available: 0 });
    expect(d.sends).toEqual([A, B]);
  });

  it("previews counts only and charges once from the Market screen", async () => {
    const w = await world();
    const { createDuskSponsorshipMarketView } = await import("../src/commands/duskSponsorshipMarket");
    const d = discord();
    const view = createDuskSponsorshipMarketView({ service: w.service, env: ENV, saleOpen: true, rolesFor: () => d.gateway });
    const click = async (customId: string) => {
      const component = {
        customId, guildId: w.guildId, user: { id: SPONSOR }, guild: {}, id: snowflake(),
        deferUpdate: async () => undefined, editReply: vi.fn(), followUp: vi.fn(), isStringSelectMenu: () => false,
      };
      await view(component as never, { prefix: "dusk:1", guildId: w.guildId, discordUserId: SPONSOR });
      const reply = component.editReply.mock.calls[0]![0];
      return {
        text: reply.embeds[0].data.description as string,
        ids: reply.components.flatMap((row: any) => row.components.map((b: any) => b.data.custom_id as string)),
      };
    };
    const preview = await click("dusk:1:spon");
    expect(preview.text).toContain("2 eligible members would each get one entry");
    expect(preview.text).toContain("500 Duskits");
    expect(preview.text).not.toContain(A);
    const confirm = preview.ids.find((id: string) => id.startsWith("dusk:1:spon-buy:"))!;
    await click(confirm);
    expect((await click(confirm)).text).toContain("500 Duskits spent");
    expect(d.sends).toEqual([A, B]);
    expect(await w.balance()).toEqual({ balance: 0, reserved: 0, available: 0 });
  });

  it("ends an entry only after its role is gone, and then allows a new one", async () => {
    const w = await world({ members: [A], funds: 1000 });
    const d = discord();
    await w.buy(d.gateway);
    const consume = () => w.service.consume({
      guildId: w.guildId, discordUserId: A, actorDiscordUserId: SPONSOR, reason: "won a giveaway", roles: d.gateway,
    });
    expect(await consume()).toBe("refused");
    d.roles.delete(A);
    expect(await consume()).toBe("ended");
    expect(await w.states()).toEqual(["CONSUMED"]);
    await expect(w.buy(d.gateway)).resolves.toMatchObject({ order: { state: "SETTLED" } });
  });
});

import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Dusk, Duskit, runDuskSetupPanel } from "../src/commands/Dusk";
import { runDuskEconomySettingsMigration } from "../src/scripts/duskEconomySettingsMigrate";
import { DuskEntitlementService } from "../src/services/DuskEntitlementService";
import { findEffectiveDuskEarningProgram } from "../src/services/DuskEarningPolicy";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import {
  DuskGuildEconomyPurchaseConfigChangedError,
  DuskGuildEconomyStaleRevisionError,
  assertDuskGuildEconomyMarketSnapshotForReservation,
  enableDuskGuildEconomyDatabaseAuthority,
  DuskGuildEconomySettingsUnavailableError,
  getDuskGuildEconomyAuthority,
  getDuskGuildEconomyAuthorityLocked,
  defaultDuskGuildEconomyConfig,
  updateDuskGuildEconomySettings,
} from "../src/services/DuskGuildEconomySettings";
import { snapshotTransferRewardTerms } from "../src/services/TransferSwapState";
import { transferHubService } from "../src/services/TransferHubService";
import { enrollDuskMember, findDuskEnrollment, hasEligibleDuskAccount } from "../src/services/DuskGuildEnrollmentService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

const databaseUrl = process.env.DUSK_GUILD_ECONOMY_PG_TEST_URL;
const BASE = "dusk_guild_economy_setup_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}
const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const GUILD_A = "200000000000000011";
const GUILD_B = "200000000000000012";
const ADMIN_ID = "200000000000000021";

function makeGuild(isAdmin: boolean, roleGrantable = true) {
  return {
    id: GUILD_A,
    members: {
      fetch: vi.fn().mockResolvedValue({ permissions: { has: () => isAdmin } }),
      fetchMe: vi.fn().mockResolvedValue({
        permissions: { has: () => roleGrantable },
        roles: { highest: { comparePositionTo: () => roleGrantable ? 1 : -1 } },
      }),
    },
    roles: {
      fetch: vi.fn().mockResolvedValue({
        id: "300000000000000004",
        managed: false,
        permissions: { any: () => false },
      }),
    },
  };
}

function setupInteraction(isAdmin: boolean, roleGrantable = true) {
  const collector = { on: vi.fn() };
  const message = { createMessageComponentCollector: vi.fn(() => collector) };
  const guild = makeGuild(isAdmin, roleGrantable);
  return {
    collector,
    guild,
    value: {
      id: "guild-economy-setup-interaction",
      commandName: "dusk",
      guildId: GUILD_A,
      guild,
      user: { id: ADMIN_ID },
      deferReply: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      fetchReply: vi.fn().mockResolvedValue(message),
      options: { getSubcommand: vi.fn(() => "setup") },
    },
  };
}

function findSetupCustomId(response: any, action: string): string {
  const visit = (value: any): string | null => {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item);
        if (found) return found;
      }
      return null;
    }
    if (!value || typeof value !== "object") return null;
    if (typeof value.custom_id === "string" && value.custom_id.endsWith(`:${action}`)) return value.custom_id;
    for (const child of Object.values(value)) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  };
  const result = visit(response.components[0].toJSON());
  if (!result) throw new Error(`V2 setup action ${action} was not rendered`);
  return result;
}

function setupClick(opened: ReturnType<typeof setupInteraction>, action: string, values: string[] = [], kind: "button" | "string" | "role" = "button") {
  const response = opened.value.editReply.mock.calls.at(-1)?.[0];
  if (!response) throw new Error("V2 setup has not rendered yet");
  return {
    customId: findSetupCustomId(response, action),
    guildId: GUILD_A,
    guild: opened.guild,
    user: { id: ADMIN_ID },
    values,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "string",
    isUserSelectMenu: () => false,
    isRoleSelectMenu: () => kind === "role",
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
}

async function collectSetupAction(opened: ReturnType<typeof setupInteraction>, action: string, values: string[] = [], kind: "button" | "string" | "role" = "button") {
  const collect = opened.collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
  if (typeof collect !== "function") throw new Error("setup collector was not registered");
  const component = setupClick(opened, action, values, kind);
  await collect(component);
  return component;
}

async function trackGuildClans(guildId: string, tags: readonly string[]): Promise<void> {
  for (const tag of tags) {
    await admin.trackedClan.upsert({ where: { tag }, create: { tag, name: tag }, update: {} });
    await admin.trackedClanGuildConfig.upsert({
      where: { guildId_clanTag: { guildId, clanTag: tag } },
      create: { guildId, clanTag: tag },
      update: {},
    });
  }
}

describe.skipIf(!databaseUrl)("guild Dusk economy setup with disposable PostgreSQL", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await resetDisposableDatabase(admin, databaseUrl!, [
      "DuskEntitlement",
      "DuskGuildEnrollment",
      "PlayerLink",
      "DuskWalletReservation",
      "DuskLedgerReversalResolution",
      "DuskLedgerReversalRequest",
      "DuskLedgerSourceEventClaim",
      "DuskLedgerSourceEvent",
      "DuskLedgerEntry",
      "TransferSwapLeg",
      "TransferSwap",
      "DuskWallet",
      "DuskIdentityBinding",
      "DuskIdentityErasure",
      "DuskIdentity",
      "DuskRewardPolicyVersion",
      "BotSetting",
      "TrackedClanGuildConfig",
    ], BASE);
  });

  afterAll(async () => {
    await admin.$disconnect();
  });

  it("uses the actual private /dusk setup component path and requires a freshly verified administrator", async () => {
    vi.stubEnv("GUILD_ID", GUILD_A);
    const refused = setupInteraction(false);
    await Dusk.run({} as never, refused.value as never, {} as never);
    expect(refused.value.deferReply).toHaveBeenCalledWith({ flags: 32832 });
    expect(JSON.stringify(refused.value.editReply.mock.calls[0]![0].components[0].toJSON())).toContain("freshly verified Discord Administrator");
    expect(refused.collector.on).not.toHaveBeenCalled();
    expect((await getDuskGuildEconomyAuthority(GUILD_A)).source).toBe("legacy");

    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });

    const opened = setupInteraction(true);
    await Dusk.run({} as never, opened.value as never, {} as never);
    expect(opened.value.deferReply).toHaveBeenCalledWith({ flags: 32832 });
    const initialPayload = opened.value.editReply.mock.calls[0]?.[0] as any;
    expect(initialPayload.flags).toBe(32768);
    expect(initialPayload.embeds).toBeUndefined();
    expect(initialPayload.content).toBeUndefined();
    expect(initialPayload.components).toHaveLength(1);
    expect(initialPayload.components[0].toJSON().type).toBe(17);
    const collect = opened.collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    expect(collect).toBeTypeOf("function");
    const beforeClick = Date.now();
    await collectSetupAction(opened, "navigate", ["earning"], "string");
    await collectSetupAction(opened, "navigate-earning-review");
    await collectSetupAction(opened, "earning-choice", ["on"], "string");
    const click = await collectSetupAction(opened, "earning-save");
    expect(click.deferUpdate).toHaveBeenCalledOnce();
    const authority = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(authority.source).toBe("database");
    if (authority.source !== "database") throw new Error("expected persisted guild settings");
    expect(authority.config.earning.enabled).toBe(true);
    expect(Date.parse(authority.config.earning.effectiveStartsAt!)).toBeGreaterThanOrEqual(beforeClick);
    expect(authority.config.audit.at(-1)).toMatchObject({ actor: ADMIN_ID, reason: "Guild administrator enabled earning" });

    await collectSetupAction(opened, "navigate-overview");
    await collectSetupAction(opened, "navigate", ["eligibility"], "string");
    await collectSetupAction(opened, "navigate-account-policy-review");
    await collectSetupAction(opened, "account-policy-choice", ["verified"], "string");
    await collectSetupAction(opened, "account-policy-save");
    const policySaved = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(policySaved.source).toBe("database");
    if (policySaved.source !== "database") throw new Error("expected persisted account policy");
    expect(policySaved.config.accountEligibility.requireVerifiedAccounts).toBe(true);
    expect(policySaved.config.audit.at(-1)).toMatchObject({ actor: ADMIN_ID, reason: "Guild administrator required verified accounts for account rewards" });
  });

  it("opens the economy panel in a brand-new server before the import, and the later import leaves its settings alone", async () => {
    vi.stubEnv("GUILD_ID", GUILD_B);
    const opened = setupInteraction(true);
    // Outside `GUILD_ID`, `/dusk setup` is the onboarding wizard; its hub opens this same economy panel.
    await runDuskSetupPanel(opened.value as never);
    expect(opened.collector.on).toHaveBeenCalled();
    await collectSetupAction(opened, "navigate", ["earning"], "string");
    await collectSetupAction(opened, "navigate-earning-review");
    await collectSetupAction(opened, "earning-choice", ["on"], "string");
    await collectSetupAction(opened, "earning-save");
    const saved = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(saved).toMatchObject({ source: "database", config: { revision: 1, earning: { enabled: true }, transfer: { mode: "off" }, market: { mode: "closed" } } });
    await expect(admin.$transaction((tx) => getDuskGuildEconomyAuthorityLocked(GUILD_A, tx))).resolves.toEqual(saved);
    await expect(admin.$transaction((tx) => assertDuskGuildEconomyMarketSnapshotForReservation(GUILD_A, 1, tx)))
      .rejects.toBeInstanceOf(DuskGuildEconomyPurchaseConfigChangedError);

    // A server with legacy configuration still cannot write until the import marker exists.
    await expect(updateDuskGuildEconomySettings({ guildId: GUILD_B, expectedRevision: 0, actor: ADMIN_ID, reason: "too early", patch: { accountEligibility: { requireVerifiedAccounts: true } } }))
      .rejects.toBeInstanceOf(DuskGuildEconomySettingsUnavailableError);

    await expect(runDuskEconomySettingsMigration({ actor: "test-operator", reason: "import after a new server saved" }, { POLLING_MODE: "active", POLLING_ENV: "prod", GUILD_ID: GUILD_B } as NodeJS.ProcessEnv))
      .resolves.toMatchObject({ imported: 1, preserved: 0 });
    expect(await getDuskGuildEconomyAuthority(GUILD_A)).toEqual(saved);
  });

  it("enrolls through the actual /duskit entry, preserves an existing balance, and collapses concurrent repeats", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "test enabled earning",
      patch: { earning: { enabled: true, effectiveStartsAt: new Date().toISOString() } },
    });
    const identity = await admin.duskIdentity.create({ data: {} });
    await admin.duskIdentityBinding.create({ data: { discordUserId: "200000000000000031", identityId: identity.id } });
    const wallet = await admin.duskWallet.create({ data: { guildId: GUILD_A, identityId: identity.id, balance: 29 } });
    const legacyEntry = await admin.duskLedgerEntry.create({ data: {
      guildId: GUILD_A, walletId: wallet.walletId, amount: 29, transactionType: "EARNING",
      sourceEventType: "legacy-fixture", sourceEventId: "pre-enrollment", idempotencyKey: "pre-enrollment",
      reason: "Existing balance before deliberate enrollment",
    } });
    const collector = { on: vi.fn() };
    const message = { createMessageComponentCollector: vi.fn(() => collector) };
    const interaction = {
      id: "duskit-entry",
      commandName: "duskit",
      guildId: GUILD_A,
      guild: makeGuild(true),
      user: { id: "200000000000000031" },
      options: { getSubcommand: vi.fn(() => null) },
      deferReply: vi.fn(),
      reply: vi.fn(),
      editReply: vi.fn(),
      fetchReply: vi.fn().mockResolvedValue(message),
    };
    await Duskit.run({} as never, interaction as never, {} as never);
    expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ embeds: expect.any(Array) }));
    const repeats = await Promise.all([
      enrollDuskMember({ guildId: GUILD_A, discordUserId: "200000000000000031" }),
      enrollDuskMember({ guildId: GUILD_A, discordUserId: "200000000000000031" }),
    ]);
    expect(repeats.filter((result) => result.created)).toHaveLength(0);
    expect(await admin.duskGuildEnrollment.count({ where: { guildId: GUILD_A, identityId: identity.id } })).toBe(1);
    expect(await admin.duskWallet.findUnique({ where: { walletId: wallet.walletId } })).toMatchObject({ balance: 29 });
    expect(await admin.duskLedgerEntry.findUnique({ where: { id: legacyEntry.id } })).toMatchObject({ amount: 29 });
  });

  it("isolates enrollment and ordinary versus strict linked-account policy by guild", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    await admin.playerLink.create({ data: { playerTag: "#PYLQ2", discordUserId: "200000000000000041" } });
    await enrollDuskMember({ guildId: GUILD_A, discordUserId: "200000000000000041" });
    expect(await findDuskEnrollment(GUILD_A, "200000000000000041")).not.toBeNull();
    expect(await findDuskEnrollment(GUILD_B, "200000000000000041")).toBeNull();
    expect(await hasEligibleDuskAccount(GUILD_A, "200000000000000041")).toBe(true);
    expect(await hasEligibleDuskAccount(GUILD_B, "200000000000000041")).toBe(true);
    await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "strict policy test",
      patch: { accountEligibility: { requireVerifiedAccounts: true } },
    });
    expect(await hasEligibleDuskAccount(GUILD_A, "200000000000000041")).toBe(false);
    expect(await hasEligibleDuskAccount(GUILD_B, "200000000000000041")).toBe(true);
  });

  it("runs transfer and earning controls through the real private V2 setup collector", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    for (const [tag, name] of [["#P0Y000", "Alpha"], ["#Q0Y000", "Delta"], ["#R0G000", "Gamma"]] as const) {
      await admin.trackedClan.upsert({ where: { tag }, create: { tag, name }, update: { name } });
      await admin.trackedClanGuildConfig.upsert({
        where: { guildId_clanTag: { guildId: GUILD_A, clanTag: tag } },
        create: { guildId: GUILD_A, clanTag: tag },
        update: {},
      });
    }
    vi.spyOn(transferHubService, "surveyQualifyingPairs")
      .mockResolvedValueOnce({
        status: "ok",
        clans: [],
        eligibleAccounts: 1,
        sourceSyncedAt: new Date("2026-12-25T10:00:00.000Z"),
        referenceLastSuccessAt: "2026-12-25T10:00:00.000Z",
        referenceUnavailableReason: null,
        excluded: { account_link_unavailable: 1 },
        participation: { notEnrolled: 0, notOptedIn: 0 },
        actionable: { accounts: 1, pairs: 0 },
        diagnostics: {
          selectedClanCount: 2,
          observedClanCount: 2,
          linkedAccountCount: 2,
          eligibleAccountCount: 1,
          candidatePairCount: 0,
          qualifyingPairCount: 0,
          sameMemberPairCount: 0,
          sameClanPairCount: 0,
          clanReadiness: { confirmed: 2, completeRoster: 2, fullyWeighted: 2 },
          pairRejections: { clan_not_ready: 0, composition_unscorable: 0, composition_regressed: 0, no_similar_roster_gain: 0 },
        },
        pairs: [],
      })
      .mockResolvedValue({
        status: "ok",
        clans: [],
        eligibleAccounts: 2,
        sourceSyncedAt: new Date("2026-12-25T10:00:00.000Z"),
        referenceLastSuccessAt: "2026-12-25T10:00:00.000Z",
        referenceUnavailableReason: null,
        excluded: {},
        participation: { notEnrolled: 0, notOptedIn: 0 },
        actionable: { accounts: 2, pairs: 1 },
        diagnostics: {
          selectedClanCount: 2,
          observedClanCount: 2,
          linkedAccountCount: 2,
          eligibleAccountCount: 2,
          candidatePairCount: 1,
          qualifyingPairCount: 1,
          sameMemberPairCount: 0,
          sameClanPairCount: 0,
          clanReadiness: { confirmed: 2, completeRoster: 2, fullyWeighted: 2 },
          pairRejections: { clan_not_ready: 0, composition_unscorable: 0, composition_regressed: 0, no_similar_roster_gain: 0 },
        },
        pairs: [{ moves: [{ playerTag: "#V0J000", fromClanTag: "#P0Y000", toClanTag: "#Q0Y000" }] }],
      });
    const opened = setupInteraction(true);
    await Dusk.run({} as never, opened.value as never, {} as never);
    await collectSetupAction(opened, "navigate", ["transfer"], "string");
    await collectSetupAction(opened, "transfer-clans", ["#P0Y000", "#Q0Y000"], "string");
    let config = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(config).toMatchObject({ source: "database", config: { revision: 1, transfer: { mode: "preview", clanTags: ["#P0Y000", "#Q0Y000"] } } });

    const noPair = await collectSetupAction(opened, "transfer-preview");
    expect(transferHubService.surveyQualifyingPairs).toHaveBeenCalledWith(GUILD_A, ["#P0Y000", "#Q0Y000"]);
    expect(noPair.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("account link unavailable 1") }));
    expect(noPair.followUp.mock.calls[0][0].content).toContain("1/2 linked accounts pass eligibility");
    expect(noPair.followUp.mock.calls[0][0].content).not.toContain("#V0J000");

    await collectSetupAction(opened, "transfer-preview");
    await collectSetupAction(opened, "transfer-confirm");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(config).toMatchObject({ source: "database", config: { revision: 2, transfer: { mode: "on", paidEnabled: false } } });
    if (config.source !== "database") throw new Error("expected database config");
    const firstStart = config.config.transfer.effectiveStartsAt;
    await collectSetupAction(opened, "transfer-clans", ["#P0Y000", "#R0G000"], "string");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(config).toMatchObject({ source: "database", config: { transfer: { mode: "preview", clanTags: ["#P0Y000", "#R0G000"] } } });
    if (config.source !== "database") throw new Error("expected database config");
    expect(config.config.transfer.effectiveStartsAt).toBe(firstStart);
    await collectSetupAction(opened, "transfer-preview");
    await admin.botSetting.upsert({
      where: { key: "dusk_transfer_hold" },
      create: { key: "dusk_transfer_hold", value: JSON.stringify({ acceptance: { actor: "operator", reason: "fresh platform hold", at: new Date().toISOString() } }) },
      update: { value: JSON.stringify({ acceptance: { actor: "operator", reason: "fresh platform hold", at: new Date().toISOString() } }) },
    });
    const blocked = await collectSetupAction(opened, "transfer-confirm");
    expect(blocked.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("platform transfer hold") }));
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    if (config.source !== "database") throw new Error("expected database config");
    expect(config.config.transfer.mode).toBe("preview");
    await admin.botSetting.delete({ where: { key: "dusk_transfer_hold" } });
    await collectSetupAction(opened, "transfer-preview");
    await collectSetupAction(opened, "transfer-confirm");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    if (config.source !== "database") throw new Error("expected database config");
    const paidClickAt = Date.now();
    await collectSetupAction(opened, "navigate-transfer-paid-review");
    await collectSetupAction(opened, "paid-choice", ["on"], "string");
    await collectSetupAction(opened, "paid-save");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    if (config.source !== "database") throw new Error("expected database config");
    expect(config.config.transfer.paidEnabled).toBe(true);
    expect(Date.parse(config.config.transfer.paidEffectiveStartsAt!)).toBeGreaterThanOrEqual(paidClickAt);
    await collectSetupAction(opened, "transfer-hold");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(config).toMatchObject({ source: "database", config: { transfer: { mode: "off", paidEnabled: false } } });

    await collectSetupAction(opened, "navigate-overview");
    await collectSetupAction(opened, "navigate", ["earning"], "string");
    await collectSetupAction(opened, "navigate-earning-review");
    await collectSetupAction(opened, "earning-choice", ["on"], "string");
    await collectSetupAction(opened, "earning-save");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    if (config.source !== "database") throw new Error("expected database config");
    const firstEarningStart = config.config.earning.effectiveStartsAt;
    await collectSetupAction(opened, "navigate-earning-review");
    await collectSetupAction(opened, "earning-choice", ["off"], "string");
    await collectSetupAction(opened, "earning-save");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    if (config.source !== "database") throw new Error("expected database config");
    expect(config.config.earning.enabled).toBe(false);
    const resumeAt = Date.now();
    await collectSetupAction(opened, "navigate-earning-review");
    await collectSetupAction(opened, "earning-choice", ["on"], "string");
    await collectSetupAction(opened, "earning-save");
    config = await getDuskGuildEconomyAuthority(GUILD_A);
    if (config.source !== "database") throw new Error("expected database config");
    expect(config.config.earning.enabled).toBe(true);
    expect(Date.parse(config.config.earning.effectiveStartsAt!)).toBeGreaterThanOrEqual(resumeAt);
    expect(config.config.earning.effectiveStartsAt).not.toBe(firstEarningStart);
  });

  it("rechecks administrator and guild role permissions, and rejects stale component and modal state", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const blocked = setupInteraction(true, false);
    await Dusk.run({} as never, blocked.value as never, {} as never);
    await collectSetupAction(blocked, "navigate", ["market"], "string");
    await collectSetupAction(blocked, "market-item-select", ["personal-plus-one"], "string");
    const blockedRole = await collectSetupAction(blocked, "market-role", ["300000000000000004"], "role");
    expect(blockedRole.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Manage Roles permission") }));
    expect(await getDuskGuildEconomyAuthority(GUILD_A)).toMatchObject({ source: "database", config: { revision: 0, market: { personalPlusOne: { roleId: null } } } });

    const opened = setupInteraction(true);
    await Dusk.run({} as never, opened.value as never, {} as never);
    const deniedControl = setupClick(opened, "navigate");
    deniedControl.guild = makeGuild(false) as any;
    const collect = opened.collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    if (typeof collect !== "function") throw new Error("setup collector was not registered");
    await collect(deniedControl);
    expect(deniedControl.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Only the verified administrator") }));

    const staleControl = setupClick(opened, "navigate", ["earning"], "string");
    await updateDuskGuildEconomySettings({ guildId: GUILD_A, expectedRevision: 0, actor: ADMIN_ID, reason: "race the open panel", patch: { market: { personalPlusOne: { priceDuskits: 175 } } } });
    await collect(staleControl);
    expect(staleControl.followUp).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("stale") }));
    expect(await getDuskGuildEconomyAuthority(GUILD_A)).toMatchObject({ source: "database", config: { revision: 1, market: { personalPlusOne: { priceDuskits: 175 } } } });

    const modalOpened = setupInteraction(true);
    await Dusk.run({} as never, modalOpened.value as never, {} as never);
    await collectSetupAction(modalOpened, "navigate", ["market"], "string");
    await collectSetupAction(modalOpened, "market-item-select", ["personal-plus-one"], "string");
    await collectSetupAction(modalOpened, "navigate-market-price-review");
    const modalAuthority = await getDuskGuildEconomyAuthority(GUILD_A);
    if (modalAuthority.source !== "database") throw new Error("expected database config");
    const modalRevision = modalAuthority.config.revision;
    const submitted = {
      guildId: GUILD_A,
      guild: modalOpened.guild,
      user: { id: ADMIN_ID },
      fields: { getTextInputValue: () => "200" },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    };
    const modalCollect = modalOpened.collector.on.mock.calls.find(([event]) => event === "collect")?.[1];
    if (typeof modalCollect !== "function") throw new Error("setup collector was not registered");
    const staleModal: any = setupClick(modalOpened, "market-price-enter");
    staleModal.showModal = vi.fn().mockResolvedValue(undefined);
    staleModal.awaitModalSubmit = vi.fn(async () => {
      await updateDuskGuildEconomySettings({ guildId: GUILD_A, expectedRevision: modalRevision, actor: ADMIN_ID, reason: "race the open modal", patch: { market: { personalPlusOne: { priceDuskits: 180 } } } });
      return submitted;
    });
    await modalCollect(staleModal);
    expect(staleModal.showModal).toHaveBeenCalledOnce();
    expect(staleModal.awaitModalSubmit).toHaveBeenCalledOnce();
    expect(submitted.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Settings changed while this price form was open") }));
    expect(await getDuskGuildEconomyAuthority(GUILD_A)).toMatchObject({ source: "database", config: { revision: modalRevision + 1, market: { personalPlusOne: { priceDuskits: 180 } } } });
  });

  it("keeps settings guild-local and rejects stale edits and stale Market reservation snapshots", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const a = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "configure guild A item",
      patch: { market: { personalPlusOne: { enabled: true, roleId: "300000000000000001", priceDuskits: 125 }, mode: "open" } },
    });
    const b = await updateDuskGuildEconomySettings({
      guildId: GUILD_B,
      expectedRevision: 0,
      actor: "200000000000000022",
      reason: "configure guild B item",
      patch: { market: { personalPlusOne: { enabled: true, roleId: "300000000000000002", priceDuskits: 250 }, mode: "open" } },
    });
    expect(a.market.personalPlusOne).toMatchObject({ roleId: "300000000000000001", priceDuskits: 125 });
    expect(b.market.personalPlusOne).toMatchObject({ roleId: "300000000000000002", priceDuskits: 250 });
    await expect(updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "stale edit",
      patch: { market: { mode: "held" } },
    })).rejects.toBeInstanceOf(DuskGuildEconomyStaleRevisionError);

    await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: a.revision,
      actor: ADMIN_ID,
      reason: "change price prospectively",
      patch: { market: { personalPlusOne: { priceDuskits: 300 } } },
    });
    await expect(admin.$transaction((tx) => assertDuskGuildEconomyMarketSnapshotForReservation(GUILD_A, a.revision, tx)))
      .rejects.toBeInstanceOf(DuskGuildEconomyPurchaseConfigChangedError);
    const currentB = await getDuskGuildEconomyAuthority(GUILD_B);
    expect(currentB.source).toBe("database");
    if (currentB.source === "database") expect(currentB.config.market.personalPlusOne.priceDuskits).toBe(250);
  });

  it("starts new earning and paid-transfer admissions at their configured boundary and keeps holds effective", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const at = new Date(Date.now() + 60_000);
    const setup = defaultDuskGuildEconomyConfig(GUILD_A);
    const seeded = await admin.botSetting.create({ data: { key: `dusk_guild_economy:${GUILD_A}`, value: JSON.stringify({ ...setup, revision: 0 }) } });
    expect(seeded.key).toBe(`dusk_guild_economy:${GUILD_A}`);
    const active = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "enable earning and paid transfer preview",
      at,
      patch: {
        earning: { enabled: true, effectiveStartsAt: new Date(at.getTime() - 60_000).toISOString() },
        transfer: { mode: "on", paidEnabled: true, clanTags: ["#ABC123", "#DEF456"], effectiveStartsAt: new Date(at.getTime() - 60_000).toISOString(), paidEffectiveStartsAt: new Date(at.getTime() + 60_000).toISOString() },
      },
    });
    expect(Date.parse(active.earning.effectiveStartsAt!)).toBeGreaterThanOrEqual(at.getTime());
    expect(Date.parse(active.transfer.effectiveStartsAt!)).toBeGreaterThanOrEqual(at.getTime());
    const beforePaidStart = await admin.$transaction((tx) => snapshotTransferRewardTerms(GUILD_A, at, "policy-test", tx));
    expect(beforePaidStart).toMatchObject({ acceptanceEnabled: true, paidRewardAtAcceptance: false, paidRewardStartsAt: null, rewardPolicyVersion: null });
    const paidTerms = await admin.$transaction((tx) => snapshotTransferRewardTerms(GUILD_A, new Date(at.getTime() + 60_001), "policy-test", tx));
    expect(paidTerms).toMatchObject({ acceptanceEnabled: true, paidRewardAtAcceptance: true, rewardPolicyVersion: "policy-test" });
    const held = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: active.revision,
      actor: ADMIN_ID,
      reason: "hold new transfers",
      at: new Date(at.getTime() + 1),
      patch: { transfer: { mode: "off", paidEnabled: false } },
    });
    const heldTerms = await admin.$transaction((tx) => snapshotTransferRewardTerms(GUILD_A, new Date(at.getTime() + 2), "policy-test", tx));
    expect(held.transfer.mode).toBe("off");
    expect(heldTerms.acceptanceEnabled).toBe(false);
  });

  it("imports every configured guild and accepted paid swap atomically, preserving exact legacy starts and operator holds", async () => {
    const start = "2026-12-25T08:00:16.838Z";
    const payoutStart = "2026-12-25T08:05:00.000Z";
    const runtime = {
      POLLING_MODE: "active",
      POLLING_ENV: "prod",
      GUILD_ID: GUILD_A,
      DUSK_EARNING_GUILDS: `${GUILD_A}=${start}`,
      DUSK_PROACTIVE_SWAP_GUILDS: `${GUILD_A}=2026-12-25T09:00:00.000Z`,
      DUSK_TRANSFER_GUILD_CLANS: `${GUILD_A}=#P0Y000,#Q0Y000`,
      DUSK_TRANSFER_ACCEPT_GUILDS: GUILD_A,
      DUSK_TRANSFER_PAYOUT_GUILDS: `${GUILD_A}=${payoutStart}`,
    } as NodeJS.ProcessEnv;
    const acceptedAt = new Date("2026-12-25T08:06:00.000Z");
    const earlierAcceptedAt = new Date("2026-12-25T08:04:59.999Z");
    await trackGuildClans(GUILD_A, ["#P0Y000", "#Q0Y000"]);
    for (const [id, accepted] of [["accepted-in-window", acceptedAt], ["accepted-before-window", earlierAcceptedAt]] as const) {
      await admin.transferSwap.create({
        data: {
          id,
          guildId: GUILD_A,
          status: "ACCEPTED",
          proposerDiscordUserId: "200000000000000031",
          counterpartDiscordUserId: "200000000000000032",
          referenceGenerationId: "approved-reference",
          proposalExpiresAt: new Date("2026-12-27T00:00:00.000Z"),
          acceptedAt: accepted,
        },
      });
    }
    await admin.botSetting.create({ data: { key: "dusk_transfer_hold", value: JSON.stringify({ offers: { actor: "operator", reason: "platform hold", at: start } }) } });
    await admin.botSetting.create({ data: { key: `dusk_market_purchase_control:${GUILD_A}`, value: JSON.stringify({ mode: "held", actor: "operator", reason: "platform hold", at: start }) } });

    await expect(runDuskEconomySettingsMigration({ actor: "test-operator", reason: "atomic import scenario" }, runtime))
      .resolves.toMatchObject({ imported: 1, preserved: 0, paidSwapsBackfilled: 1 });
    const imported = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(imported.source).toBe("database");
    if (imported.source !== "database") throw new Error("expected imported database authority");
    expect(imported.config.earning).toEqual({ enabled: true, effectiveStartsAt: start });
    expect(imported.config.proactiveSwap).toEqual({ enabled: true, effectiveStartsAt: "2026-12-25T09:00:00.000Z" });
    expect(imported.config.transfer).toMatchObject({ mode: "on", paidEnabled: true, paidEffectiveStartsAt: payoutStart, clanTags: ["#P0Y000", "#Q0Y000"] });
    expect(imported.config.market).toMatchObject({ mode: "closed", personalPlusOne: { enabled: false, roleId: null, priceDuskits: 100 } });
    expect(await admin.transferSwap.findUniqueOrThrow({ where: { id: "accepted-in-window" } })).toMatchObject({ paidRewardAtAcceptance: true, rewardPolicyVersion: "transfer-v1", paidRewardStartsAt: new Date(payoutStart) });
    expect(await admin.transferSwap.findUniqueOrThrow({ where: { id: "accepted-before-window" } })).toMatchObject({ paidRewardAtAcceptance: false, rewardPolicyVersion: null, paidRewardStartsAt: null });
    expect(await admin.botSetting.findUniqueOrThrow({ where: { key: "dusk_transfer_hold" } })).toMatchObject({ value: expect.stringContaining("platform hold") });
    expect(await admin.botSetting.findUniqueOrThrow({ where: { key: `dusk_market_purchase_control:${GUILD_A}` } })).toMatchObject({ value: expect.stringContaining('"mode":"held"') });

    const laterLegacy = { ...runtime, DUSK_EARNING_GUILDS: `${GUILD_B}=2026-12-25T08:00:16.838Z` };
    const missingGuild = await getDuskGuildEconomyAuthority(GUILD_B, admin);
    expect(missingGuild).toMatchObject({ source: "database", config: { earning: { enabled: false, effectiveStartsAt: null }, transfer: { mode: "off" } } });
    expect(await getDuskGuildEconomyAuthority(GUILD_B, admin)).not.toMatchObject({ source: "legacy" });
    await expect(runDuskEconomySettingsMigration({ actor: "test-operator", reason: "repeat" }, laterLegacy)).rejects.toThrow("already recorded");
  });

  it("imports the exact prior earning boundary while leaving previously off routes and prices closed", async () => {
    const start = "2026-12-25T08:00:16.838Z";
    const runtime = {
      POLLING_MODE: "active",
      POLLING_ENV: "prod",
      GUILD_ID: GUILD_A,
      DUSK_EARNING_GUILDS: `${GUILD_A}=${start}`,
    } as NodeJS.ProcessEnv;
    await runDuskEconomySettingsMigration({ actor: "test-operator", reason: "preserve verified boundary" }, runtime);
    const authority = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(authority.source).toBe("database");
    if (authority.source !== "database") throw new Error("expected imported database authority");
    expect(authority.config.earning).toEqual({ enabled: true, effectiveStartsAt: start });
    expect(authority.config.proactiveSwap).toEqual({ enabled: false, effectiveStartsAt: null });
    expect(authority.config.transfer).toEqual({ mode: "off", paidEnabled: false, clanTags: [], effectiveStartsAt: null, paidEffectiveStartsAt: null });
    expect(authority.config.market).toMatchObject({ mode: "closed", personalPlusOne: { enabled: false, roleId: null, priceDuskits: 100 } });
  });

  it("preserves a durable earning hold and its effective boundary during legacy cutover", async () => {
    const heldStart = "2026-12-25T07:30:00.000Z";
    const runtime = {
      POLLING_MODE: "active",
      POLLING_ENV: "prod",
      GUILD_ID: GUILD_A,
      DUSK_EARNING_GUILDS: `${GUILD_A}=2026-12-25T08:00:16.838Z`,
      DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD_A,
    } as NodeJS.ProcessEnv;
    await admin.botSetting.create({ data: { key: `dusk_earning_runtime_control:${GUILD_A}`, value: JSON.stringify({
      version: 1,
      enabled: false,
      effectiveStartsAt: heldStart,
      updatedAt: heldStart,
      actor: "operator",
      reason: "preserve prior hold",
      audit: [{ action: "held", actor: "operator", reason: "preserve prior hold", at: heldStart, effectiveStartsAt: heldStart }],
    }) } });
    await runDuskEconomySettingsMigration({ actor: "test-operator", reason: "preserve held earning state" }, runtime);
    const authority = await getDuskGuildEconomyAuthority(GUILD_A);
    expect(authority).toMatchObject({ source: "database", config: { earning: { enabled: false, effectiveStartsAt: heldStart } } });
    expect(await admin.botSetting.findUniqueOrThrow({ where: { key: `dusk_earning_runtime_control:${GUILD_A}` } })).toMatchObject({ value: expect.stringContaining("preserve prior hold") });
  });

  it("keeps pre-marker rows inert and rolls back all earlier guild and swap writes on a later conflict", async () => {
    const staged = { ...defaultDuskGuildEconomyConfig(GUILD_A), revision: 0 };
    await admin.botSetting.create({ data: { key: `dusk_guild_economy:${GUILD_A}`, value: JSON.stringify(staged) } });
    expect(await getDuskGuildEconomyAuthority(GUILD_A, admin, { GUILD_ID: GUILD_A })).toEqual({ source: "legacy" });
    await admin.botSetting.delete({ where: { key: `dusk_guild_economy:${GUILD_A}` } });

    const start = "2026-12-25T08:00:16.838Z";
    const runtime = {
      POLLING_MODE: "active",
      POLLING_ENV: "prod",
      GUILD_ID: GUILD_A,
      DUSK_EARNING_GUILDS: `${GUILD_A}=${start},${GUILD_B}=${start}`,
      DUSK_TRANSFER_GUILD_CLANS: `${GUILD_A}=#P0Y000,#Q0Y000`,
      DUSK_TRANSFER_ACCEPT_GUILDS: GUILD_A,
      DUSK_TRANSFER_PAYOUT_GUILDS: `${GUILD_A}=2026-12-25T08:00:00.000Z`,
    } as NodeJS.ProcessEnv;
    await trackGuildClans(GUILD_A, ["#P0Y000", "#Q0Y000"]);
    await admin.transferSwap.create({
      data: {
        id: "rollback-accepted-swap",
        guildId: GUILD_A,
        status: "ACCEPTED",
        proposerDiscordUserId: "200000000000000031",
        counterpartDiscordUserId: "200000000000000032",
        referenceGenerationId: "approved-reference",
        proposalExpiresAt: new Date("2026-12-27T00:00:00.000Z"),
        acceptedAt: new Date("2026-12-25T08:01:00.000Z"),
      },
    });
    await admin.botSetting.create({ data: { key: `dusk_guild_economy:${GUILD_B}`, value: JSON.stringify({ ...defaultDuskGuildEconomyConfig(GUILD_B), revision: 1 }) } });

    await expect(runDuskEconomySettingsMigration({ actor: "test-operator", reason: "force later-guild conflict" }, runtime)).rejects.toThrow("conflicts");
    expect(await admin.botSetting.findUnique({ where: { key: `dusk_guild_economy:${GUILD_A}` } })).toBeNull();
    expect(await admin.botSetting.findUnique({ where: { key: "dusk_guild_economy_authority" } })).toBeNull();
    expect(await admin.transferSwap.findUniqueOrThrow({ where: { id: "rollback-accepted-swap" } })).toMatchObject({ paidRewardAtAcceptance: false, rewardPolicyVersion: null });
  });

  it("serializes competing imports, rejects malformed legacy lists without writes, and keeps post-cutover legacy enables inert", async () => {
    const runtime = {
      POLLING_MODE: "active",
      POLLING_ENV: "prod",
      GUILD_ID: GUILD_A,
      DUSK_EARNING_GUILDS: `${GUILD_A}=2026-12-25T08:00:16.838Z`,
    } as NodeJS.ProcessEnv;
    const malformed = { ...runtime, DUSK_EARNING_GUILDS: `${GUILD_A}=not-a-date` };
    await expect(runDuskEconomySettingsMigration({ actor: "test-operator", reason: "malformed list" }, malformed)).rejects.toThrow("malformed");
    expect(await admin.botSetting.count()).toBe(0);

    const results = await Promise.allSettled([
      runDuskEconomySettingsMigration({ actor: "test-operator-a", reason: "concurrent import A" }, runtime),
      runDuskEconomySettingsMigration({ actor: "test-operator-b", reason: "concurrent import B" }, runtime),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const withLegacyGuild = { ...runtime, DUSK_EARNING_GUILDS: `${GUILD_B}=2026-12-25T08:00:16.838Z` };
    const authority = await getDuskGuildEconomyAuthority(GUILD_B, admin);
    expect(authority).toMatchObject({ source: "database", config: { earning: { enabled: false, effectiveStartsAt: null } } });
    expect(await admin.botSetting.findUnique({ where: { key: `dusk_guild_economy:${GUILD_B}` } })).toBeNull();
    expect(await findEffectiveDuskEarningProgram(GUILD_B, withLegacyGuild)).toBeNull();
    await expect(runDuskEconomySettingsMigration({ actor: "test-operator", reason: "repeat" }, withLegacyGuild)).rejects.toThrow("already recorded");
  });

  it("keeps a pending Market reservation's original price and role through later edits and a local hold", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const config = await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "open supported item",
      patch: { market: { mode: "open", personalPlusOne: { enabled: true, priceDuskits: 125, roleId: "300000000000000001" } } },
    });
    await duskLedgerService.recordEarning({
      guildId: GUILD_A,
      discordUserId: ADMIN_ID,
      amount: 500,
      sourceEventType: "test-funding",
      sourceEventId: "market-snapshot-funding",
      idempotencyKey: "market-snapshot-funding",
      reason: "synthetic test funding",
    });
    let reads = 0;
    const roles = {
      grantProblem: vi.fn(async (roleId: string) => roleId === "300000000000000001" ? null : "wrong role"),
      read: vi.fn(async () => ++reads === 1 ? "absent" as const : reads === 2 ? "unknown" as const : "present" as const),
      grant: vi.fn().mockResolvedValue("accepted" as const),
    };
    const service = new DuskEntitlementService({
      env: { POLLING_MODE: "active", POLLING_ENV: "prod" },
      eligibilityProvider: { evaluate: async () => ({ status: "eligible" }) },
    });
    await expect(service.purchase({ guildId: GUILD_A, discordUserId: ADMIN_ID, requestId: "snapshot-reservation", expectedConfigRevision: config.revision, roles }))
      .resolves.toMatchObject({ status: "pending" });
    const entitlement = await admin.duskEntitlement.findFirstOrThrow({ where: { requestId: "snapshot-reservation" } });
    expect(entitlement).toMatchObject({ roleId: "300000000000000001" });
    const reservation = await admin.duskWalletReservation.findUniqueOrThrow({ where: { id: entitlement.reservationId } });
    expect(reservation.amount).toBe(125);

    await updateDuskGuildEconomySettings({
      guildId: GUILD_A,
      expectedRevision: config.revision,
      actor: ADMIN_ID,
      reason: "prospective item edit and local hold",
      patch: { market: { mode: "held", personalPlusOne: { priceDuskits: 300, roleId: "300000000000000002" } } },
    });
    await expect(service.purchase({ guildId: GUILD_A, discordUserId: ADMIN_ID, requestId: "resume-snapshot", roles }))
      .resolves.toMatchObject({ status: "delivered" });
    expect(roles.grantProblem).toHaveBeenNthCalledWith(1, "300000000000000001");
    expect(await admin.duskEntitlement.findUniqueOrThrow({ where: { id: entitlement.id } })).toMatchObject({ state: "ACTIVE", roleId: "300000000000000001" });
    expect(await duskLedgerService.getBalanceSummary(GUILD_A, ADMIN_ID)).toMatchObject({ balance: 375, reserved: 0, available: 375 });
  });

  it("rejects a Market confirmation whose guild price revision changes during eligibility", async () => {
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "test database authority", expectedImportedGuilds: [] });
    const config = await updateDuskGuildEconomySettings({
      guildId: GUILD_B,
      expectedRevision: 0,
      actor: ADMIN_ID,
      reason: "open supported item",
      patch: { market: { mode: "open", personalPlusOne: { enabled: true, priceDuskits: 100, roleId: "300000000000000003" } } },
    });
    await duskLedgerService.recordEarning({
      guildId: GUILD_B,
      discordUserId: ADMIN_ID,
      amount: 500,
      sourceEventType: "test-funding",
      sourceEventId: "market-stale-funding",
      idempotencyKey: "market-stale-funding",
      reason: "synthetic test funding",
    });
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    const service = new DuskEntitlementService({
      env: { POLLING_MODE: "active", POLLING_ENV: "prod" },
      eligibilityProvider: { evaluate: async () => { arrived(); await gate; return { status: "eligible" }; } },
    });
    const roles = { grantProblem: vi.fn().mockResolvedValue(null), read: vi.fn().mockResolvedValue("absent" as const), grant: vi.fn().mockResolvedValue("accepted" as const) };
    const purchase = service.purchase({ guildId: GUILD_B, discordUserId: ADMIN_ID, requestId: "stale-market-confirm", expectedConfigRevision: config.revision, roles });
    await waiting;
    await updateDuskGuildEconomySettings({
      guildId: GUILD_B,
      expectedRevision: config.revision,
      actor: ADMIN_ID,
      reason: "change price during purchase confirmation",
      patch: { market: { personalPlusOne: { priceDuskits: 101 } } },
    });
    release();
    await expect(purchase).resolves.toMatchObject({ status: "unavailable", reason: expect.stringContaining("settings changed") });
    expect(await admin.duskEntitlement.count({ where: { guildId: GUILD_B } })).toBe(0);
    expect(await duskLedgerService.getBalanceSummary(GUILD_B, ADMIN_ID)).toMatchObject({ balance: 500, reserved: 0, available: 500 });
  });
});

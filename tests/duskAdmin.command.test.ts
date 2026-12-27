import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildHistoryControls, DuskAdmin, hasDuskAdministratorPermission, isDuskMutationRuntimeAllowed } from "../src/commands/DuskAdmin";
import { Commands } from "../src/Commands";
import { DuskLedgerAmbiguousOutcomeError, duskLedgerService } from "../src/services/DuskLedgerService";
import { hasPermissionTargetForCommand } from "../src/services/CommandPermissionService";
import { DUSKIT_EMOJI_ID, DUSKIT_EMOJI_NAME, DUSKIT_EMOJI_MARKUP } from "../src/helper/duskitsDisplay";

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    guildId: "guild-1",
    walletId: "wallet-1",
    amount: 10,
    transactionType: "EARNING",
    beneficiaryMode: "SINGLE_RECIPIENT",
    beneficiaryIdentityId: null,
    sourceEventType: "unknown-source",
    sourceEventId: "source-1",
    idempotencyKey: "request-1",
    policyVersion: "policy-v1",
    reason: "verified work",
    actorIdentityId: "22222222-2222-4222-8222-222222222222",
    reversalOfId: null,
    createdAt: new Date("2026-11-12T20:00:00.000Z"),
    policy: null,
    sourceEventClaim: null,
    reversalOf: null,
    reversals: [],
    ...overrides,
  } as any;
}

function makeMaximumLengthEntry(index: number) {
  return makeEntry({
    id: `entry-${index}-${"e".repeat(90)}`,
    sourceEventType: `source-type-${"s".repeat(60)}`,
    sourceEventId: `source-${"i".repeat(100)}-${index}`,
    policyVersion: `policy-${"p".repeat(55)}`,
    reason: `verified qualifying work ${"reason-detail ".repeat(30)}`,
    actorDiscordUserId: `actor-${"a".repeat(70)}`,
    reversalOfId: `original-${"o".repeat(70)}`,
    reversals: [
      { id: `reversal-${"r".repeat(140)}-${index}` },
    ],
  });
}

function makeMaximumLengthReversal(index: number) {
  return {
    id: `request-${index}-${"q".repeat(90)}`,
    guildId: "guild-1",
    walletId: "wallet-1",
    originalEntryId: `entry-${index}-${"e".repeat(70)}`,
    requestedAmount: 10,
    sourceEventType: `source-type-${"s".repeat(55)}`,
    sourceEventId: `source-${"i".repeat(100)}-${index}`,
    idempotencyKey: `request-key-${index}`,
    policyVersion: `policy-${"p".repeat(55)}`,
    reason: `reversal reason ${"reason-detail ".repeat(30)}`,
    actorIdentityId: "33333333-3333-4333-8333-333333333333",
    createdAt: new Date("2026-11-12T20:00:00.000Z"),
    originalEntry: {
      id: `entry-${index}-${"e".repeat(70)}`,
      amount: 10,
      transactionType: "EARNING",
      reason: `original reason ${"original-detail ".repeat(30)}`,
      createdAt: new Date("2026-11-12T20:00:00.000Z"),
    },
    resolution: {
      id: `resolution-${index}`,
      resolutionType: "REJECTED",
      actorIdentityId: "44444444-4444-4444-8444-444444444444",
      reason: `review reason ${"review-detail ".repeat(30)}`,
      resolutionEntryId: `resolution-entry-${"x".repeat(70)}`,
      createdAt: new Date("2026-11-12T20:00:00.000Z"),
    },
  } as any;
}

function embedCharacterCount(embed: any): number {
  const data = embed.toJSON();
  return [
    data.title,
    data.description,
    data.footer?.text,
    data.author?.name,
    ...(data.fields ?? []).flatMap((field: { name: string; value: string }) => [field.name, field.value]),
  ].reduce((total: number, value: string | undefined) => total + (value?.length ?? 0), 0);
}

function expectEmbedWithinDiscordLimits(embed: any): void {
  const data = embed.toJSON();
  expect(embedCharacterCount(embed)).toBeLessThanOrEqual(6000);
  expect(data.fields?.every((field: { value: string }) => field.value.length <= 1024)).toBe(true);
}

/** A component is acknowledged first; the same message is then edited through editReply. */
function acknowledgeable() {
  const update = vi.fn();
  return { update, editReply: update, deferUpdate: vi.fn(async () => undefined), followUp: vi.fn().mockResolvedValue(undefined) };
}

function makeButtonComponent(interaction: any, customId: string) {
  // After an acknowledgement the same message is edited through editReply.
  const update = vi.fn();
  return {
    customId,
    user: { id: "admin-1" },
    guildId: "guild-1",
    guild: interaction.guild,
    member: { roles: [] },
    memberPermissions: { has: vi.fn(() => true) },
    inGuild: () => true,
    isStringSelectMenu: () => false,
    isButton: () => true,
    reply: vi.fn(),
    update,
    editReply: update,
    deferUpdate: vi.fn(async function (this: { deferred: boolean }) {
      this.deferred = true;
    }),
    followUp: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  };
}

function enableDuskMutationRuntime(): void {
  vi.stubEnv("POLLING_MODE", "active");
  vi.stubEnv("POLLING_ENV", "prod");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DUSK_WALLET_MUTATIONS_ENABLED", "true");
}

function makeInteraction(input: { admin?: boolean; memberPresent?: boolean } = {}) {
  const handlers = new Map<string, (value: any) => Promise<void> | void>();
  const collector = {
    stop: vi.fn(),
    on: vi.fn((event: string, callback: (value: any) => Promise<void> | void) => {
      handlers.set(event, callback);
      return collector;
    }),
  };
  const message = {
    createMessageComponentCollector: vi.fn(() => collector),
  };
  const interaction: any = {
    id: "audit-interaction-1",
    commandName: "dusk-admin",
    guildId: "guild-1",
    guild: {
      id: "guild-1",
      members: {
        fetch: vi.fn().mockResolvedValue({
          id: "member-1",
          displayName: "Target Member",
          user: { username: "target" },
        }),
      },
    },
    user: { id: "admin-1" },
    member: input.memberPresent === false ? null : { roles: [] },
    memberPermissions: input.memberPresent === false
      ? null
      : { has: vi.fn(() => input.admin !== false) },
    deferred: false,
    replied: false,
    inGuild: () => true,
    options: {
      getSubcommand: vi.fn(() => "audit"),
      getUser: vi.fn(() => ({ id: "member-1" })),
      getInteger: vi.fn(() => 5),
      getString: vi.fn((name: string) => ({
        reason: "technical correction",
        "source-type": "incident",
        "source-id": "case-1",
        "idempotency-key": "case-1-adjust",
        transaction: "entry-1",
        request: "pending-1",
        action: "apply",
      } as Record<string, string>)[name] ?? "value"),
    },
    reply: vi.fn(async () => {
      interaction.replied = true;
    }),
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply: vi.fn().mockResolvedValue(message),
  };
  return { interaction, collector, handlers };
}

describe("/dusk-admin audit", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 35, reserved: 0, available: 35 });
    vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(80);
    vi.spyOn(duskLedgerService, "listAuditEntryPage").mockResolvedValue({
      entries: [makeEntry()],
      hasMore: false,
      nextCursor: null,
    });
    vi.spyOn(duskLedgerService, "listReversalRequests").mockResolvedValue([]);
    vi.spyOn(duskLedgerService, "recordCorrection");
    vi.spyOn(duskLedgerService, "reverse");
    vi.spyOn(duskLedgerService, "resolvePendingReversal");
    vi.spyOn(duskLedgerService, "getReversalRequest");
    vi.spyOn(duskLedgerService, "getSourceEventAudit").mockResolvedValue({
      entry: {
        id: "entry-1",
        walletId: "member-1",
        sourceEventType: "unknown-source",
        sourceEventId: "source-1",
        attribution: null,
      },
      sourceEvent: null,
      claims: [],
      claimRecordedForEntry: false,
      claimsTotal: 0,
      claimsSampleTruncated: false,
      policy: null,
      operationalEvidence: {
        status: "UNKNOWN",
        owner: null,
        summary: "No supported operational evidence owner is registered for this source type.",
        record: null,
      },
    });
  });

  it("registers a separate fixed-private administrator audit target", () => {
    expect(Commands.find((command) => command.name === "dusk-admin")).toBe(DuskAdmin);
    expect(hasPermissionTargetForCommand("dusk-admin")).toBe(true);
    expect(hasPermissionTargetForCommand("dusk-admin:audit")).toBe(true);
    expect(hasPermissionTargetForCommand("dusk-admin:adjust")).toBe(true);
    expect(hasPermissionTargetForCommand("dusk-admin:reverse")).toBe(true);
    expect(hasPermissionTargetForCommand("dusk-admin:resolve")).toBe(true);
    expect(hasPermissionTargetForCommand("dusk-admin:reconcile")).toBe(true);
    expect(hasPermissionTargetForCommand("dusk-admin:consume-win")).toBe(true);
    expect(DuskAdmin.suppressVisibilityOption).toBe(true);
    expect(DuskAdmin.options?.map((option) => option.name)).toEqual([
      "audit",
      "adjust",
      "reverse",
      "resolve",
      "reconcile",
      "consume-win",
    ]);
  });

  it("serializes administrator history option emoji separately from its readable label", () => {
    const page = { entries: [makeEntry()], hasMore: false, nextCursor: null } as any;
    const controls = buildHistoryControls("dusk-admin:test", 1, page, DUSKIT_EMOJI_MARKUP);
    const option = controls[1]!.toJSON().components[0]!.options![0]!;

    expect(option.label).toBe("EARNING +10");
    expect(option.emoji).toEqual({ id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME });
    expect(JSON.stringify(option)).not.toContain(DUSKIT_EMOJI_MARKUP);

    const fallback = buildHistoryControls("dusk-admin:test", 1, page, null)[1]!.toJSON().components[0]!.options![0]!;
    expect(fallback.label).toBe("EARNING +10 Duskits");
    expect(fallback.emoji).toBeUndefined();
  });

  it("fails closed for a clan leader or missing permission evidence", async () => {
    const roleWhitelisted = makeInteraction({ admin: false });
    await DuskAdmin.run({} as any, roleWhitelisted.interaction, {} as any);
    expect(roleWhitelisted.interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
    expect(duskLedgerService.getBalanceSummary).not.toHaveBeenCalled();

    const missingMember = makeInteraction({ memberPresent: false });
    expect(hasDuskAdministratorPermission(missingMember.interaction)).toBe(false);
    await DuskAdmin.run({} as any, missingMember.interaction, {} as any);
    expect(missingMember.interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("audits only a verified current guild member and never exposes a post button", async () => {
    const { interaction } = makeInteraction({ admin: true });
    await DuskAdmin.run({} as any, interaction, {} as any);

    expect(interaction.guild.members.fetch).toHaveBeenCalledWith({ user: "member-1", force: true });
    expect(duskLedgerService.getBalanceSummary).toHaveBeenCalledWith("guild-1", "member-1");
    expect(duskLedgerService.getLifetimeEarned).toHaveBeenCalledWith("guild-1", "member-1");
    expect(duskLedgerService.listAuditEntryPage).toHaveBeenCalledWith("guild-1", "member-1", null, 5);
    expect(duskLedgerService.listReversalRequests).toHaveBeenCalledWith("guild-1", "member-1", 50);
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    const response = interaction.editReply.mock.calls[0][0];
    expect(response.allowedMentions).toEqual({ parse: [] });
    expect(response.components.flatMap((row: any) => row.components.map((component: any) => component.data.label))).not.toContain("Post to Channel");
  });

  it("revalidates the invoking administrator on every component interaction", async () => {
    const { interaction, handlers } = makeInteraction({ admin: true });
    await DuskAdmin.run({} as any, interaction, {} as any);
    const collect = handlers.get("collect");
    expect(collect).toBeTypeOf("function");

    const staleButton = {
      customId: "dusk-admin:audit-interaction-1:history",
      user: { id: "admin-1" },
      guildId: "guild-1",
      guild: interaction.guild,
      member: { roles: [] },
      memberPermissions: { has: vi.fn(() => false) },
      inGuild: () => true,
      isStringSelectMenu: () => false,
      isButton: () => true,
      reply: vi.fn(),
      ...acknowledgeable(),
      replied: false,
      deferred: false,
    };
    await collect?.(staleButton);
    expect(staleButton.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(staleButton.update).not.toHaveBeenCalled();

    const validButton = {
      ...staleButton,
      memberPermissions: { has: vi.fn(() => true) },
      reply: vi.fn(),
      ...acknowledgeable(),
    };
    await collect?.(validButton);
    expect(duskLedgerService.listAuditEntryPage).toHaveBeenCalledWith("guild-1", "member-1", null, 8);
    expect(validButton.update).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [] } }));
  });

  it("keeps source references distinct from unsupported operational proof", async () => {
    const { interaction, handlers } = makeInteraction({ admin: true });
    await DuskAdmin.run({} as any, interaction, {} as any);
    const collect = handlers.get("collect");
    const select = {
      customId: "dusk-admin:audit-interaction-1:source",
      values: ["entry-1"],
      user: { id: "admin-1" },
      guildId: "guild-1",
      guild: interaction.guild,
      member: { roles: [] },
      memberPermissions: { has: vi.fn(() => true) },
      inGuild: () => true,
      isStringSelectMenu: () => true,
      isButton: () => false,
      reply: vi.fn(),
      ...acknowledgeable(),
      replied: false,
      deferred: false,
    };
    await collect?.(select);
    expect(duskLedgerService.getSourceEventAudit).toHaveBeenCalledWith("guild-1", "member-1", "entry-1");
    const embed = select.update.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Operational evidence", value: expect.stringContaining("UNKNOWN") }),
      expect.objectContaining({ name: "Ledger source reference", value: expect.stringContaining("not proof") }),
    ]));
  });

  it("fails closed when a forced membership refresh no longer returns the selected member", async () => {
    const { interaction } = makeInteraction({ admin: true });
    interaction.guild.members.fetch.mockResolvedValue(null);

    await DuskAdmin.run({} as any, interaction, {} as any);

    expect(interaction.guild.members.fetch).toHaveBeenCalledWith({ user: "member-1", force: true });
    expect(duskLedgerService.getBalanceSummary).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("could not verify"),
        ephemeral: true,
      }),
    );
  });

  it("keeps the complete long claims field within Discord's field limit", async () => {
    const { interaction, handlers } = makeInteraction({ admin: true });
    await DuskAdmin.run({} as any, interaction, {} as any);
    const collect = handlers.get("collect");
    const claims = Array.from({ length: 100 }, (_, index) => ({
      id: `claim-${index}`,
      beneficiaryKey: `beneficiary-${"x".repeat(120)}-${index}`,
      walletId: index === 0 ? "member-1" : `other-wallet-${index}`,
      ledgerEntryId: `entry-${index}`,
      createdAt: new Date("2026-11-12T20:00:00.000Z"),
    }));
    vi.mocked(duskLedgerService.getSourceEventAudit).mockResolvedValue({
      entry: {
        id: "entry-1",
        walletId: "member-1",
        sourceEventType: "unknown-source",
        sourceEventId: "source-1",
        attribution: null,
      },
      sourceEvent: null,
      claims,
      claimRecordedForEntry: true,
      claimsTotal: 101,
      claimsSampleTruncated: true,
      policy: null,
      operationalEvidence: {
        status: "UNKNOWN",
        owner: null,
        summary: "No supported operational evidence owner is registered for this source type.",
        record: null,
      },
    });
    const select = {
      customId: "dusk-admin:audit-interaction-1:source",
      values: ["entry-1"],
      user: { id: "admin-1" },
      guildId: "guild-1",
      guild: interaction.guild,
      member: { roles: [] },
      memberPermissions: { has: vi.fn(() => true) },
      inGuild: () => true,
      isStringSelectMenu: () => true,
      isButton: () => false,
      reply: vi.fn(),
      ...acknowledgeable(),
      replied: false,
      deferred: false,
    };

    await collect?.(select);

    const embed = select.update.mock.calls[0][0].embeds[0].toJSON();
    expect(embed.fields.every((field: { value: string }) => field.value.length <= 1024)).toBe(true);
    const claimsField = embed.fields.find((field: { name: string }) => field.name === "Source-event claims");
    expect(claimsField?.value).toContain("Sample: 100 of 101 claim(s)");
    expect(claimsField?.value).toContain("not shown in this bounded sample");
  });

  it("bounds wallet, history, and reversal embeds with eight maximum-length rows", async () => {
    const entries = Array.from({ length: 8 }, (_, index) => makeMaximumLengthEntry(index));
    const reversals = Array.from({ length: 8 }, (_, index) => makeMaximumLengthReversal(index));
    vi.mocked(duskLedgerService.listAuditEntryPage).mockResolvedValue({
      entries,
      hasMore: false,
      nextCursor: null,
    });
    vi.mocked(duskLedgerService.listReversalRequests).mockResolvedValue(reversals);
    const { interaction, handlers } = makeInteraction({ admin: true });

    await DuskAdmin.run({} as any, interaction, {} as any);
    expectEmbedWithinDiscordLimits(interaction.editReply.mock.calls[0][0].embeds[0]);

    const collect = handlers.get("collect");
    const historyButton = makeButtonComponent(interaction, "dusk-admin:audit-interaction-1:history");
    await collect?.(historyButton);
    expectEmbedWithinDiscordLimits(historyButton.update.mock.calls[0][0].embeds[0]);

    const reversalButton = makeButtonComponent(interaction, "dusk-admin:audit-interaction-1:reversals");
    await collect?.(reversalButton);
    expectEmbedWithinDiscordLimits(reversalButton.update.mock.calls[0][0].embeds[0]);
  });

  it("previews and confirms a private signed correction with actor and durable provenance", async () => {
    enableDuskMutationRuntime();
    const { interaction, handlers } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("adjust");
    interaction.options.getInteger.mockReturnValue(-5);
    interaction.options.getString.mockImplementation((name: string) => ({
      reason: "duplicate technical charge",
      "source-type": "incident",
      "source-id": "case-123",
      "idempotency-key": "case-123-adjust",
    } as Record<string, string>)[name]);
    const recordCorrection = vi.mocked(duskLedgerService.recordCorrection);
    recordCorrection.mockResolvedValue({
      outcome: "applied",
      entry: makeEntry({ id: "correction-1", amount: -5, transactionType: "CORRECTION" }),
      balance: 30,
      duplicate: false,
    } as any);

    await DuskAdmin.run({} as any, interaction, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      components: expect.any(Array),
      content: expect.stringContaining("Confirm technical Duskits adjustment"),
    }));
    expect(interaction.editReply.mock.calls[0][0].content).not.toContain("Post to Channel");
    const collect = handlers.get("collect");
    const confirm = makeButtonComponent(interaction, "dusk-admin:mutation:audit-interaction-1:confirm");
    await collect?.(confirm);

    expect(recordCorrection).toHaveBeenCalledWith(expect.objectContaining({
      discordUserId: "member-1",
      amount: -5,
      sourceEventType: "admin-adjust",
      sourceEventId: "audit-interaction-1",
      idempotencyKey: "admin-adjust:audit-interaction-1",
      actorDiscordUserId: "admin-1",
      reason: "duplicate technical charge",
    }));
    expect(confirm.update).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("correction applied"),
      components: [],
    }));
  });

  it("rejects an unauthorized mutation callback and never invokes the ledger", async () => {
    enableDuskMutationRuntime();
    const { interaction, handlers } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("reverse");
    await DuskAdmin.run({} as any, interaction, {} as any);

    const collect = handlers.get("collect");
    const unauthorized = makeButtonComponent(interaction, "dusk-admin:mutation:audit-interaction-1:confirm");
    unauthorized.memberPermissions = { has: vi.fn(() => false) };
    await collect?.(unauthorized);

    expect(unauthorized.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(duskLedgerService.reverse).not.toHaveBeenCalled();
    expect(unauthorized.update).not.toHaveBeenCalled();
  });

  it("guards wallet mutations in mirror mode", async () => {
    enableDuskMutationRuntime();
    vi.stubEnv("POLLING_MODE", "mirror");
    const { interaction } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("adjust");

    await DuskAdmin.run({} as any, interaction, {} as any);

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("outside the explicitly enabled active production runtime"),
      ephemeral: true,
    }));
    expect(duskLedgerService.recordCorrection).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("fails closed unless active production and the separate mutation gate are explicit", () => {
    const base = {
      POLLING_MODE: "active",
      POLLING_ENV: "prod",
      DUSK_WALLET_MUTATIONS_ENABLED: "true",
    };
    expect(isDuskMutationRuntimeAllowed(base)).toBe(true);
    expect(isDuskMutationRuntimeAllowed({ ...base, DUSK_WALLET_MUTATIONS_ENABLED: undefined })).toBe(false);
    expect(isDuskMutationRuntimeAllowed({ ...base, POLLING_MODE: "mirror" })).toBe(false);
    expect(isDuskMutationRuntimeAllowed({ ...base, POLLING_ENV: "staging" })).toBe(false);
    expect(isDuskMutationRuntimeAllowed({ ...base, POLLING_ENV: "dev" })).toBe(false);
    expect(isDuskMutationRuntimeAllowed({ POLLING_MODE: "active", DUSK_WALLET_MUTATIONS_ENABLED: "true" })).toBe(false);
    expect(isDuskMutationRuntimeAllowed({ ...base, NODE_ENV: "development" })).toBe(false);
    expect(isDuskMutationRuntimeAllowed({ ...base, DEPLOY_ENV: "unknown" })).toBe(false);
  });

  it("rechecks the runtime gate immediately before confirmation-time mutation", async () => {
    enableDuskMutationRuntime();
    const { interaction, handlers } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("adjust");
    const recordCorrection = vi.mocked(duskLedgerService.recordCorrection);

    await DuskAdmin.run({} as any, interaction, {} as any);
    vi.stubEnv("DUSK_WALLET_MUTATIONS_ENABLED", "false");

    const collect = handlers.get("collect");
    const confirm = makeButtonComponent(interaction, "dusk-admin:mutation:audit-interaction-1:confirm");
    await collect?.(confirm);

    expect(recordCorrection).not.toHaveBeenCalled();
    expect(confirm.update).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("no ledger operation was attempted"),
    }));
  });

  it("does not report rollback when Discord fails after a successful ledger commit", async () => {
    enableDuskMutationRuntime();
    const { interaction, handlers } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("adjust");
    const recordCorrection = vi.mocked(duskLedgerService.recordCorrection);
    recordCorrection.mockResolvedValue({
      outcome: "applied",
      entry: makeEntry({ id: "correction-committed", amount: -5, transactionType: "CORRECTION" }),
      balance: 30,
      duplicate: false,
    } as any);

    await DuskAdmin.run({} as any, interaction, {} as any);
    const collect = handlers.get("collect");
    const confirm = makeButtonComponent(interaction, "dusk-admin:mutation:audit-interaction-1:confirm");
    confirm.update.mockRejectedValue(new Error("Discord confirmation unavailable"));
    await collect?.(confirm);

    expect(recordCorrection).toHaveBeenCalledTimes(1);
    expect(confirm.followUp).toHaveBeenCalledWith(expect.objectContaining({
      ephemeral: true,
      content: expect.stringContaining("mutation completed"),
    }));
    expect(confirm.followUp.mock.calls[0][0].content).toContain("idempotency=admin-adjust:audit-interaction-1");
    expect(confirm.followUp.mock.calls[0][0].content).not.toContain("No wallet change was recorded");
  });

  it("reports ambiguous database outcomes with private reconciliation references", async () => {
    enableDuskMutationRuntime();
    const { interaction, handlers } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("adjust");
    vi.mocked(duskLedgerService.recordCorrection).mockRejectedValue(
      new DuskLedgerAmbiguousOutcomeError({
        operation: "correction",
        sourceEventType: "incident",
        sourceEventId: "case-1",
        idempotencyKey: "case-1-adjust",
      }),
    );

    await DuskAdmin.run({} as any, interaction, {} as any);
    const collect = handlers.get("collect");
    const confirm = makeButtonComponent(interaction, "dusk-admin:mutation:audit-interaction-1:confirm");
    await collect?.(confirm);

    expect(confirm.update).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("outcome requires reconciliation"),
      allowedMentions: { parse: [] },
    }));
    expect(confirm.update.mock.calls[0][0].content).toContain("idempotency=case-1-adjust");
    expect(confirm.update.mock.calls[0][0].content).not.toContain("No wallet change was recorded");
  });

  it("asks for only member, signed amount and reason", () => {
    const adjust = DuskAdmin.options!.find((option) => option.name === "adjust") as any;
    expect(adjust.options.map((option: any) => [option.name, option.required])).toEqual([["user", true], ["amount", true], ["reason", true]]);
  });

  it("acknowledges an adjustment before looking the member up", async () => {
    enableDuskMutationRuntime();
    const { interaction } = makeInteraction({ admin: true });
    interaction.options.getSubcommand.mockReturnValue("adjust");
    interaction.guild.members.fetch.mockImplementation(() => new Promise(() => undefined));
    void DuskAdmin.run({} as any, interaction, {} as any);
    await Promise.resolve();
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });
});

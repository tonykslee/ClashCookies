import { describe, expect, it } from "vitest";
import { MessageFlags } from "discord.js";
import { defaultDuskGuildEconomyConfig } from "../src/services/DuskGuildEconomySettings";
import {
  buildDuskSetupPanelV2,
  validateDuskSetupPanelAction,
  type DuskSetupPanelV2Input,
} from "../src/commands/DuskSetupPanelV2";

const GUILD = "123456789012345678";
const ADMIN = "234567890123456789";

function input(overrides: Partial<DuskSetupPanelV2Input> = {}): DuskSetupPanelV2Input {
  return {
    guildName: "Example Guild",
    customIdPrefix: "dusk-setup:987654321012345678",
    page: "overview",
    config: defaultDuskGuildEconomyConfig(GUILD),
    trackedClanOptions: [
      { tag: "#ABC123", name: "Example Clan A" },
      { tag: "#DEF456", name: "Example Clan B" },
    ],
    earningRuntimeReady: true,
    marketRuntimeReady: false,
    marketHold: "clear",
    transferHold: { offers: false, acceptance: false, payout: false },
    marketRoleStatus: "not set",
    transferConfirmationPending: false,
    eligibilityRules: null,
    memberReview: null,
    pendingExceptionReason: null,
    pendingMarketPriceDuskits: null,
    ...overrides,
  };
}

function components(view: ReturnType<typeof buildDuskSetupPanelV2>): any[] {
  return view.components.map((component) => component.toJSON() as any);
}

function flatten(value: unknown): any[] {
  if (!value || typeof value !== "object") return [];
  const record = value as { type?: number; components?: unknown[] };
  return [record, ...(record.components ?? []).flatMap(flatten)];
}

describe("Dusk setup Components V2 renderer", () => {
  it("renders the overview as one V2 container with exactly one six-category select", () => {
    const view = buildDuskSetupPanelV2(input());
    const tree = components(view);
    const all = tree.flatMap(flatten);

    expect(view.flags).toBe(MessageFlags.IsComponentsV2);
    expect(Object.keys(view)).toEqual(["flags", "components", "allowedMentions"]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.type).toBe(17);
    expect(all.filter((entry) => entry.type === 3)).toHaveLength(1);
    expect(all.find((entry) => entry.type === 3)?.options.map((option: any) => option.label)).toEqual([
      "Overview", "Earning", "Eligibility", "Market", "Transfer Hub", "Admin",
    ]);
    expect(all.some((entry) => entry.type === 2)).toBe(false);
  });

  it("renders the named base-swap blocker, evidence window, and compliance separately from an active exception", () => {
    const view = buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      memberReview: {
        guildId: GUILD,
        discordUserId: "345678901234567890",
        displayName: "Member A",
        eligibilityStatus: "unavailable",
        eligibilityReason: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
        actualComplianceStatus: "unavailable",
        actualComplianceReason: "No acknowledgment evidence was recorded.",
        evidencePeriod: "Last 30 days · 2026-11-26 to 2026-12-26",
        actionableRuleId: "base-swap-acknowledgment",
        activeException: {
          ruleId: "base-swap-acknowledgment",
          reason: "Owner-approved example exception",
          actorId: ADMIN,
          createdAt: "2026-12-26T12:00:00.000Z",
          expiresAt: null,
        },
      },
    }));
    const text = JSON.stringify(components(view));

    expect(text).toContain("Eligibility:** Unavailable — A base-swap request that named you in the last 30 days has no recorded acknowledgment.");
    expect(text).toContain("Last 30 days");
    expect(text).toContain("Actual compliance:** Unavailable — No acknowledgment evidence was recorded.");
    expect(text).toContain("Active exception");
    expect(text).toContain("No expiry");
    expect(text).toContain("Owner-approved example exception");
    expect(text).toContain("navigate-eligibility-restore-review");
  });

  it("does not offer a waiver when the blocker is absent or has no explicit policy rule", () => {
    const noEvidence = buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      memberReview: {
        guildId: GUILD,
        discordUserId: "345678901234567890",
        displayName: "Member A",
        eligibilityStatus: "unavailable",
        eligibilityReason: "Evidence is unavailable.",
        actualComplianceStatus: "unavailable",
        actualComplianceReason: null,
        evidencePeriod: "Last 30 days",
        actionableRuleId: null,
        activeException: null,
      },
    }));

    expect(JSON.stringify(components(noEvidence))).not.toContain("eligibility-waive");
    expect(JSON.stringify(components(noEvidence))).toContain("No policy rule can be waived from unavailable or absent evidence.");

    const notSelected = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "eligibility-member" }))));
    expect(notSelected).not.toContain("eligibility-waive");

    const anotherGuild = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      memberReview: {
        guildId: "999999999999999999",
        discordUserId: "345678901234567890",
        displayName: "Foreign Member",
        eligibilityStatus: "ineligible",
        eligibilityReason: "Private rule detail must stay hidden.",
        actualComplianceStatus: "noncompliant",
        actualComplianceReason: "Private compliance detail must stay hidden.",
        evidencePeriod: "Last 30 days",
        actionableRuleId: "base-swap-acknowledgment",
        activeException: null,
      },
    }))));
    expect(anotherGuild).not.toContain("Foreign Member");
    expect(anotherGuild).not.toContain("Private rule detail");
    expect(anotherGuild).not.toContain("eligibility-waive");

    const actionable = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      memberReview: {
        guildId: GUILD,
        discordUserId: "345678901234567890",
        displayName: "Member A",
        eligibilityStatus: "unavailable",
        eligibilityReason: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
        actualComplianceStatus: "unavailable",
        actualComplianceReason: "No acknowledgment evidence was recorded.",
        evidencePeriod: "Last 30 days",
        actionableRuleId: "base-swap-acknowledgment",
        activeException: null,
      },
    }))));
    expect(actionable).toContain("navigate-eligibility-waive-review");
    expect(actionable).not.toContain("eligibility-waive-confirm");
    expect(actionable).toContain("An exception requires an audit reason, has no expiry");

    const waiverReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-waive-review",
      memberReview: {
        guildId: GUILD,
        discordUserId: "345678901234567890",
        displayName: "Member A",
        eligibilityStatus: "unavailable",
        eligibilityReason: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
        actualComplianceStatus: "unavailable",
        actualComplianceReason: "No acknowledgment evidence was recorded.",
        evidencePeriod: "Last 30 days",
        actionableRuleId: "base-swap-acknowledgment",
        activeException: null,
      },
    }))));
    expect(waiverReview).toContain("Required audit reason: not entered");
    expect(waiverReview).toContain("Enter required audit reason");
    expect(waiverReview).not.toContain("eligibility-waive-confirm");

    const confirmReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-waive-review",
      pendingExceptionReason: "Reviewed with the guild policy owner.",
      memberReview: {
        guildId: GUILD,
        discordUserId: "345678901234567890",
        displayName: "Member A",
        eligibilityStatus: "unavailable",
        eligibilityReason: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
        actualComplianceStatus: "unavailable",
        actualComplianceReason: "No acknowledgment evidence was recorded.",
        evidencePeriod: "Last 30 days",
        actionableRuleId: "base-swap-acknowledgment",
        activeException: null,
      },
    }))));
    expect(confirmReview).toContain("eligibility-waive-confirm");
    expect(confirmReview).toContain("Reviewed with the guild policy owner.");
  });

  it("keeps sensitive earning, Market, and transfer actions on review screens", () => {
    const earning = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "earning" }))));
    const market = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "market" }))));
    const transfer = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "transfer" }))));

    expect(earning).toContain("earning-review");
    expect(market).toContain("market-review");
    expect(market).toContain("navigate-market-price-review");
    expect(transfer).toContain("transfer-preview");
    expect(transfer).not.toContain("transfer-confirm");

    const priceReview = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "market-price-review" }))));
    expect(priceReview).toContain("Enter price (1–1,000,000)");
    expect(priceReview).not.toContain("market-price-confirm");
    const priceConfirm = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "market-price-review",
      pendingMarketPriceDuskits: 17,
    }))));
    expect(priceConfirm).toContain("market-price-confirm");
    const invalidPrice = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "market-price-review",
      pendingMarketPriceDuskits: 0,
    }))));
    expect(invalidPrice).toContain("Enter price (1–1,000,000)");
    expect(invalidPrice).not.toContain("market-price-confirm");

    const pendingReview = components(buildDuskSetupPanelV2(input({
      page: "transfer-review",
      transferConfirmationPending: true,
    }))).flatMap(flatten);
    const confirm = pendingReview.find((entry) => entry.custom_id?.includes("transfer-confirm"));
    expect(confirm?.disabled).toBe(false);
    const expiredReview = components(buildDuskSetupPanelV2(input({ page: "transfer-review" }))).flatMap(flatten);
    expect(expiredReview.find((entry) => entry.custom_id?.includes("transfer-confirm"))?.disabled).toBe(true);
  });

  it("rejects cross-guild, non-owner, non-admin, cross-guild member, and stale controls", () => {
    const base = {
      panelGuildId: GUILD,
      interactionGuildId: GUILD,
      panelOwnerId: ADMIN,
      actorId: ADMIN,
      isFreshAdministrator: true,
      controlRevision: 8,
      currentRevision: 8,
      selectedMemberGuildId: GUILD,
    };
    expect(validateDuskSetupPanelAction(base)).toEqual({ allowed: true });
    expect(validateDuskSetupPanelAction({ ...base, interactionGuildId: "999999999999999999" }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, actorId: "345678901234567890" }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, isFreshAdministrator: false }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, selectedMemberGuildId: "999999999999999999" }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, controlRevision: 7 }).allowed).toBe(false);
  });

  it("keeps every generated view within Discord's V2 component and custom ID limits", () => {
    const views = ["overview", "earning", "earning-review", "proactive-review", "eligibility", "eligibility-rules", "eligibility-member", "eligibility-waive-review", "eligibility-restore-review", "account-policy-review", "market", "market-price-review", "market-review", "transfer", "transfer-review", "transfer-paid-review", "admin"] as const;
    for (const page of views) {
      const tree = components(buildDuskSetupPanelV2(input({ page })));
      const all = tree.flatMap(flatten);
      const interactive = all.filter((entry) => entry.custom_id);
      expect(all.length).toBeLessThanOrEqual(40);
      expect(all.filter((entry) => entry.type === 10).reduce((sum, entry) => sum + entry.content.length, 0)).toBeLessThanOrEqual(4000);
      expect(interactive.every((entry) => entry.custom_id.length <= 100)).toBe(true);
      expect(new Set(interactive.map((entry) => entry.custom_id)).size).toBe(interactive.length);
    }

    const longRules = Array.from({ length: 25 }, (_, index) => ({
      id: `rule-${index}`,
      label: `Rule ${index}`,
      description: "A bounded representative rule description. ".repeat(8),
      enabled: true,
    }));
    const allText = components(buildDuskSetupPanelV2(input({ page: "eligibility-rules", eligibilityRules: longRules })))
      .flatMap(flatten)
      .filter((entry) => entry.type === 10)
      .reduce((sum, entry) => sum + entry.content.length, 0);
    expect(allText).toBeLessThanOrEqual(4000);
  });
});

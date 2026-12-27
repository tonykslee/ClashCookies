import { describe, expect, it } from "vitest";
import { MessageFlags } from "discord.js";
import { defaultDuskGuildEconomyConfig } from "../src/services/DuskGuildEconomySettings";
import {
  buildDuskSetupPanelV2,
  validateDuskSetupPanelAction,
  type DuskSetupEligibilityRuleView,
  type DuskSetupMemberReviewView,
  type DuskSetupPanelV2Input,
} from "../src/commands/DuskSetupPanelV2";

const GUILD = "123456789012345678";
const ADMIN = "234567890123456789";

function ruleView(overrides: Partial<DuskSetupEligibilityRuleView> = {}): DuskSetupEligibilityRuleView {
  return {
    id: "policy-alpha",
    label: "Service supplied policy label",
    description: "Service supplied policy description",
    status: "required",
    applicability: { status: "unknown", label: null },
    durationDays: { status: "known", days: 30 },
    revision: "policy-revision-4",
    ...overrides,
  };
}

function memberView(overrides: Partial<DuskSetupMemberReviewView> = {}): DuskSetupMemberReviewView {
  return {
    guildId: GUILD,
    discordUserId: "345678901234567890",
    displayName: "Member A",
    eligibilityStatus: "unavailable",
    eligibilityReason: "A base-swap request that named you in the last 30 days has no recorded acknowledgment.",
    actualComplianceStatus: "unavailable",
    actualComplianceReason: "No acknowledgment evidence was recorded.",
    evidencePeriod: "Last 30 days · 2026-11-26 to 2026-12-26",
    evidenceRevision: "evidence-revision-7",
    waivableRuleIds: ["policy-alpha"],
    exceptionServiceStatus: "available",
    activeExceptionRuleIds: overrides.activeExceptionRuleIds ?? (overrides.activeExceptions ?? []).map((exception) => exception.ruleId),
    activeExceptions: [],
    activeExceptionsPage: 0,
    activeExceptionsHasPreviousPage: false,
    activeExceptionsHasNextPage: false,
    ...overrides,
  };
}

function input(overrides: Partial<DuskSetupPanelV2Input> = {}): DuskSetupPanelV2Input {
  return {
    guildName: "Example Guild",
    customIdPrefix: "dusk-setup:987654321012345678",
    panelStateRevision: 1,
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
    eligibilityRulesPage: 0,
    eligibilityRulesHasPreviousPage: false,
    eligibilityRulesHasNextPage: false,
    selectedEligibilityRuleId: null,
    pendingEligibilityRuleEdit: null,
    selectedMemberRuleId: null,
    selectedMemberExceptionRuleId: null,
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
    expect(all.find((entry) => entry.type === 3)?.custom_id).toContain(":state:1:rev:");
    expect(all.some((entry) => entry.type === 2)).toBe(false);
  });

  it("selects a service rule and exposes only service-backed status, scope, and duration controls", () => {
    const rule = ruleView();
    const list = components(buildDuskSetupPanelV2(input({
      page: "eligibility-rules",
      eligibilityRules: [rule],
      eligibilityRulesHasNextPage: true,
    }))).flatMap(flatten);
    const ruleMenu = list.find((entry) => entry.type === 3);
    expect(ruleMenu?.options.map((option: any) => option.value)).toEqual([rule.id]);
    expect(JSON.stringify(list)).toContain("required · applicability unknown");
    expect(JSON.stringify(list)).toContain("eligibility-rules-next");

    const detail = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-rule",
      eligibilityRules: [rule],
      selectedEligibilityRuleId: rule.id,
    }))));
    expect(detail).toContain("Applicability:** Unknown · policy decision pending");
    expect(detail).toContain("Evidence duration:** 30 days");
    expect(detail).toContain("Editing is disabled until the policy service resolves applicability");
    expect(detail).not.toContain("eligibility-rule-edit");

    const editableRule = ruleView({ applicability: { status: "known", label: "Service-defined scope" } });
    const edit = components(buildDuskSetupPanelV2(input({
      page: "eligibility-rule-edit",
      eligibilityRules: [editableRule],
      selectedEligibilityRuleId: editableRule.id,
      pendingEligibilityRuleEdit: { ruleId: editableRule.id, status: "required", durationDays: 45 },
    }))).flatMap(flatten);
    expect(edit.some((entry) => entry.type === 3 && entry.options?.map((option: any) => option.value).join(",") === "required,disabled")).toBe(true);
    expect(JSON.stringify(edit)).toContain("eligibility-rule-duration");
    expect(JSON.stringify(edit)).toContain("Review rule change");

    const ruleReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-rule-review",
      eligibilityRules: [editableRule],
      selectedEligibilityRuleId: editableRule.id,
      pendingEligibilityRuleEdit: { ruleId: editableRule.id, status: "required", durationDays: 45 },
    }))));
    expect(ruleReview).toContain("45 days");
    expect(ruleReview).toContain("eligibility-rule-confirm");
    const missingDuration = components(buildDuskSetupPanelV2(input({
      page: "eligibility-rule-review",
      eligibilityRules: [editableRule],
      selectedEligibilityRuleId: editableRule.id,
      pendingEligibilityRuleEdit: { ruleId: editableRule.id, status: "required", durationDays: null },
    }))).flatMap(flatten);
    expect(missingDuration.find((entry) => entry.custom_id?.includes("eligibility-rule-confirm"))?.disabled).toBe(true);
    const disableReview = components(buildDuskSetupPanelV2(input({
      page: "eligibility-rule-review",
      eligibilityRules: [editableRule],
      selectedEligibilityRuleId: editableRule.id,
      pendingEligibilityRuleEdit: { ruleId: editableRule.id, status: "disabled", durationDays: null },
    }))).flatMap(flatten);
    expect(disableReview.find((entry) => entry.custom_id?.includes("eligibility-rule-confirm"))?.disabled).toBe(false);
  });

  it("keeps independent member exceptions selectable and requires a new reason for both add and restore", () => {
    const rules = [
      ruleView({ id: "policy-alpha", label: "Rule Alpha", applicability: { status: "known", label: "Service-defined scope" } }),
      ruleView({ id: "policy-beta", label: "Rule Beta", applicability: { status: "known", label: "Service-defined scope" } }),
      ruleView({ id: "policy-gamma", label: "Rule Gamma", applicability: { status: "known", label: "Service-defined scope" } }),
    ];
    const member = memberView({
      waivableRuleIds: ["policy-gamma"],
      activeExceptions: [
        { ruleId: "policy-alpha", reason: "First historical reason", actorId: ADMIN, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: null },
        { ruleId: "policy-beta", reason: "Second historical reason", actorId: "456789012345678901", createdAt: "2026-12-02T00:00:00.000Z", expiresAt: null },
      ],
      activeExceptionsHasNextPage: true,
    });
    const memberPanel = components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      eligibilityRules: rules,
      eligibilityRulesHasNextPage: true,
      memberReview: member,
    }))).flatMap(flatten);
    const ruleMenu = memberPanel.find((entry) => entry.type === 3 && entry.custom_id?.includes("member-rule"));
    expect(ruleMenu?.options.map((option: any) => option.value)).toEqual(["policy-alpha", "policy-beta", "policy-gamma"]);
    expect(JSON.stringify(memberPanel)).toContain("eligibility-rules-next");
    const memberText = JSON.stringify(memberPanel);
    expect(memberText).not.toContain("First historical reason");
    expect(memberText).not.toContain("Second historical reason");
    const firstException = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      eligibilityRules: rules,
      selectedMemberExceptionRuleId: "policy-alpha",
      memberReview: member,
    }))));
    const secondException = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      eligibilityRules: rules,
      selectedMemberExceptionRuleId: "policy-beta",
      memberReview: member,
    }))));
    expect(firstException).toContain("First historical reason");
    expect(secondException).toContain("Second historical reason");
    expect(secondException).toContain("eligibility-member-exceptions-next");

    const waiveReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-waive-review",
      eligibilityRules: rules,
      selectedEligibilityRuleId: "policy-gamma",
      selectedMemberRuleId: "policy-gamma",
      memberReview: memberView({ waivableRuleIds: ["policy-gamma"], activeExceptions: member.activeExceptions }),
    }))));
    expect(waiveReview).toContain("Enter required audit reason");
    expect(waiveReview).not.toContain("eligibility-waive-confirm");

    const restoreReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-restore-review",
      eligibilityRules: rules,
      selectedEligibilityRuleId: "policy-beta",
      selectedMemberRuleId: null,
      selectedMemberExceptionRuleId: "policy-beta",
      memberReview: member,
    }))));
    expect(restoreReview).toContain("Enter new audit reason");
    expect(restoreReview).not.toContain("eligibility-restore-confirm");
    const restoreConfirm = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-restore-review",
      eligibilityRules: rules,
      selectedMemberExceptionRuleId: "policy-beta",
      pendingExceptionReason: "Reason for restoring the rule.",
      memberReview: member,
    }))));
    expect(restoreConfirm).toContain("Second historical reason");
    expect(restoreConfirm).toContain("eligibility-restore-confirm");
    expect(restoreConfirm).toContain("Reason for restoring the rule.");
    expect(restoreConfirm).not.toContain("eligibility-waive-confirm");
  });

  it("binds controls to panel-state, member, rule, action, and evidence revisions", () => {
    const base = {
      panelGuildId: GUILD,
      interactionGuildId: GUILD,
      panelOwnerId: ADMIN,
      actorId: ADMIN,
      isFreshAdministrator: true,
      selectedMemberGuildId: GUILD,
      selectedTargetMemberId: "345678901234567890",
      control: {
        configRevision: 8,
        panelStateRevision: 12,
        action: "eligibility-waive-confirm",
        memberId: "345678901234567890",
        ruleId: "policy-alpha",
        evidenceRevision: "evidence-3",
        policyRevision: "policy-4",
      },
      current: {
        configRevision: 8,
        panelStateRevision: 12,
        action: "eligibility-waive-confirm",
        memberId: "345678901234567890",
        ruleId: "policy-alpha",
        evidenceRevision: "evidence-3",
        policyRevision: "policy-4",
      },
    };
    expect(validateDuskSetupPanelAction(base)).toEqual({ allowed: true });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, panelStateRevision: 13 } })).toEqual({ allowed: false, reason: "stale-panel-state" });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, memberId: "456789012345678901" } })).toEqual({ allowed: false, reason: "wrong-member" });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, ruleId: "policy-beta" } })).toEqual({ allowed: false, reason: "wrong-rule" });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, action: "eligibility-restore-confirm" } })).toEqual({ allowed: false, reason: "wrong-action" });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, evidenceRevision: "evidence-4" } })).toEqual({ allowed: false, reason: "stale-evidence" });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, policyRevision: "policy-5" } })).toEqual({ allowed: false, reason: "stale-policy" });
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, configRevision: 9 } })).toEqual({ allowed: false, reason: "stale-config" });

    const memberAction = {
      ...base,
      selectedTargetMemberId: "345678901234567890",
      control: { ...base.control, action: "eligibility-waive-confirm", memberId: "345678901234567890", ruleId: "policy-alpha", evidenceRevision: "evidence-3", policyRevision: "policy-4" },
      current: { ...base.current, action: "eligibility-waive-confirm", memberId: "345678901234567890", ruleId: "policy-alpha", evidenceRevision: "evidence-3", policyRevision: "policy-4" },
    };
    expect(validateDuskSetupPanelAction(memberAction)).toEqual({ allowed: true });
    expect(validateDuskSetupPanelAction({ ...memberAction, selectedTargetMemberId: "456789012345678901" })).toEqual({ allowed: false, reason: "wrong-member" });
    expect(validateDuskSetupPanelAction({ ...memberAction, control: { ...memberAction.control, memberId: null }, current: { ...memberAction.current, memberId: null } })).toEqual({ allowed: false, reason: "member-binding-required" });
    expect(validateDuskSetupPanelAction({ ...memberAction, selectedMemberGuildId: undefined })).toEqual({ allowed: false, reason: "member-not-in-guild" });
    expect(validateDuskSetupPanelAction({ ...memberAction, current: { ...memberAction.current, panelStateRevision: 13 } })).toEqual({ allowed: false, reason: "stale-panel-state" });
    expect(validateDuskSetupPanelAction({
      ...base,
      selectedTargetMemberId: null,
      selectedMemberGuildId: undefined,
      control: { ...base.control, action: "eligibility-rule-confirm", memberId: null, ruleId: null, evidenceRevision: null, policyRevision: null },
      current: { ...base.current, action: "eligibility-rule-confirm", memberId: null, ruleId: null, evidenceRevision: null, policyRevision: null },
    })).toEqual({ allowed: false, reason: "rule-binding-required" });
  });

  it("renders the named base-swap blocker, evidence window, and compliance separately from an active exception", () => {
    const selectedRule = ruleView({ id: "policy-alpha", applicability: { status: "known", label: "Service-defined scope" } });
    const view = buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      eligibilityRules: [selectedRule],
      selectedMemberExceptionRuleId: selectedRule.id,
      memberReview: memberView({
        activeExceptions: [{
          ruleId: selectedRule.id,
          reason: "Owner-approved example exception",
          actorId: ADMIN,
          createdAt: "2026-12-26T12:00:00.000Z",
          expiresAt: null,
        }],
      }),
    }));
    const text = JSON.stringify(components(view));

    expect(text).toContain("Eligibility:** Unavailable — A base-swap request that named you in the last 30 days has no recorded acknowledgment.");
    expect(text).toContain("Last 30 days");
    expect(text).toContain("Actual compliance:** Unavailable — No acknowledgment evidence was recorded.");
    expect(text).toContain("Active exceptions");
    expect(text).toContain("No expiry");
    expect(text).toContain("Owner-approved example exception");
    expect(text).toContain("Review restoring selected exception");
  });

  it("does not offer a waiver when the blocker is absent or has no explicit policy rule", () => {
    const noEvidence = buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      memberReview: memberView({ eligibilityReason: "Evidence is unavailable.", actualComplianceStatus: "unknown", actualComplianceReason: null, waivableRuleIds: [] }),
    }));

    expect(JSON.stringify(components(noEvidence))).not.toContain("eligibility-waive");
    expect(JSON.stringify(components(noEvidence))).toContain("Guild rule and member exception details are unavailable from the current service.");
    expect(JSON.stringify(components(noEvidence))).toContain("Actual compliance:** Unknown");

    const notSelected = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "eligibility-member" }))));
    expect(notSelected).not.toContain("eligibility-waive");

    const anotherGuild = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      memberReview: memberView({ guildId: "999999999999999999", displayName: "Foreign Member", eligibilityStatus: "ineligible", eligibilityReason: "Private rule detail must stay hidden.", actualComplianceStatus: "noncompliant", actualComplianceReason: "Private compliance detail must stay hidden.", waivableRuleIds: [] }),
    }))));
    expect(anotherGuild).not.toContain("Foreign Member");
    expect(anotherGuild).not.toContain("Private rule detail");
    expect(anotherGuild).not.toContain("eligibility-waive");

    const knownRule = ruleView({ id: "policy-alpha", applicability: { status: "known", label: "Service-defined scope" } });
    const actionable = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-member",
      eligibilityRules: [knownRule],
      selectedMemberRuleId: knownRule.id,
      memberReview: memberView(),
    }))));
    expect(actionable).toContain("navigate-eligibility-waive-review");
    expect(actionable).not.toContain("eligibility-waive-confirm");
    expect(actionable).toContain("A new audit reason is required; the exception does not expire");

    const waiverReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-waive-review",
      eligibilityRules: [knownRule],
      selectedMemberRuleId: knownRule.id,
      memberReview: memberView(),
    }))));
    expect(waiverReview).toContain("Required audit reason: not entered");
    expect(waiverReview).toContain("Enter required audit reason");
    expect(waiverReview).not.toContain("eligibility-waive-confirm");

    const confirmReview = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "eligibility-waive-review",
      eligibilityRules: [knownRule],
      selectedMemberRuleId: knownRule.id,
      pendingExceptionReason: "Reviewed with the guild policy owner.",
      memberReview: memberView(),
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
    expect(market).not.toContain("market-price");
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

  it("retains the existing setup controls without speculative live-panel text", () => {
    const earning = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "earning" }))));
    expect(earning).toContain("earning-review");
    expect(earning).toContain("proactive-review");
    const earningConfig = {
      ...input().config,
      earning: { enabled: true, effectiveStartsAt: "2026-12-01T00:00:00.000Z" },
      proactiveSwap: { enabled: true, effectiveStartsAt: "2026-12-01T00:00:00.000Z" },
    };
    const earningOn = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "earning", config: earningConfig }))));
    expect(earningOn).toContain("navigate-earning-review");
    const editor = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "earning-review", config: earningConfig }))));
    expect(editor).toContain("earning-choice");
    expect(editor).toContain("earning-save");
    expect(editor).toContain("Saved now:** On");

    const eligibility = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "eligibility" }))));
    expect(eligibility).toContain("account-policy-review");
    expect(eligibility).toContain("Account policy");

    const market = JSON.stringify(components(buildDuskSetupPanelV2(input({
      page: "market",
      guildShopItems: [{ name: "Sticker", price: 5 }],
    }))));
    expect(market).toContain("market-item-select");
    expect(market).toContain("market-review");
    expect(market).toContain("Clean nickname (7 days):** off sale");
    expect(market).toContain("Clan-wide +1:** off sale");
    expect(market).toContain("Sticker: 5 Duskits");
    const itemTree = components(buildDuskSetupPanelV2(input({ page: "market-item" })));
    const item = JSON.stringify(itemTree);
    expect(item).toContain("market-role");
    expect(item).toContain("navigate-market-price-review");
    expect(item).toContain("navigate-market-item-status");
    expect(itemTree.flatMap(flatten).some((entry) => entry.type === 6)).toBe(true);

    const transferTree = components(buildDuskSetupPanelV2(input({ page: "transfer" })));
    const transfer = JSON.stringify(transferTree);
    expect(transfer).toContain("transfer-clans");
    expect(transfer).toContain("transfer-preview");
    expect(transfer).toContain("transfer-paid-review");
    expect(transferTree.flatMap(flatten).some((entry) => entry.type === 3)).toBe(true);

    const admin = JSON.stringify(components(buildDuskSetupPanelV2(input({ page: "admin" }))));
    expect(admin).toContain("/dusk-admin audit, adjust, reverse, resolve, reconcile, or consume-win");
    expect(admin.toLowerCase()).not.toContain("planned");
    expect(admin.toLowerCase()).not.toContain("mock");
  });

  it("rejects cross-guild, non-owner, non-admin, cross-guild member, and stale controls", () => {
    const base = {
      panelGuildId: GUILD,
      interactionGuildId: GUILD,
      panelOwnerId: ADMIN,
      actorId: ADMIN,
      isFreshAdministrator: true,
      selectedMemberGuildId: GUILD,
      control: {
        configRevision: 8,
        panelStateRevision: 1,
        action: "navigate-eligibility-member",
        memberId: null,
        ruleId: null,
        evidenceRevision: null,
        policyRevision: null,
      },
      current: {
        configRevision: 8,
        panelStateRevision: 1,
        action: "navigate-eligibility-member",
        memberId: null,
        ruleId: null,
        evidenceRevision: null,
        policyRevision: null,
      },
    };
    expect(validateDuskSetupPanelAction(base)).toEqual({ allowed: true });
    expect(validateDuskSetupPanelAction({ ...base, interactionGuildId: "999999999999999999" }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, actorId: "345678901234567890" }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, isFreshAdministrator: false }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, selectedMemberGuildId: "999999999999999999" }).allowed).toBe(false);
    expect(validateDuskSetupPanelAction({ ...base, current: { ...base.current, configRevision: 9 } })).toEqual({ allowed: false, reason: "stale-config" });
  });

  it("keeps every generated view within Discord's V2 component and custom ID limits", () => {
    const views = ["overview", "earning", "earning-review", "earning-rules", "earning-rule-edit", "proactive-review", "eligibility", "eligibility-rules", "eligibility-rule", "eligibility-rule-edit", "eligibility-rule-review", "eligibility-member", "eligibility-waive-review", "eligibility-restore-review", "account-policy-review", "market", "market-item", "market-item-status", "market-price-review", "market-review", "transfer", "transfer-review", "transfer-paid-review", "admin"] as const;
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
      status: "required" as const,
      applicability: { status: "known" as const, label: "Service-defined scope" },
      durationDays: { status: "known" as const, days: 30 },
      revision: `policy-${index}`,
    }));
    const allText = components(buildDuskSetupPanelV2(input({ page: "eligibility-rules", eligibilityRules: longRules })))
      .flatMap(flatten)
      .filter((entry) => entry.type === 10)
      .reduce((sum, entry) => sum + entry.content.length, 0);
    expect(allText).toBeLessThanOrEqual(4000);
  });
});

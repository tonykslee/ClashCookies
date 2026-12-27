/**
 * Purpose: render the private Dusk setup interaction as a single Components V2 container.
 * This module owns presentation and route identifiers only; guild settings and eligibility writes
 * remain with their existing domain owners.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  RoleSelectMenuBuilder,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  UserSelectMenuBuilder,
} from "discord.js";
import { DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE, type DuskGuildEconomyConfig } from "../services/DuskGuildEconomySettings";

export type DuskSetupPanelV2Page =
  | "overview"
  | "earning"
  | "earning-review"
  | "proactive-review"
  | "eligibility"
  | "eligibility-rules"
  | "eligibility-member"
  | "eligibility-waive-review"
  | "eligibility-restore-review"
  | "account-policy-review"
  | "market"
  | "market-price-review"
  | "market-review"
  | "transfer"
  | "transfer-review"
  | "transfer-paid-review"
  | "admin";

export type DuskSetupEligibilityRuleView = {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
};

export type DuskSetupMemberExceptionView = {
  ruleId: string;
  reason: string;
  actorId: string;
  createdAt: string;
  /** Member exceptions do not expire automatically. */
  expiresAt: null;
};

export type DuskSetupMemberReviewView = {
  guildId: string;
  discordUserId: string;
  displayName: string;
  eligibilityStatus: "eligible" | "ineligible" | "unavailable";
  eligibilityReason: string | null;
  actualComplianceStatus: "compliant" | "noncompliant" | "unavailable";
  actualComplianceReason: string | null;
  evidencePeriod: string | null;
  /** Only the eligibility policy owner may identify a rule as eligible for an exception. */
  actionableRuleId: string | null;
  activeException: DuskSetupMemberExceptionView | null;
};

export type DuskSetupPanelV2Input = {
  guildName: string;
  customIdPrefix: string;
  page: DuskSetupPanelV2Page;
  config: DuskGuildEconomyConfig;
  trackedClanOptions: Array<{ tag: string; name: string }>;
  earningRuntimeReady: boolean;
  marketRuntimeReady: boolean;
  marketHold: string;
  transferHold: { offers: boolean; acceptance: boolean; payout: boolean };
  marketRoleStatus: string;
  transferConfirmationPending: boolean;
  eligibilityRules: DuskSetupEligibilityRuleView[] | null;
  memberReview: DuskSetupMemberReviewView | null;
  pendingExceptionReason: string | null;
  pendingMarketPriceDuskits: number | null;
};

export type DuskSetupPanelAuthorizationInput = {
  panelGuildId: string;
  interactionGuildId: string | null;
  panelOwnerId: string;
  actorId: string;
  isFreshAdministrator: boolean;
  controlRevision: number;
  currentRevision: number;
  /** Required when a selected member is re-read; caller supplies a freshly fetched guild member. */
  selectedMemberGuildId?: string | null;
};

export type DuskSetupPanelAuthorizationResult =
  | { allowed: true }
  | { allowed: false; reason: "wrong-guild" | "wrong-user" | "administrator-required" | "stale-revision" | "member-not-in-guild" };

const categories: Array<{ label: string; value: DuskSetupPanelV2Page }> = [
  { label: "Overview", value: "overview" },
  { label: "Earning", value: "earning" },
  { label: "Eligibility", value: "eligibility" },
  { label: "Market", value: "market" },
  { label: "Transfer Hub", value: "transfer" },
  { label: "Admin", value: "admin" },
];

const actionId = (input: DuskSetupPanelV2Input, action: string): string => {
  const customId = `${input.customIdPrefix}:rev:${input.config.revision}:${action}`;
  if (customId.length > 100) throw new RangeError("Dusk setup component custom ID exceeds Discord's 100 character limit");
  return customId;
};

function safeText(value: string, maxLength = 450): string {
  return value
    .replaceAll("@", "@\u200b")
    .replaceAll(/[`*_~|]/g, "")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function text(content: string): TextDisplayBuilder {
  return new TextDisplayBuilder().setContent(content);
}

function button(input: DuskSetupPanelV2Input, action: string, label: string, style = ButtonStyle.Secondary, disabled = false): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(actionId(input, action))
    .setLabel(label)
    .setStyle(style)
    .setDisabled(disabled);
}

function buttonRow(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

function selectRow(select: StringSelectMenuBuilder | UserSelectMenuBuilder | RoleSelectMenuBuilder): ActionRowBuilder<any> {
  return new ActionRowBuilder<any>().addComponents(select);
}

function backRow(input: DuskSetupPanelV2Input, destination: DuskSetupPanelV2Page, label = "Back to overview") {
  return buttonRow(button(input, `navigate-${destination}`, label));
}

function heading(input: DuskSetupPanelV2Input, title: string, subtitle?: string): TextDisplayBuilder {
  return text(`## ${safeText(title, 100)}${subtitle ? `\n${safeText(subtitle, 240)}` : ""}`);
}

function overview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const { config } = input;
  const earning = config.earning.enabled
    ? input.earningRuntimeReady ? "On · runtime ready" : "On · runtime blocked"
    : "Off";
  const proactive = config.proactiveSwap.enabled
    ? input.earningRuntimeReady ? "On · runtime ready" : "On · runtime blocked"
    : "Off";
  const market = config.market.mode === "open" ? "Open" : config.market.mode === "held" ? "Held" : "Closed";
  const transfer = config.transfer.mode === "on" ? "Open" : config.transfer.mode === "preview" ? "Preview" : "Closed";
  const verification = config.accountEligibility.requireVerifiedAccounts ? "Verified accounts required" : "Linked accounts allowed";
  const categoryMenu = new StringSelectMenuBuilder()
    .setCustomId(actionId(input, "navigate"))
    .setPlaceholder("Choose a setup category")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(categories.map((category) => ({ label: category.label, value: category.value })));

  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(text("# Dusk setup"), text(`Guild: ${safeText(input.guildName, 100)} · revision ${config.revision} · private administrator panel`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `### Feature status\n` +
      `**Earning:** ${earning}\n` +
      `**Proactive +8:** ${proactive}\n` +
      `**Eligibility:** ${verification}\n` +
      `**Market:** ${market} · personal +1 ${config.market.personalPlusOne.enabled ? "enabled" : "disabled"}\n` +
      `**Transfer Hub:** ${transfer} · ${config.transfer.clanTags.length} selected clan(s) · paid ${config.transfer.paidEnabled ? "on" : "off"}`,
    ))
    .addTextDisplayComponents(text(
      `### Readiness and platform holds\n` +
      `Earning runtime: ${input.earningRuntimeReady ? "ready" : "blocked"} · Market runtime: ${input.marketRuntimeReady ? "ready" : "blocked"}\n` +
      `Market purchase hold: ${safeText(input.marketHold, 80)} · award role: ${safeText(input.marketRoleStatus, 100)}\n` +
      `Transfer holds: offers ${input.transferHold.offers ? "held" : "clear"}, acceptance ${input.transferHold.acceptance ? "held" : "clear"}, payout ${input.transferHold.payout ? "held" : "clear"}`,
    ))
    .addTextDisplayComponents(text("Choose a category to see its settings and actions. Platform holds remain separate and cannot be overridden here."))
    .addActionRowComponents(selectRow(categoryMenu));
  return container;
}

function earningView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const { config } = input;
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Earning", `Guild settings · revision ${config.revision}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Guild earning:** ${config.earning.enabled ? "On" : "Off"} · runtime ${input.earningRuntimeReady ? "ready" : "blocked"}` +
      `${config.earning.effectiveStartsAt ? ` · effective from ${safeText(config.earning.effectiveStartsAt, 40)}` : ""}\n` +
      `**Proactive +8:** ${config.proactiveSwap.enabled ? "On" : "Off"} · runtime ${input.earningRuntimeReady ? "ready" : "blocked"}` +
      `${config.proactiveSwap.effectiveStartsAt ? ` · effective from ${safeText(config.proactiveSwap.effectiveStartsAt, 40)}` : ""}`,
    ))
    .addTextDisplayComponents(text("Enabling starts at confirmation time and does not backdate. Runtime and platform gates still apply."))
    .addActionRowComponents(buttonRow(
      config.earning.enabled
        ? button(input, "earning-hold", "Hold earning")
        : button(input, "earning-review", "Review enabling earning", ButtonStyle.Primary),
      config.proactiveSwap.enabled
        ? button(input, "proactive-hold", "Hold proactive +8")
        : button(input, "proactive-review", "Review enabling +8", ButtonStyle.Primary),
    ))
    .addActionRowComponents(backRow(input, "overview"));
  return container;
}

function earningReview(input: DuskSetupPanelV2Input, proactive: boolean): ContainerBuilder {
  const enabled = proactive ? input.config.proactiveSwap.enabled : input.config.earning.enabled;
  const title = proactive ? "Review proactive +8" : "Review earning";
  const action = proactive ? "proactive-confirm" : "earning-confirm";
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, title, "Review before changing this guild setting"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Current state: ${enabled ? "On" : "Off"}\n` +
      `Runtime: ${input.earningRuntimeReady ? "ready" : "blocked"}\n` +
      `New effective start: at confirmation time; no earlier activity will be credited.`,
    ))
    .addActionRowComponents(buttonRow(button(input, action, proactive ? "Confirm enabling +8" : "Confirm enabling earning", ButtonStyle.Success)))
    .addActionRowComponents(backRow(input, "earning", "Back to Earning"));
}

function eligibilityView(input: DuskSetupPanelV2Input): ContainerBuilder {
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Eligibility", "Guild rules and a member's current result are separate views"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Account policy:** ${input.config.accountEligibility.requireVerifiedAccounts ? "Verified linked accounts required" : "Current linked accounts accepted"}\n` +
      `**Market rule service:** ${input.eligibilityRules === null ? "Unavailable in this renderer slice" : `${input.eligibilityRules.length} rule(s) loaded`}`,
    ))
    .addActionRowComponents(buttonRow(
      button(input, "navigate-eligibility-rules", "Guild rules", ButtonStyle.Primary),
      button(input, "navigate-eligibility-member", "Check member", ButtonStyle.Primary),
      button(input, "navigate-account-policy-review", "Review account policy", ButtonStyle.Secondary),
    ))
    .addActionRowComponents(backRow(input, "overview"));
}

function eligibilityRules(input: DuskSetupPanelV2Input): ContainerBuilder {
  const ruleText = input.eligibilityRules === null
    ? "Guild Market rule details are unavailable. No policy default or exception state is inferred."
    : input.eligibilityRules.length === 0
      ? "No guild Market rules were returned. This does not mean that members are eligible."
      : input.eligibilityRules.slice(0, 8).map((rule) =>
        `**${safeText(rule.label, 100)}** · ${rule.enabled ? "enabled" : "disabled"}\n${safeText(rule.description, 260)}`,
      ).join("\n\n");
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Guild eligibility rules"), text(ruleText))
    .addTextDisplayComponents(text("A member exception is recorded separately from actual compliance. Exceptions do not expire automatically and require an audit reason."))
    .addActionRowComponents(backRow(input, "eligibility", "Back to Eligibility"));
}

function eligibilityMember(input: DuskSetupPanelV2Input): ContainerBuilder {
  const member = input.memberReview?.guildId === input.config.guildId ? input.memberReview : null;
  const memberSelect = new UserSelectMenuBuilder()
    .setCustomId(actionId(input, "eligibility-member-check"))
    .setPlaceholder("Select a member in this guild")
    .setMinValues(1)
    .setMaxValues(1);
  const details = member
    ? `### Member result · ${safeText(member.displayName || "Guild member", 100)}\n` +
      `**Eligibility:** ${member.eligibilityStatus === "unavailable" ? "Unavailable" : member.eligibilityStatus === "ineligible" ? "Not eligible" : "Eligible"}` +
      `${member.eligibilityReason ? ` — ${safeText(member.eligibilityReason, 500)}` : ""}\n` +
      `**Actual compliance:** ${member.actualComplianceStatus === "unavailable" ? "Unavailable" : member.actualComplianceStatus === "noncompliant" ? "Not compliant" : "Compliant"}` +
      `${member.actualComplianceReason ? ` — ${safeText(member.actualComplianceReason, 300)}` : ""} (exceptions are displayed separately)\n` +
      `**Evidence period:** ${member.evidencePeriod ? safeText(member.evidencePeriod, 160) : "Not available"}\n` +
      `**Active exception:** ${member.activeException ? "Yes · separate from actual compliance" : "None"}` +
      (member.activeException
        ? `\n**Exception rule:** ${safeText(member.activeException.ruleId, 100)} · **No expiry**\n**Audit reason:** ${safeText(member.activeException.reason, 240)}\n**Added by:** ${safeText(member.activeException.actorId, 40)} · ${safeText(member.activeException.createdAt, 40)}`
        : "") +
      (member.actionableRuleId && !member.activeException
        ? "\nWaiving this specific policy rule requires an audit reason and has no expiry. Actual compliance remains unchanged."
        : "")
    : input.memberReview
      ? "The selected member could not be verified in this guild. Select a guild member and check again."
      : "Select a member to read this guild's current Market eligibility result. The result is refreshed when the member is selected.";
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Check member", "Eligibility evidence · current guild only"))
    .addActionRowComponents(selectRow(memberSelect))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(details));

  const exceptionRuleId = member?.activeException?.ruleId ?? member?.actionableRuleId;
  if (member && exceptionRuleId) {
    const rule = input.eligibilityRules?.find((candidate) => candidate.id === exceptionRuleId);
    const label = safeText(rule?.label ?? exceptionRuleId, 70);
    container.addActionRowComponents(buttonRow(
      member.activeException
        ? button(input, "navigate-eligibility-restore-review", `Review restoring ${label}`)
        : button(input, "navigate-eligibility-waive-review", `Review exception for ${label}`, ButtonStyle.Primary),
    ));
    if (!member.activeException) {
      container.addTextDisplayComponents(text("An exception requires an audit reason, has no expiry, applies to this rule only, and does not change the actual compliance result."));
    } else {
      container.addTextDisplayComponents(text("This exception applies to the named rule only. Other eligibility rules and core safeguards remain in force."));
    }
  } else if (member) {
    container.addTextDisplayComponents(text("No policy rule can be waived from unavailable or absent evidence."));
  }
  container.addActionRowComponents(backRow(input, "eligibility", "Back to Eligibility"));
  return container;
}

function eligibilityExceptionReview(input: DuskSetupPanelV2Input, restoring: boolean): ContainerBuilder {
  const member = input.memberReview?.guildId === input.config.guildId ? input.memberReview : null;
  const exception = member?.activeException;
  const ruleId = restoring ? exception?.ruleId : member?.actionableRuleId;
  const rule = input.eligibilityRules?.find((candidate) => candidate.id === ruleId);
  const ruleLabel = safeText(rule?.label ?? ruleId ?? "Selected rule", 80);
  const reason = safeText(input.pendingExceptionReason ?? "", 300);
  const canWaive = Boolean(member && ruleId && !exception && reason);
  const canRestore = Boolean(member && exception);
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, restoring ? "Review restoring exception" : "Review member exception", "This changes one guild policy rule for this member"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Member: ${member ? safeText(member.displayName || "Guild member", 100) : "Not verified in this guild"}\n` +
      `Rule: ${ruleLabel}\n` +
      `Eligibility: ${member ? member.eligibilityStatus : "Unavailable"} · actual compliance: ${member ? member.actualComplianceStatus : "Unavailable"}\n` +
      `Other rules and core safeguards remain in force. Exceptions do not expire.\n` +
      (restoring
        ? `Current audit reason: ${safeText(exception?.reason ?? "No active exception", 240)}\nRestoring removes this exception only.`
        : `Required audit reason: ${reason || "not entered"}`),
    ))
    .addActionRowComponents(buttonRow(
      restoring
        ? button(input, "eligibility-restore-confirm", "Confirm restore", ButtonStyle.Danger, !canRestore)
        : reason
          ? button(input, "eligibility-waive-confirm", `Confirm exception for ${ruleLabel}`, ButtonStyle.Danger, !canWaive)
          : button(input, "eligibility-waive-reason", "Enter required audit reason", ButtonStyle.Primary, !member || !ruleId || Boolean(exception)),
    ))
    .addActionRowComponents(backRow(input, "eligibility-member", "Back to member result"));
}

function marketView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const product = input.config.market.personalPlusOne;
  const roleSelect = new RoleSelectMenuBuilder()
    .setCustomId(actionId(input, "market-role"))
    .setPlaceholder("Choose a guild-local personal +1 role")
    .setMinValues(1)
    .setMaxValues(1);
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Market", `Guild feature: ${input.config.market.mode} · revision ${input.config.revision}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Personal +1 item:** ${product.enabled ? "enabled" : "disabled"}\n` +
      `**Price:** ${product.priceDuskits} Duskits · **Award role:** ${product.roleId ? `<@&${product.roleId}>` : "not set"}\n` +
      `**Market runtime:** ${input.marketRuntimeReady ? "ready" : "blocked"} · **Purchase hold:** ${safeText(input.marketHold, 80)}\n` +
      `**Role readiness:** ${safeText(input.marketRoleStatus, 120)}`,
    ))
    .addTextDisplayComponents(text("Opening purchases requires review of runtime, the guild-local role, eligibility, and giveaway counting. Existing reservations keep their snapshotted terms."))
    .addActionRowComponents(buttonRow(
      button(input, "navigate-market-price-review", "Review price change"),
      input.config.market.mode === "open"
        ? button(input, "market-hold", "Hold new purchases")
        : button(input, "market-review", "Review opening Market", ButtonStyle.Primary),
    ))
    .addActionRowComponents(selectRow(roleSelect))
    .addActionRowComponents(backRow(input, "overview"));
}

function marketPriceReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const nextPrice = input.pendingMarketPriceDuskits;
  const validPrice = nextPrice !== null && Number.isSafeInteger(nextPrice) && nextPrice >= 1 && nextPrice <= DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE;
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review Market price", "Applies to new purchases after confirmation"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Current personal +1 price: ${input.config.market.personalPlusOne.priceDuskits} Duskits\n` +
      `Proposed price: ${validPrice ? `${nextPrice} Duskits` : "not entered"}\n` +
      "Existing reservations keep their snapshotted terms.",
    ))
    .addActionRowComponents(buttonRow(
      validPrice
        ? button(input, "market-price-confirm", `Confirm ${nextPrice} Duskits`, ButtonStyle.Danger)
        : button(input, "market-price-enter", "Enter price (1–1,000,000)", ButtonStyle.Primary),
    ))
    .addActionRowComponents(backRow(input, "market", "Back to Market"));
}

function marketReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const ready = input.marketRuntimeReady && input.marketRoleStatus === "ready" && input.marketHold !== "held" && input.marketHold !== "unavailable";
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review opening Market", "This confirmation affects new purchases only"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Runtime: ${input.marketRuntimeReady ? "ready" : "blocked"}\n` +
      `Guild award role: ${safeText(input.marketRoleStatus, 120)}\n` +
      `Purchase hold: ${safeText(input.marketHold, 80)}\n` +
      `Current price: ${input.config.market.personalPlusOne.priceDuskits} Duskits\n` +
      `Ready to confirm: ${ready ? "yes" : "no"}`,
    ))
    .addActionRowComponents(buttonRow(button(input, "market-confirm", "Confirm opening Market", ButtonStyle.Success, !ready)))
    .addActionRowComponents(backRow(input, "market", "Back to Market"));
}

function accountPolicyReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const requireVerified = input.config.accountEligibility.requireVerifiedAccounts;
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review account policy", "Guild setting · account-based reward eligibility"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Current rule: ${requireVerified ? "verified linked account required" : "current linked account accepted"}\n` +
      `Proposed rule: ${requireVerified ? "current linked account accepted" : "verified linked account required"}\n` +
      "This changes only the guild account-verification requirement. Other Market rules and evidence checks remain in force.",
    ))
    .addActionRowComponents(buttonRow(button(input, "account-policy-confirm", "Confirm account policy change", ButtonStyle.Success)))
    .addActionRowComponents(backRow(input, "eligibility", "Back to Eligibility"));
}

function transferView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const options = input.trackedClanOptions.slice(0, 25).map(({ tag, name }) => ({
    label: safeText(name, 100),
    value: tag,
    description: safeText(tag, 100),
    default: input.config.transfer.clanTags.includes(tag),
  }));
  const clanSelect = options.length >= 2
    ? new StringSelectMenuBuilder()
      .setCustomId(actionId(input, "transfer-clans"))
      .setPlaceholder("Select 2 to 12 tracked clans")
      .setMinValues(2)
      .setMaxValues(Math.min(12, options.length))
      .addOptions(options)
    : null;
  const currentlyOpen = input.config.transfer.mode === "on";
  const noTransferHold = !input.transferHold.offers && !input.transferHold.acceptance;
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Transfer Hub", `Guild feature: ${input.config.transfer.mode} · paid ${input.config.transfer.paidEnabled ? "on" : "off"}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Selected clans:** ${input.config.transfer.clanTags.length ? safeText(input.config.transfer.clanTags.join(", "), 300) : "none"}\n` +
      `**Operator holds:** offers ${input.transferHold.offers ? "held" : "clear"}, acceptance ${input.transferHold.acceptance ? "held" : "clear"}, payout ${input.transferHold.payout ? "held" : "clear"}\n` +
      `**Paid transfers:** ${input.config.transfer.paidEnabled ? "on" : "off"}`,
    ))
    .addTextDisplayComponents(text(
      clanSelect ? "Choose the tracked clan scope, then run a fresh qualifying-pair preview. Opening admissions has a separate review and confirmation." :
        "At least two tracked clans are required before a Transfer Hub scope can be selected.",
    ));
  if (clanSelect) container.addActionRowComponents(selectRow(clanSelect));
  container.addActionRowComponents(buttonRow(
      currentlyOpen
        ? button(input, "transfer-hold", "Hold new admissions")
        : button(input, "transfer-preview", "Preview qualifying pairs", ButtonStyle.Primary, input.config.transfer.clanTags.length < 2 || !noTransferHold),
      button(input, "navigate-transfer-paid-review", input.config.transfer.paidEnabled ? "Review paid transfer hold" : "Review paid transfers", ButtonStyle.Secondary, !currentlyOpen),
    ));
  container.addActionRowComponents(backRow(input, "overview"));
  return container;
}

function transferPaidReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const enabling = !input.config.transfer.paidEnabled;
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review paid transfers", "Separate guild setting · no backpay"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Transfer Hub: ${input.config.transfer.mode}\n` +
      `Paid transfers: ${input.config.transfer.paidEnabled ? "on" : "off"}\n` +
      `Proposed change: ${enabling ? "allow new eligible paid transfers after confirmation" : "hold new paid transfers"}\n` +
      `Platform payout hold: ${input.transferHold.payout ? "active" : "clear"}`,
    ))
    .addActionRowComponents(buttonRow(button(input, "transfer-paid-confirm", enabling ? "Confirm paid transfers" : "Confirm paid transfer hold", ButtonStyle.Success)))
    .addActionRowComponents(backRow(input, "transfer", "Back to Transfer Hub"));
}

function transferReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const canConfirm = input.transferConfirmationPending && !input.transferHold.offers && !input.transferHold.acceptance;
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review Transfer Hub opening", "Fresh preview required · confirmation expires after two minutes"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Selected clans: ${input.config.transfer.clanTags.length}\n` +
      `Offers hold: ${input.transferHold.offers ? "active" : "clear"} · acceptance hold: ${input.transferHold.acceptance ? "active" : "clear"}\n` +
      `Fresh qualifying-pair preview: ${input.transferConfirmationPending ? "pending" : "missing or expired"}`,
    ))
    .addActionRowComponents(buttonRow(button(input, "transfer-confirm", "Confirm opening Transfer Hub", ButtonStyle.Success, !canConfirm)))
    .addActionRowComponents(backRow(input, "transfer", "Back to Transfer Hub"));
}

function adminView(input: DuskSetupPanelV2Input): ContainerBuilder {
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Admin actions", "Separate operational commands · private and audited"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Wallet audit:** use the existing Dusk admin audit command.\n` +
      `**Adjustment:** the planned command shape is /dusk-admin adjust user amount reason.\n` +
      `**Authorization:** guild setup changes still require a freshly verified Discord Administrator in this guild.`,
    ))
    .addActionRowComponents(backRow(input, "overview"));
}

/** Return a Components V2-only message payload. Callers must not add content or embeds. */
export function buildDuskSetupPanelV2(input: DuskSetupPanelV2Input): {
  flags: MessageFlags.IsComponentsV2;
  components: ContainerBuilder[];
  allowedMentions: { parse: [] };
} {
  if (!input.customIdPrefix || input.customIdPrefix.length > 60) throw new RangeError("Dusk setup custom ID prefix is invalid");
  const page = input.page;
  let container: ContainerBuilder;
  switch (page) {
    case "overview": container = overview(input); break;
    case "earning": container = earningView(input); break;
    case "earning-review": container = earningReview(input, false); break;
    case "proactive-review": container = earningReview(input, true); break;
    case "eligibility": container = eligibilityView(input); break;
    case "eligibility-rules": container = eligibilityRules(input); break;
    case "eligibility-member": container = eligibilityMember(input); break;
    case "eligibility-waive-review": container = eligibilityExceptionReview(input, false); break;
    case "eligibility-restore-review": container = eligibilityExceptionReview(input, true); break;
    case "account-policy-review": container = accountPolicyReview(input); break;
    case "market": container = marketView(input); break;
    case "market-price-review": container = marketPriceReview(input); break;
    case "market-review": container = marketReview(input); break;
    case "transfer": container = transferView(input); break;
    case "transfer-review": container = transferReview(input); break;
    case "transfer-paid-review": container = transferPaidReview(input); break;
    case "admin": container = adminView(input); break;
  }
  return { flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } };
}

/** Shared by the component adapter before every read or mutation initiated from a setup panel. */
export function validateDuskSetupPanelAction(input: DuskSetupPanelAuthorizationInput): DuskSetupPanelAuthorizationResult {
  if (!input.interactionGuildId || input.interactionGuildId !== input.panelGuildId) return { allowed: false, reason: "wrong-guild" };
  if (input.actorId !== input.panelOwnerId) return { allowed: false, reason: "wrong-user" };
  if (!input.isFreshAdministrator) return { allowed: false, reason: "administrator-required" };
  if (input.controlRevision !== input.currentRevision) return { allowed: false, reason: "stale-revision" };
  if (input.selectedMemberGuildId !== undefined && input.selectedMemberGuildId !== input.panelGuildId) {
    return { allowed: false, reason: "member-not-in-guild" };
  }
  return { allowed: true };
}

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
} from "discord.js";
import { DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE, type DuskEarningRuleId, type DuskEligibilityRuleId, type DuskGuildEconomyConfig, duskCleanNicknameSetting } from "../services/DuskGuildEconomySettings";

export type DuskSetupPanelV2Page =
  | "overview"
  | "earning"
  | "earning-review"
  | "earning-rules"
  | "earning-rule-edit"
  | "proactive-review"
  | "eligibility"
  | "eligibility-rules"
  | "eligibility-rule"
  | "eligibility-rule-edit"
  | "eligibility-rule-review"
  | "account-policy-review"
  | "market"
  | "market-item"
  | "market-item-status"
  | "market-price-review"
  | "market-nickname"
  | "market-nickname-status"
  | "market-nickname-price"
  | "market-review"
  | "transfer"
  | "transfer-review"
  | "transfer-paid-review"
  | "admin";

export type DuskSetupEligibilityRuleView = {
  id: string;
  label: string;
  description: string;
  status: "required" | "disabled" | "unknown";
  applicability: { status: "known"; label: string } | { status: "unknown"; label: null };
  durationDays: { status: "known"; days: number | null } | { status: "unknown" };
  revision: string;
};

export type DuskSetupEligibilityRuleEditView = {
  ruleId: string;
  status: "required" | "disabled" | null;
  durationDays: number | null;
};

export const ELIGIBILITY_RULE_TEXT: Record<DuskEligibilityRuleId, { label: string; description: string; audience: string }> = {
  "fwa-tenure": { label: "FWA: membership tenure", description: "Continuous alliance membership. Default: two calendar months.", audience: "FWA members" },
  "fwa-compliance": { label: "FWA: war plan compliance", description: "No recorded war plan violation. Default: 30 days.", audience: "FWA members" },
  "fwa-attacks": { label: "FWA: required attacks", description: "Every required war and CWL attack used. Default: 30 days.", audience: "FWA members" },
  "fwa-base-ack": { label: "FWA: base requests answered", description: "Base-swap and base-error requests reacted to. Default: 30 days.", audience: "FWA members" },
  "other-tenure": { label: "Other clans: membership tenure", description: "Continuous membership. Default: two calendar months.", audience: "Non-FWA clan members" },
  "other-attacks": { label: "Other clans: required attacks", description: "Every required war and CWL attack used. Default: 30 days.", audience: "Non-FWA clan members" },
};

export const EARNING_RULE_TEXT: Record<DuskEarningRuleId, { label: string; evidence: string; cap: string }> = {
  fwaWar: { label: "FWA war, plan followed", evidence: "completed war compliance check", cap: "30/week routine" },
  proactiveSwap: { label: "FWA proactive base swap", evidence: "base-swap post and reaction", cap: "30/week routine" },
  weeklyQuest: { label: "Weekly quest", evidence: "war, raid or contribution records", cap: "30/week routine" },
  repAction: { label: "FWA rep action", evidence: "verified clan mail or base-swap post", cap: "20/week rep work" },
};

export type DuskSetupEarningRuleView = {
  id: DuskEarningRuleId;
  enabled: boolean;
  amount: number;
};

export type DuskSetupSetting = "earning" | "proactive" | "account-policy" | "market-mode" | "paid" | "market-item" | "nickname-item";

export type DuskSetupPanelV2Input = {
  guildName: string;
  customIdPrefix: string;
  /** Increment on navigation, selection changes, modal opens/reopens, and draft edits. */
  panelStateRevision: number;
  page: DuskSetupPanelV2Page;
  config: DuskGuildEconomyConfig;
  trackedClanOptions: Array<{ tag: string; name: string }>;
  earningRuntimeReady: boolean;
  marketRuntimeReady: boolean;
  marketHold: string;
  transferHold: { offers: boolean; acceptance: boolean; payout: boolean };
  marketRoleStatus: string;
  /** Items this server sells through /shop, listed for reference only. */
  guildShopItems?: Array<{ name: string; price: number }>;
  transferConfirmationPending: boolean;
  eligibilityRules: DuskSetupEligibilityRuleView[] | null;
  eligibilityRulesPage: number;
  eligibilityRulesHasPreviousPage: boolean;
  eligibilityRulesHasNextPage: boolean;
  selectedEligibilityRuleId: string | null;
  pendingEligibilityRuleEdit: DuskSetupEligibilityRuleEditView | null;
  pendingMarketPriceDuskits: number | null;
  pendingNicknamePriceDuskits?: number | null;
  /** The operator's sale approval for the clean nickname. Absent means not approved. */
  nicknameSaleApproved?: boolean;
  /** Editable rules with their saved values, the rule being edited, and rules owned elsewhere. */
  earningRules?: DuskSetupEarningRuleView[];
  earningRuleDraft?: DuskSetupEarningRuleView | null;
  otherEarningLines?: string[];
  /** A selected but unsaved value. Nothing changes until it is saved. */
  pendingChoice?: { setting: DuskSetupSetting; value: string } | null;
};

export function isDuskSetupSetting(value: string): value is DuskSetupSetting {
  return ["earning", "proactive", "account-policy", "market-mode", "market-item", "nickname-item", "paid"].includes(value);
}

/** Purpose: the saved value of a setting, in the same vocabulary its selector offers. */
export function duskSetupSettingValue(config: DuskGuildEconomyConfig, setting: DuskSetupSetting): string | null {
  switch (setting) {
    case "earning": return config.earning.enabled ? "on" : "off";
    case "proactive": return config.proactiveSwap.enabled ? "on" : "off";
    case "account-policy": return config.accountEligibility.requireVerifiedAccounts ? "verified" : "linked";
    case "market-mode": return config.market.mode === "closed" ? null : config.market.mode;
    case "market-item": return config.market.personalPlusOne.enabled ? "on" : "off";
    case "nickname-item": return duskCleanNicknameSetting(config).enabled ? "on" : "off";
    case "paid": return config.transfer.paidEnabled ? "on" : "off";
  }
}

export type DuskSetupPanelAuthorizationInput = {
  panelGuildId: string;
  interactionGuildId: string | null;
  panelOwnerId: string;
  actorId: string;
  isFreshAdministrator: boolean;
  control: DuskSetupPanelBinding;
  current: DuskSetupPanelBinding;
  /** Freshly fetched target from a user-select submission, or the member bound to later controls. */
  selectedTargetMemberId?: string | null;
  /** Required when a selected member is re-read; caller supplies a freshly fetched guild member. */
  selectedMemberGuildId?: string | null;
};

/** Server-side binding recovered from the displayed panel state, never from a client-supplied target alone. */
export type DuskSetupPanelBinding = {
  configRevision: number;
  panelStateRevision: number;
  action: string;
  memberId: string | null;
  ruleId: string | null;
  evidenceRevision: string | null;
  policyRevision: string | null;
};

export type DuskSetupPanelAuthorizationResult =
  | { allowed: true }
  | { allowed: false; reason: "wrong-guild" | "wrong-user" | "administrator-required" | "stale-config" | "stale-panel-state" | "wrong-action" | "wrong-member" | "wrong-rule" | "stale-evidence" | "stale-policy" | "member-not-in-guild" | "member-binding-required" | "rule-binding-required" };

const categories: Array<{ label: string; value: DuskSetupPanelV2Page }> = [
  { label: "Overview", value: "overview" },
  { label: "Earning", value: "earning" },
  { label: "Eligibility", value: "eligibility" },
  { label: "Market", value: "market" },
  { label: "Transfer Hub", value: "transfer" },
  { label: "Admin", value: "admin" },
];

const actionId = (input: DuskSetupPanelV2Input, action: string): string => {
  const customId = `${input.customIdPrefix}:state:${input.panelStateRevision}:rev:${input.config.revision}:${action}`;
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

function selectRow(select: StringSelectMenuBuilder | RoleSelectMenuBuilder): ActionRowBuilder<any> {
  return new ActionRowBuilder<any>().addComponents(select);
}

function backRow(input: DuskSetupPanelV2Input, destination: DuskSetupPanelV2Page, label = "Back to overview") {
  return buttonRow(button(input, `navigate-${destination}`, label));
}

function heading(input: DuskSetupPanelV2Input, title: string, subtitle?: string): TextDisplayBuilder {
  return text(`## ${safeText(title, 100)}${subtitle ? `\n${safeText(subtitle, 240)}` : ""}`);
}

type SettingChoice = { value: string; label: string; description: string; blocked?: string | null };

/** Purpose: one setting edited by picking the wanted value and saving it; nothing is inverted. */
function settingEditor(
  input: DuskSetupPanelV2Input,
  editor: {
    setting: DuskSetupSetting;
    title: string;
    note: string;
    choices: SettingChoice[];
    back: DuskSetupPanelV2Page;
    backLabel: string;
  },
): ContainerBuilder {
  const current = duskSetupSettingValue(input.config, editor.setting);
  const draft = input.pendingChoice?.setting === editor.setting ? input.pendingChoice.value : null;
  const selected = editor.choices.find((choice) => choice.value === (draft ?? current)) ?? null;
  const currentLabel = editor.choices.find((choice) => choice.value === current)?.label ?? "Closed";
  const changed = draft !== null && draft !== current && selected !== null;
  const select = new StringSelectMenuBuilder()
    .setCustomId(actionId(input, `${editor.setting}-choice`))
    .setPlaceholder("Choose a value")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(editor.choices.map((choice) => ({
      label: choice.label,
      value: choice.value,
      description: choice.description,
      default: choice.value === selected?.value,
    })));
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, editor.title, "Choose a value, then save"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Saved now:** ${currentLabel}\n` +
      `${changed ? `**Selected, not saved:** ${selected.label}\n` : ""}` +
      `${changed && selected.blocked ? `**Cannot save:** ${safeText(selected.blocked, 200)}\n` : ""}` +
      editor.note,
    ))
    .addActionRowComponents(selectRow(select))
    .addActionRowComponents(buttonRow(button(input, `${editor.setting}-save`, "Save", ButtonStyle.Success, !changed || Boolean(selected.blocked))))
    .addActionRowComponents(backRow(input, editor.back, editor.backLabel));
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
      `**Proactive swap:** ${proactive}\n` +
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
      `**Proactive swap:** ${config.proactiveSwap.enabled ? "On" : "Off"} · runtime ${input.earningRuntimeReady ? "ready" : "blocked"}` +
      `${config.proactiveSwap.effectiveStartsAt ? ` · effective from ${safeText(config.proactiveSwap.effectiveStartsAt, 40)}` : ""}`,
    ))
    .addTextDisplayComponents(text("Enabling starts at confirmation time and does not backdate. Runtime and platform gates still apply."))
    .addActionRowComponents(buttonRow(
      button(input, "navigate-earning-review", "Change guild earning", ButtonStyle.Primary),
      button(input, "navigate-proactive-review", "Change proactive swap", ButtonStyle.Primary),
    ))
    .addActionRowComponents(buttonRow(button(input, "navigate-earning-rules", "Rules and rates", ButtonStyle.Secondary)))
    .addActionRowComponents(backRow(input, "overview"));
  return container;
}

/** Proactive swap keeps its own switch, so its rule view follows that setting. */
function earningRuleOn(input: DuskSetupPanelV2Input, rule: DuskSetupEarningRuleView): boolean {
  return rule.id === "proactiveSwap" ? input.config.proactiveSwap.enabled : rule.enabled;
}

function earningRulesView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const rules = input.earningRules ?? [];
  const lines = rules.map((rule) =>
    `**${EARNING_RULE_TEXT[rule.id].label}:** +${rule.amount} · ${earningRuleOn(input, rule) ? "on" : "off"} · ${EARNING_RULE_TEXT[rule.id].cap}\n` +
    `Evidence: ${EARNING_RULE_TEXT[rule.id].evidence}`);
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Earning rules", input.config.earning.enabled ? "Guild earning is on" : "Guild earning is off, so nothing below pays yet"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(lines.join("\n") || "Rates are unavailable just now."))
    .addTextDisplayComponents(text((input.otherEarningLines ?? []).join("\n") || "No other rules."));
  if (rules.length) {
    container.addActionRowComponents(selectRow(new StringSelectMenuBuilder()
      .setCustomId(actionId(input, "earning-rule-select"))
      .setPlaceholder("Choose a rule to change")
      .addOptions(rules.map((rule) => ({
        label: EARNING_RULE_TEXT[rule.id].label,
        value: rule.id,
        description: `+${rule.amount} · ${earningRuleOn(input, rule) ? "on" : "off"}`,
      })))));
  }
  return container.addActionRowComponents(backRow(input, "earning", "Back to Earning"));
}

function earningRuleEdit(input: DuskSetupPanelV2Input): ContainerBuilder {
  const draft = input.earningRuleDraft;
  const saved = input.earningRules?.find((rule) => rule.id === draft?.id);
  if (!draft || !saved) return earningRulesView(input);
  const hasOwnSwitch = draft.id === "proactiveSwap";
  const changed = draft.amount !== saved.amount || draft.enabled !== saved.enabled;
  const container = new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, EARNING_RULE_TEXT[draft.id].label, "Choose values, then save"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Saved now:** +${saved.amount} · ${earningRuleOn(input, saved) ? "on" : "off"}\n` +
      (changed ? `**Selected, not saved:** +${draft.amount}${hasOwnSwitch ? "" : ` · ${draft.enabled ? "on" : "off"}`}\n` : "") +
      (hasOwnSwitch ? "Turn this rule on or off from Earning → Change proactive swap.\n" : "") +
      "A change applies to activity after it is saved. Earlier activity keeps its old rate and no past entry is edited.",
    ));
  if (!hasOwnSwitch) {
    container.addActionRowComponents(selectRow(new StringSelectMenuBuilder()
      .setCustomId(actionId(input, "earning-rule-status"))
      .addOptions(
        { label: "On", value: "on", default: draft.enabled },
        { label: "Off", value: "off", default: !draft.enabled },
      )));
  }
  return container
    .addActionRowComponents(buttonRow(
      button(input, "earning-rule-amount", "Set amount", ButtonStyle.Secondary),
      button(input, "earning-rule-confirm", "Save", ButtonStyle.Success, !changed),
    ))
    .addActionRowComponents(backRow(input, "earning-rules", "Back to rules"));
}

function earningReview(input: DuskSetupPanelV2Input, proactive: boolean): ContainerBuilder {
  return settingEditor(input, {
    setting: proactive ? "proactive" : "earning",
    title: proactive ? "Proactive swap" : "Guild earning",
    note: `Runtime: ${input.earningRuntimeReady ? "ready" : "blocked"}. Turning on starts at save time; no earlier activity is credited.`,
    choices: [
      { value: "on", label: "On", description: "New qualifying activity earns Duskits" },
      { value: "off", label: "Off", description: "No new Duskits are earned" },
    ],
    back: "earning",
    backLabel: "Back to Earning",
  });
}

function eligibilityView(input: DuskSetupPanelV2Input): ContainerBuilder {
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Eligibility", "Guild rules for every member"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Account policy:** ${input.config.accountEligibility.requireVerifiedAccounts ? "Verified linked accounts required" : "Current linked accounts accepted"}\n` +
      `**Market requirements:** open Guild rules to see and change each one. FWA and other clans are set separately.\n` +
      `Check a member or add an exception in \`/dusk admin\`.`,
    ))
    .addActionRowComponents(buttonRow(
      button(input, "navigate-eligibility-rules", "Guild rules", ButtonStyle.Primary),
      button(input, "navigate-account-policy-review", "Account policy", ButtonStyle.Secondary),
    ))
    .addActionRowComponents(backRow(input, "overview"));
}

function eligibilityRules(input: DuskSetupPanelV2Input): ContainerBuilder {
  const rules = input.eligibilityRules?.slice(0, 25) ?? [];
  const ruleSelect = rules.length
    ? new StringSelectMenuBuilder()
      .setCustomId(actionId(input, "eligibility-rule-select"))
      .setPlaceholder("Select a guild eligibility rule")
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(rules.map((rule) => ({
        label: safeText(rule.label || rule.id, 100),
        value: rule.id,
        description: `${rule.status} · ${rule.applicability.status === "unknown" ? "applicability unknown" : safeText(rule.applicability.label, 60)}`,
        default: rule.id === input.selectedEligibilityRuleId,
      })))
    : null;
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Guild eligibility rules", `Page ${input.eligibilityRulesPage + 1}`))
    .addTextDisplayComponents(text(input.eligibilityRules === null
      ? "Guild eligibility rules are unavailable right now. No status, duration, applicability, or exception default is inferred."
      : rules.length === 0
        ? "No guild eligibility rules were returned. This does not mean members are eligible."
        : `${rules.map((rule) => `**${safeText(rule.label || rule.id, 80)}:** ${rule.status}${rule.durationDays.status === "known" && rule.durationDays.days !== null ? ` · ${rule.durationDays.days} days` : ""}`).join("\n").slice(0, 3200)}\n\nSelect a requirement to change it.`))
    .addSeparatorComponents(new SeparatorBuilder());
  if (ruleSelect) container.addActionRowComponents(selectRow(ruleSelect));
  const pageButtons: ButtonBuilder[] = [];
  if (input.eligibilityRulesHasPreviousPage) pageButtons.push(button(input, "eligibility-rules-previous", "Previous rules"));
  if (input.eligibilityRulesHasNextPage) pageButtons.push(button(input, "eligibility-rules-next", "Next rules"));
  if (pageButtons.length) container.addActionRowComponents(buttonRow(...pageButtons));
  container.addActionRowComponents(backRow(input, "eligibility", "Back to Eligibility"));
  return container;
}

function selectedEligibilityRule(input: DuskSetupPanelV2Input): DuskSetupEligibilityRuleView | null {
  return input.eligibilityRules?.find((rule) => rule.id === input.selectedEligibilityRuleId) ?? null;
}

function eligibilityRuleDetail(input: DuskSetupPanelV2Input): ContainerBuilder {
  const rule = selectedEligibilityRule(input);
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Eligibility rule", rule ? safeText(rule.label || rule.id, 100) : "No rule selected"))
    .addSeparatorComponents(new SeparatorBuilder());
  if (!rule) {
    container.addTextDisplayComponents(text("Select a rule from Guild rules to see its current service-provided state."));
  } else {
    container.addTextDisplayComponents(text(
      `**Current state:** ${rule.status}\n` +
      `**Applicability:** ${rule.applicability.status === "unknown" ? "Unknown · policy decision pending" : safeText(rule.applicability.label, 200)}\n` +
      `**Evidence duration:** ${rule.durationDays.status === "unknown" ? "Unknown" : rule.durationDays.days === null ? "Default" : `${rule.durationDays.days} days`}\n` +
      `**Policy revision:** ${safeText(rule.revision, 80)}\n${safeText(rule.description, 600)}`,
    ));
    if (rule.applicability.status === "unknown") {
      container.addTextDisplayComponents(text("Editing is disabled until the policy service resolves applicability. No non-FWA behavior is assumed."));
    } else if (rule.status === "unknown") {
      container.addTextDisplayComponents(text("The current rule state is unknown. Refresh the rule service before editing."));
    } else {
      container.addActionRowComponents(buttonRow(button(input, "navigate-eligibility-rule-edit", "Edit required state or duration", ButtonStyle.Primary)));
    }
  }
  container.addActionRowComponents(backRow(input, "eligibility-rules", "Back to Guild rules"));
  return container;
}

function validRuleDraft(input: DuskSetupPanelV2Input, rule: DuskSetupEligibilityRuleView | null): boolean {
  const draft = input.pendingEligibilityRuleEdit;
  const keepsDefault = draft?.durationDays === null && rule?.durationDays.status === "known" && rule.durationDays.days === null;
  return Boolean(
    rule &&
    draft &&
    rule.applicability.status === "known" &&
    rule.status !== "unknown" &&
    draft.ruleId === rule.id &&
    (draft.status === "disabled" || (draft.status === "required" && (keepsDefault || (Number.isSafeInteger(draft.durationDays) && draft.durationDays! > 0)))),
  );
}

function eligibilityRuleEdit(input: DuskSetupPanelV2Input): ContainerBuilder {
  const rule = selectedEligibilityRule(input);
  const draft = input.pendingEligibilityRuleEdit;
  const usable = Boolean(rule && rule.applicability.status === "known" && rule.status !== "unknown");
  const statusSelect = usable
    ? new StringSelectMenuBuilder()
      .setCustomId(actionId(input, "eligibility-rule-status"))
      .setPlaceholder("Set rule state")
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        { label: "Required", value: "required", default: draft?.status === "required" },
        { label: "Disabled", value: "disabled", default: draft?.status === "disabled" },
      )
    : null;
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Edit eligibility rule", rule ? safeText(rule.label || rule.id, 100) : "No rule selected"))
    .addSeparatorComponents(new SeparatorBuilder());
  if (!rule || !usable || !draft || draft.ruleId !== rule.id) {
    container.addTextDisplayComponents(text("This rule cannot be edited from the current service state. Refresh Guild rules and select it again."));
  } else {
    container.addTextDisplayComponents(text(
      `Current state: ${rule.status}\n` +
      `Current evidence duration: ${rule.durationDays.status === "unknown" ? "unknown" : rule.durationDays.days === null ? "default" : `${rule.durationDays.days} days`}\n` +
      `Draft state: ${draft.status ?? "not selected"}\n` +
      `Draft duration: ${draft.durationDays === null ? "default" : `${draft.durationDays} days`}\n` +
      `${safeText(rule.description, 300)} Lookback must be 1 to 180 days.`,
    ));
    if (statusSelect) container.addActionRowComponents(selectRow(statusSelect));
    if (draft.status === "required") {
      container.addActionRowComponents(buttonRow(button(input, "eligibility-rule-duration", "Set evidence duration (days)", ButtonStyle.Secondary)));
    }
    container.addActionRowComponents(buttonRow(button(input, "navigate-eligibility-rule-review", "Review rule change", ButtonStyle.Primary, !validRuleDraft(input, rule))));
  }
  container.addActionRowComponents(backRow(input, "eligibility-rule", "Back to rule details"));
  return container;
}

function eligibilityRuleReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  const rule = selectedEligibilityRule(input);
  const draft = input.pendingEligibilityRuleEdit;
  const valid = validRuleDraft(input, rule);
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review eligibility rule change", rule ? safeText(rule.label || rule.id, 100) : "No rule selected"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(rule && draft?.ruleId === rule.id
      ? `Current state: ${rule.status} · ${rule.durationDays.status === "unknown" ? "duration unknown" : rule.durationDays.days === null ? "no duration" : `${rule.durationDays.days} days`}\n` +
        `Proposed state: ${draft.status ?? "not selected"}${draft.status === "required" ? ` · ${draft.durationDays === null ? "default duration" : `${draft.durationDays} days`}` : ""}\n` +
        `Applicability: ${rule.applicability.status === "known" ? safeText(rule.applicability.label, 160) : "unknown"}\n` +
        `Policy revision: ${safeText(rule.revision, 80)}`
      : "The selected rule or draft is no longer available. Refresh before confirming."))
    .addActionRowComponents(buttonRow(button(input, "eligibility-rule-confirm", "Confirm rule change", ButtonStyle.Danger, !valid)))
    .addActionRowComponents(backRow(input, "eligibility-rule-edit", "Back to rule edit"));
}

/** A clean nickname can be bought only when the server offers it at a price and the operator approved the sale. */
export function isDuskNicknameSellable(config: DuskGuildEconomyConfig, saleApproved: boolean): boolean {
  const { enabled, priceDuskits } = duskCleanNicknameSetting(config);
  return saleApproved && enabled && priceDuskits !== null;
}

function nicknamePriceLabel(priceDuskits: number | null): string {
  return priceDuskits === null ? "no price set" : `${priceDuskits} Duskits`;
}

function rewardItemLines(input: DuskSetupPanelV2Input): string[] {
  const nickname = duskCleanNicknameSetting(input.config);
  const sale = isDuskNicknameSellable(input.config, input.nicknameSaleApproved === true)
    ? "sale approved"
    : `off sale${input.nicknameSaleApproved ? "" : " (operator approval missing)"}`;
  return [
    `**Clean nickname (7 days):** ${nickname.enabled ? "on" : "off"} · ${nicknamePriceLabel(nickname.priceDuskits)} · ${sale}`,
    "**Clan-wide +1:** off sale · eligibility, price and delivery rules are not approved",
    "**Custom responses:** parked",
  ];
}

function marketView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const product = input.config.market.personalPlusOne;
  const shop = input.guildShopItems ?? [];
  const shopLines = shop.slice(0, 10).map((item) => `${safeText(item.name, 60)}: ${item.price} Duskits`);
  if (shop.length > 10) shopLines.push(`and ${shop.length - 10} more`);
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Market", `Guild feature: ${input.config.market.mode} · revision ${input.config.revision}`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Personal +1:** ${product.enabled ? "on" : "off"} · ${product.priceDuskits} Duskits\n` +
      `${rewardItemLines(input).join("\n")}\n` +
      `**Market runtime:** ${input.marketRuntimeReady ? "ready" : "blocked"} · **Purchase hold:** ${safeText(input.marketHold, 80)}`,
    ))
    .addTextDisplayComponents(text(`**This server's own items** (managed with \`/shop\`)\n${shopLines.join("\n") || "None."}`))
    .addActionRowComponents(selectRow(new StringSelectMenuBuilder()
      .setCustomId(actionId(input, "market-item-select"))
      .setPlaceholder("Choose an item to change")
      .addOptions(
        { label: "Personal +1", value: "personal-plus-one", description: `${product.enabled ? "on" : "off"} · ${product.priceDuskits} Duskits` },
        {
          label: "Clean nickname",
          value: "clean-nickname",
          description: `${duskCleanNicknameSetting(input.config).enabled ? "on" : "off"} · ${nicknamePriceLabel(duskCleanNicknameSetting(input.config).priceDuskits)}`,
        },
      )))
    .addActionRowComponents(buttonRow(button(input, "navigate-market-review", "Change purchase status", ButtonStyle.Primary)))
    .addActionRowComponents(backRow(input, "overview"));
}

function marketItemView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const product = input.config.market.personalPlusOne;
  const roleSelect = new RoleSelectMenuBuilder()
    .setCustomId(actionId(input, "market-role"))
    .setPlaceholder("Choose the role a purchase awards")
    .setMinValues(1)
    .setMaxValues(1);
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Personal +1", "One extra giveaway entry"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Status:** ${product.enabled ? "on" : "off"}\n` +
      `**Price:** ${product.priceDuskits} Duskits · **Award role:** ${product.roleId ? `<@&${product.roleId}>` : "not set"}\n` +
      `**Role readiness:** ${safeText(input.marketRoleStatus, 120)}\n` +
      "Existing reservations keep their snapshotted terms.",
    ))
    .addActionRowComponents(buttonRow(
      button(input, "navigate-market-item-status", "Turn on or off"),
      button(input, "navigate-market-price-review", "Change price"),
    ))
    .addActionRowComponents(selectRow(roleSelect))
    .addActionRowComponents(backRow(input, "market", "Back to Market"));
}

function marketItemStatus(input: DuskSetupPanelV2Input): ContainerBuilder {
  const selling = input.config.market.mode === "open";
  const blocked = !selling ? null
    : !input.marketRuntimeReady ? "Market runtime is blocked."
    : input.marketRoleStatus !== "ready" ? `Award role: ${input.marketRoleStatus}.` : null;
  return settingEditor(input, {
    setting: "market-item",
    title: "Personal +1 status",
    note: selling
      ? "The Market is open, so turning this on lets members buy it now."
      : "The Market is not open. Opening purchases also turns this item on.",
    choices: [
      { value: "on", label: "On", description: "Sold while the Market is open", blocked },
      { value: "off", label: "Off", description: "Not sold; existing reservations are kept" },
    ],
    back: "market-item",
    backLabel: "Back to item",
  });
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
    .addActionRowComponents(backRow(input, "market-item", "Back to item"));
}

function marketNicknameView(input: DuskSetupPanelV2Input): ContainerBuilder {
  const nickname = duskCleanNicknameSetting(input.config);
  return new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(heading(input, "Clean nickname", "The member's name without the clan tag for 7 days"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Status:** ${nickname.enabled ? "on" : "off"}\n` +
      `**Price:** ${nicknamePriceLabel(nickname.priceDuskits)}\n` +
      `**Operator sale approval:** ${input.nicknameSaleApproved ? "approved" : "not approved, so members cannot buy it"}\n` +
      "Existing purchases keep their snapshotted terms.",
    ))
    .addActionRowComponents(buttonRow(
      button(input, "navigate-market-nickname-status", "Turn on or off"),
      button(input, "navigate-market-nickname-price", "Change price"),
    ))
    .addActionRowComponents(backRow(input, "market", "Back to Market"));
}

function marketNicknameStatus(input: DuskSetupPanelV2Input): ContainerBuilder {
  const blocked = duskCleanNicknameSetting(input.config).priceDuskits === null ? "Set a price first." : null;
  return settingEditor(input, {
    setting: "nickname-item",
    title: "Clean nickname status",
    note: input.nicknameSaleApproved
      ? "While the Market is open, turning this on lets members buy it now."
      : "Members cannot buy it until the operator also approves the sale.",
    choices: [
      { value: "on", label: "On", description: "Offered in this server", blocked },
      { value: "off", label: "Off", description: "Not sold; existing purchases are kept" },
    ],
    back: "market-nickname",
    backLabel: "Back to item",
  });
}

function marketNicknamePrice(input: DuskSetupPanelV2Input): ContainerBuilder {
  const current = duskCleanNicknameSetting(input.config).priceDuskits;
  const next = input.pendingNicknamePriceDuskits ?? null;
  const valid = next !== null && Number.isSafeInteger(next) && next >= 1 && next <= DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE;
  return new ContainerBuilder()
    .setAccentColor(0xb58128)
    .addTextDisplayComponents(heading(input, "Review clean nickname price", "Applies to new purchases after confirmation"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `Current price: ${nicknamePriceLabel(current)}\n` +
      `Proposed price: ${valid ? `${next} Duskits` : "not entered"}\n` +
      "Existing purchases keep their snapshotted terms.",
    ))
    .addActionRowComponents(buttonRow(
      valid
        ? button(input, "market-nickname-price-confirm", `Confirm ${next} Duskits`, ButtonStyle.Danger)
        : button(input, "market-nickname-price-enter", "Enter price (1–1,000,000)", ButtonStyle.Primary),
    ))
    .addActionRowComponents(backRow(input, "market-nickname", "Back to item"));
}

function marketReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  // Without a ready +1 role the Market can still open for the clean nickname alone.
  const nicknameOnly = input.marketRoleStatus !== "ready" &&
    isDuskNicknameSellable(input.config, input.nicknameSaleApproved === true);
  const blocked = !input.marketRuntimeReady
    ? "Market runtime is blocked."
    : input.marketRoleStatus !== "ready" && !nicknameOnly
      ? `Award role: ${input.marketRoleStatus}.`
      : input.marketHold === "held" || input.marketHold === "unavailable" ? `Purchase hold: ${input.marketHold}.` : null;
  return settingEditor(input, {
    setting: "market-mode",
    title: "Market purchases",
    note: (nicknameOnly
      ? "Opening sells the clean nickname only. Personal +1 stays off until its role is ready. "
      : `Personal +1 price: ${input.config.market.personalPlusOne.priceDuskits} Duskits. Opening needs a ready role and runtime. `) +
      "Existing reservations keep their snapshotted terms.",
    choices: [
      { value: "open", label: "Open for purchases", description: "Members can buy new items", blocked },
      { value: "held", label: "Hold new purchases", description: "Existing reservations are kept" },
    ],
    back: "market",
    backLabel: "Back to Market",
  });
}

function accountPolicyReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  return settingEditor(input, {
    setting: "account-policy",
    title: "Account policy",
    note: "This changes only the guild account-verification requirement. Other Market rules and evidence checks remain in force.",
    choices: [
      { value: "linked", label: "Allow linked accounts", description: "A current linked account is enough" },
      { value: "verified", label: "Require verified accounts", description: "Members must verify with an API token" },
    ],
    back: "eligibility",
    backLabel: "Back to Eligibility",
  });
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
      button(input, "navigate-transfer-paid-review", "Paid transfers", ButtonStyle.Secondary, !currentlyOpen && !input.config.transfer.paidEnabled),
    ));
  container.addActionRowComponents(backRow(input, "overview"));
  return container;
}

function transferPaidReview(input: DuskSetupPanelV2Input): ContainerBuilder {
  return settingEditor(input, {
    setting: "paid",
    title: "Paid transfers",
    note: `Transfer Hub: ${input.config.transfer.mode}. Platform payout hold: ${input.transferHold.payout ? "active" : "clear"}. No backpay.`,
    choices: [
      { value: "on", label: "On", description: "New eligible transfers are paid", blocked: input.config.transfer.mode === "on" ? null : "Open Transfer Hub first." },
      { value: "off", label: "Off", description: "No new paid transfers" },
    ],
    back: "transfer",
    backLabel: "Back to Transfer Hub",
  });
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
    .addTextDisplayComponents(heading(input, "Administration", "Access and existing wallet operations"))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(text(
      `**Panel access:** a freshly verified Discord Administrator in this guild who opened this private panel.\n` +
      `**Members:** use /dusk admin for eligibility, Duskit adjustments, history and audit.\n` +
      `**Other wallet operations:** /dusk-admin reverse, resolve, reconcile and consume-win.\n` +
      `Guild setup changes are audited by the settings owner; wallet commands retain their separate authorization and audit checks.`,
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
    case "earning-rules": container = earningRulesView(input); break;
    case "earning-rule-edit": container = earningRuleEdit(input); break;
    case "earning-review": container = earningReview(input, false); break;
    case "proactive-review": container = earningReview(input, true); break;
    case "eligibility": container = eligibilityView(input); break;
    case "eligibility-rules": container = eligibilityRules(input); break;
    case "eligibility-rule": container = eligibilityRuleDetail(input); break;
    case "eligibility-rule-edit": container = eligibilityRuleEdit(input); break;
    case "eligibility-rule-review": container = eligibilityRuleReview(input); break;
    case "account-policy-review": container = accountPolicyReview(input); break;
    case "market": container = marketView(input); break;
    case "market-item": container = marketItemView(input); break;
    case "market-item-status": container = marketItemStatus(input); break;
    case "market-price-review": container = marketPriceReview(input); break;
    case "market-nickname": container = marketNicknameView(input); break;
    case "market-nickname-status": container = marketNicknameStatus(input); break;
    case "market-nickname-price": container = marketNicknamePrice(input); break;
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
  if (input.control.configRevision !== input.current.configRevision) return { allowed: false, reason: "stale-config" };
  if (input.control.panelStateRevision !== input.current.panelStateRevision) return { allowed: false, reason: "stale-panel-state" };
  if (input.control.action !== input.current.action) return { allowed: false, reason: "wrong-action" };
  if (input.control.memberId !== input.current.memberId) return { allowed: false, reason: "wrong-member" };
  if (input.control.ruleId !== input.current.ruleId) return { allowed: false, reason: "wrong-rule" };
  if (input.control.evidenceRevision !== input.current.evidenceRevision) return { allowed: false, reason: "stale-evidence" };
  if (input.control.policyRevision !== input.current.policyRevision) return { allowed: false, reason: "stale-policy" };
  const memberExceptionAction = /eligibility-(waive|restore)/.test(input.control.action);
  if (memberExceptionAction && (!input.current.memberId || !input.current.ruleId || !input.current.evidenceRevision || !input.current.policyRevision)) {
    return { allowed: false, reason: "member-binding-required" };
  }
  const ruleBoundAction = input.control.action === "eligibility-rule-confirm" ||
    input.control.action === "eligibility-rule-status" ||
    input.control.action === "eligibility-rule-duration" ||
    input.control.action === "navigate-eligibility-rule-edit" ||
    input.control.action === "navigate-eligibility-rule-review";
  if (ruleBoundAction && (!input.current.ruleId || !input.current.policyRevision)) {
    return { allowed: false, reason: "rule-binding-required" };
  }
  const targetsMember = memberExceptionAction || input.control.action === "eligibility-member-check" || input.current.memberId !== null;
  if (targetsMember && (!input.selectedTargetMemberId || !input.selectedMemberGuildId)) {
    return { allowed: false, reason: "member-not-in-guild" };
  }
  if (input.control.action !== "eligibility-member-check" && targetsMember && input.current.memberId !== input.selectedTargetMemberId) {
    return { allowed: false, reason: "wrong-member" };
  }
  if (input.selectedMemberGuildId !== undefined && input.selectedMemberGuildId !== input.panelGuildId) {
    return { allowed: false, reason: "member-not-in-guild" };
  }
  return { allowed: true };
}

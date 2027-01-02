import { duskCode, duskEvidenceNarrative, duskRuleText, duskSourceLabel } from "../helper/duskAuditNarrative";
import { prisma } from "../prisma";
import { formatClanBadgeEmoji } from "../helper/clanBadgeEmoji";
import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  MessageComponentInteraction,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { DuskLedgerTransactionType, DuskReversalResolutionType } from "@prisma/client";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import {
  DuskAuditEntryPage,
  DuskAuditLedgerEntry,
  DuskAuditReversalRequest,
  DuskLedgerAmbiguousOutcomeError,
  DuskInsufficientBalanceError,
  DuskLedgerAlreadyReversedError,
  DuskLedgerIdempotencyConflictError,
  DuskLedgerReversalPendingError,
  DuskLedgerValidationError,
  DuskLedgerMutationReference,
  DuskLedgerMutationResult,
  DuskPendingReversalResolutionResult,
  DuskSourceEventAudit,
  duskLedgerService,
  DuskBalanceSummary,
} from "../services/DuskLedgerService";
import { dozzleLog } from "../helper/dozzleLogger";
import { DUSKIT_EMOJI_COMPONENT, formatDuskits, getDuskitsEmoji } from "../helper/duskitsDisplay";
import { runDuskAdminEntitlement } from "./duskAdminEntitlement";

const AUDIT_PAGE_SIZE = 8;
const RECENT_ENTRY_LIMIT = 5;
const MAX_HISTORY_PAGES = 50;
const REVERSAL_PAGE_SIZE = 8;
const MAX_REVERSAL_PAGES = 7;
const AUDIT_TIMEOUT_MS = 10 * 60 * 1000;
const MUTATION_TIMEOUT_MS = 5 * 60 * 1000;
const DUSK_WALLET_MUTATION_FLAG = "DUSK_WALLET_MUTATIONS_ENABLED";
const PRODUCTION_ENVIRONMENT_VALUES = new Set(["prod", "production", "live"]);
const OPTIONAL_RUNTIME_ENVIRONMENT_KEYS = ["DEPLOY_ENV", "APP_ENV", "ENVIRONMENT", "NODE_ENV"] as const;

type AdminInteractionEvidence = {
  inGuild?: () => boolean;
  guildId?: string | null;
  guild?: unknown | null;
  member?: unknown | null;
  memberPermissions?: { has: (permission: bigint) => boolean } | null;
};

const DISCORD_EMBED_FIELD_LIMIT = 1024;
const DISCORD_EMBED_TOTAL_LIMIT = 6000;

type AuditMember = {
  id: string;
  displayName: string;
  username: string;
};

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function sanitize(value: unknown, maxLength = 240): string {
  const normalized = String(value ?? "")
    .replaceAll("@", "@\u200b")
    .replaceAll("```", "''' ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return truncate(normalized || "—", maxLength);
}

function formatAmount(amount: number): string {
  return amount > 0 ? `+${amount}` : String(amount);
}

export function transactionLabel(transactionType: DuskLedgerTransactionType): string {
  switch (transactionType) {
    case DuskLedgerTransactionType.EARNING:
      return "EARNING";
    case DuskLedgerTransactionType.SPEND:
      return "SPEND";
    case DuskLedgerTransactionType.CORRECTION:
      return "CORRECTION";
    case DuskLedgerTransactionType.REVERSAL:
      return "REVERSAL";
    default:
      return "UNKNOWN";
  }
}

function formatTimestamp(value: Date): string {
  const timestamp = Math.floor(value.getTime() / 1000);
  return `<t:${timestamp}:f>`;
}

function formatEntryValue(entry: DuskAuditLedgerEntry, currencyEmoji: string | null): string {
  const lines = [
    `Type: ${transactionLabel(entry.transactionType)} · Amount: ${formatDuskits(formatAmount(entry.amount), currencyEmoji)}`,
    `When: ${formatTimestamp(entry.createdAt)} · Reason: ${sanitize(entry.reason, 180)}`,
    `Actor identity: ${sanitize(entry.actorIdentityId, 80)} · Source: ${duskSourceLabel(entry.sourceEventType)} ${duskCode(entry.sourceEventId, 120)}`,
    `Policy: ${sanitize(entry.policyVersion, 64)} · Original: ${sanitize(entry.reversalOfId, 80)}`,
    `Reversal(s): ${sanitize(entry.reversals.map((reversal) => reversal.id).join(", "), 160)}`,
  ];
  return truncate(lines.join("\n"), 1024);
}

function buildMemberLabel(member: AuditMember): string {
  return `${sanitize(member.displayName, 80)} (${sanitize(member.username, 80)}) · ID ${sanitize(member.id, 80)}`;
}

type AuditEmbedField = {
  name: string;
  value: string;
  inline?: boolean;
};

function embedTextLength(embed: EmbedBuilder): number {
  const data = embed.toJSON();
  return [
    data.title,
    data.description,
    data.footer?.text,
    data.author?.name,
    ...(data.fields ?? []).flatMap((field) => [field.name, field.value]),
  ].reduce((total, value) => total + (value?.length ?? 0), 0);
}

function allocateFieldValueBudgets(desiredLengths: number[], available: number): number[] {
  if (desiredLengths.length === 0) return [];
  if (desiredLengths.reduce((total, length) => total + length, 0) <= available) {
    return desiredLengths;
  }

  const minimumBudget = desiredLengths.length;
  const usable = Math.max(minimumBudget, available);
  const fairBudget = Math.floor(usable / desiredLengths.length);
  const remainder = usable % desiredLengths.length;
  const budgets = desiredLengths.map((desiredLength, index) =>
    Math.min(desiredLength, fairBudget + (index < remainder ? 1 : 0)),
  );
  let unallocated = usable - budgets.reduce((total, length) => total + length, 0);
  for (let index = 0; unallocated > 0 && index < budgets.length; index += 1) {
    const extra = Math.min(unallocated, desiredLengths[index] - budgets[index]);
    budgets[index] += extra;
    unallocated -= extra;
  }
  return budgets;
}

function addBudgetedFields(embed: EmbedBuilder, fields: AuditEmbedField[]): void {
  const normalizedFields = fields.map((field) => ({
    ...field,
    name: truncate(field.name, 256),
    value: truncate(field.value, DISCORD_EMBED_FIELD_LIMIT),
  }));
  const existingTextLength = embedTextLength(embed);
  const fieldNameLength = normalizedFields.reduce((total, field) => total + field.name.length, 0);
  const availableValueLength = DISCORD_EMBED_TOTAL_LIMIT - existingTextLength - fieldNameLength;
  const budgets = allocateFieldValueBudgets(
    normalizedFields.map((field) => field.value.length),
    availableValueLength,
  );
  embed.addFields(
    normalizedFields.map((field, index) => ({
      ...field,
      value: truncate(field.value, Math.min(DISCORD_EMBED_FIELD_LIMIT, budgets[index])),
    })),
  );
}

function addEntryFields(embed: EmbedBuilder, entries: DuskAuditLedgerEntry[], currencyEmoji: string | null): void {
  if (entries.length === 0) {
    addBudgetedFields(embed, [{ name: "Transactions", value: "No transactions recorded." }]);
    return;
  }
  addBudgetedFields(
    embed,
    entries.map((entry, index) => ({
      name: `${index + 1}. ${sanitize(entry.id, 100)}`,
      value: formatEntryValue(entry, currencyEmoji),
      inline: false,
    })),
  );
}

function buildWalletEmbed(input: {
  member: AuditMember;
  balance: DuskBalanceSummary;
  lifetimeEarned: number;
  entries: DuskAuditLedgerEntry[];
  reversalCount: number;
}, currencyEmoji: string | null): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("Duskits administrator audit")
    .setDescription(`Target member: ${buildMemberLabel(input.member)}`);
  addBudgetedFields(embed, [
      { name: "Available balance", value: formatDuskits(input.balance.available, currencyEmoji), inline: true },
      ...(input.balance.reserved > 0
        ? [{ name: "Held for a purchase", value: formatDuskits(input.balance.reserved, currencyEmoji), inline: true }]
        : []),
      { name: "Lifetime qualifying earned", value: formatDuskits(input.lifetimeEarned, currencyEmoji), inline: true },
      {
        name: "Reversal requests",
        value: `Showing ${input.reversalCount} latest request(s); bounded sample capped at 50.`,
        inline: true,
      },
  ]);
  addEntryFields(embed, input.entries, currencyEmoji);
  return embed;
}

function buildHistoryEmbed(
  member: AuditMember,
  page: DuskAuditEntryPage,
  pageNumber: number,
  currencyEmoji: string | null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("Duskits transaction audit")
    .setDescription(`Target member: ${buildMemberLabel(member)}`)
    .setFooter({ text: `History page ${pageNumber}/${MAX_HISTORY_PAGES}` });
  addEntryFields(embed, page.entries, currencyEmoji);
  return embed;
}

function buildReversalValue(request: DuskAuditReversalRequest, currencyEmoji: string | null): string {
  const resolution = request.resolution;
  return truncate(
    [
      `Status: ${resolution ? resolution.resolutionType : "PENDING"}`,
      `Requested: ${formatDuskits(formatAmount(request.requestedAmount), currencyEmoji)} · Created: ${formatTimestamp(request.createdAt)}`,
      `Reason: ${sanitize(request.reason, 180)}`,
      `Requesting actor identity: ${sanitize(request.actorIdentityId, 80)}`,
      `Original: ${sanitize(request.originalEntryId, 80)} · Amount: ${formatDuskits(formatAmount(request.originalEntry.amount), currencyEmoji)} · ${formatTimestamp(request.originalEntry.createdAt)}`,
      `Original reason: ${sanitize(request.originalEntry.reason, 150)} · Source: ${sanitize(request.sourceEventType, 64)}:${sanitize(request.sourceEventId, 120)}`,
      resolution
        ? `Reviewing actor identity: ${sanitize(resolution.actorIdentityId, 80)} · Reviewed: ${formatTimestamp(resolution.createdAt)} · Review reason: ${sanitize(resolution.reason, 150)}`
        : "Reviewing actor: — · Reviewed: —",
      `Resolution entry: ${sanitize(resolution?.resolutionEntryId, 80)}`,
    ].join("\n"),
    1024,
  );
}

function buildReversalEmbed(
  member: AuditMember,
  requests: DuskAuditReversalRequest[],
  pageNumber: number,
  currencyEmoji: string | null,
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("Duskits reversal review audit")
    .setDescription(
      `Target member: ${buildMemberLabel(member)}\nRead-only inspection; no request or resolution state was changed.`,
    )
    .setFooter({ text: `Reversal page ${pageNumber}/${MAX_REVERSAL_PAGES}` });
  if (requests.length === 0) {
    addBudgetedFields(embed, [{ name: "Reversal requests", value: "No reversal requests recorded." }]);
    return embed;
  }
  addBudgetedFields(
    embed,
    requests.map((request, index) => ({
      name: `${index + 1}. ${sanitize(request.id, 100)}`,
      value: buildReversalValue(request, currencyEmoji),
      inline: false,
    })),
  );
  return embed;
}

export function buildSourceEmbed(member: AuditMember, detail: DuskSourceEventAudit, clanBadge: string | null = null): EmbedBuilder {
  const sourceEvent = detail.sourceEvent;
  const claimStatus = detail.claimRecordedForEntry ? "RECORDED" : "MISSING / UNVERIFIED";
  const operational = detail.operationalEvidence;
  const claims = detail.claims.length > 0
    ? detail.claims
        .slice(0, 8)
        .map(
          (claim) =>
            `${duskCode(claim.id, 80)} · wallet: ${claim.walletId === detail.entry.walletId ? "target member" : "other wallet (not displayed)"} · entry: ${duskCode(claim.ledgerEntryId, 80)} · beneficiary identity: ${sanitize(claim.beneficiaryIdentityId, 100)} · ${formatTimestamp(claim.createdAt)}`,
        )
        .join("\n")
    : "No source-event claims are available.";
  const claimsHeader = `${claimStatus}\nSample: ${detail.claims.length} of ${detail.claimsTotal} claim(s)`;
  const claimsOverflow = detail.claimsSampleTruncated
    ? `…and ${Math.max(0, detail.claimsTotal - detail.claims.length)} more claim(s) not shown in this bounded sample.`
    : "";
  const fixedClaimsLength = claimsHeader.length + (claimsOverflow ? claimsOverflow.length + 1 : 0);
  const claimsBodyBudget = Math.max(0, DISCORD_EMBED_FIELD_LIMIT - fixedClaimsLength - 1);
  const claimsValue = [
    claimsHeader,
    truncate(claims, claimsBodyBudget),
    claimsOverflow,
  ]
    .filter(Boolean)
    .join("\n");
  const { entry } = detail;
  const summary = [
    entry.amount === undefined ? null : `Amount: ${formatAmount(entry.amount)} Duskits`,
    entry.createdAt ? `When: ${formatTimestamp(entry.createdAt)}` : null,
    entry.reason ? `Reason: ${sanitize(entry.reason, 300)}` : null,
    entry.actorDiscordUserId ? `By: <@${entry.actorDiscordUserId}>` : null,
  ].filter(Boolean).join("\n");
  const embed = new EmbedBuilder()
    .setTitle("Duskits source-event audit")
    .setDescription(`Target member: ${buildMemberLabel(member)}`);
  addBudgetedFields(embed, [
      {
        name: "What happened",
        value: `${duskSourceLabel(entry.sourceEventType)}${summary ? `\n${summary}` : ""}`,
      },
      {
        name: "Operational evidence",
        value: `${operational.status}\n${duskEvidenceNarrative(detail, clanBadge)}`,
      },
      {
        name: "Earning rule",
        value: duskRuleText(detail),
      },
      {
        name: "Eligibility at the time",
        value: "Not recorded for this entry. The member's current status is not shown here.",
      },
      {
        name: "Source-event claims",
        value: claimsValue,
      },
      {
        name: "Ledger source reference",
        value: [
          `Entry ${duskCode(entry.id, 64)}`,
          `Event ${duskCode(entry.sourceEventId, 120)}`,
          sourceEvent ? `Source event ${duskCode(sourceEvent.id, 64)}, saved ${formatTimestamp(sourceEvent.createdAt)}` : "No saved source-event row.",
          `Server ${duskCode(sourceEvent?.responsibleGuildId ?? entry.guildId, 30)}`,
          "A reference alone is not proof.",
        ].join("\n"),
      },
  ]);
  return embed;
}

function buildWalletRow(prefix: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:history`)
      .setLabel("Transaction history")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${prefix}:reversals`)
      .setLabel("Reversal review")
      .setStyle(ButtonStyle.Secondary),
  );
}

export function buildHistoryControls(
  prefix: string,
  pageNumber: number,
  page: DuskAuditEntryPage,
  currencyEmoji: string | null,
): Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:newer`)
      .setLabel("Newer")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(pageNumber <= 1),
    new ButtonBuilder()
      .setCustomId(`${prefix}:older`)
      .setLabel("Older")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!page.hasMore || pageNumber >= MAX_HISTORY_PAGES),
    new ButtonBuilder()
      .setCustomId(`${prefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${prefix}:reversals`)
      .setLabel("Reversals")
      .setStyle(ButtonStyle.Secondary),
  );
  const rows: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> = [row];
  if (page.entries.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`${prefix}:source`)
      .setPlaceholder("Inspect source-event detail")
      .addOptions(
        page.entries.map((entry) => ({
          label: truncate(`${transactionLabel(entry.transactionType)} ${formatAmount(entry.amount)}${currencyEmoji ? "" : " Duskits"}`, 100),
          description: truncate(`${entry.id} · ${entry.sourceEventType}`, 100),
          value: entry.id,
          emoji: currencyEmoji ? DUSKIT_EMOJI_COMPONENT : undefined,
        })),
      );
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select));
  }
  return rows;
}

function buildReversalControls(
  prefix: string,
  pageNumber: number,
  pageCount: number,
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:reversal-newer`)
      .setLabel("Newer")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(pageNumber <= 1),
    new ButtonBuilder()
      .setCustomId(`${prefix}:reversal-older`)
      .setLabel("Older")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(pageNumber >= pageCount),
    new ButtonBuilder()
      .setCustomId(`${prefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${prefix}:history`)
      .setLabel("History")
      .setStyle(ButtonStyle.Secondary),
  );
}

function buildSourceControls(prefix: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:history`)
      .setLabel("Back to history")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${prefix}:wallet`)
      .setLabel("Wallet")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${prefix}:reversals`)
      .setLabel("Reversals")
      .setStyle(ButtonStyle.Secondary),
  );
}

function isAuthorizedDuskAdminInteraction(
  interaction: AdminInteractionEvidence,
  invokingAdminId: string,
  userId: string,
  guildId: string,
): boolean {
  try {
    return (
      userId === invokingAdminId &&
      interaction.guildId === guildId &&
      Boolean(interaction.inGuild?.()) &&
      Boolean(interaction.guild) &&
      Boolean(interaction.member) &&
      Boolean(interaction.memberPermissions) &&
      Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
    );
  } catch {
    return false;
  }
}

export function hasDuskAdministratorPermission(
  interaction: AdminInteractionEvidence,
): boolean {
  try {
    return (
      Boolean(interaction.inGuild?.()) &&
      Boolean(interaction.guildId) &&
      Boolean(interaction.guild) &&
      Boolean(interaction.member) &&
      Boolean(interaction.memberPermissions) &&
      Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
    );
  } catch {
    return false;
  }
}

function makeMember(target: { id: string; displayName?: string; user?: { username?: string } }): AuditMember {
  return {
    id: target.id,
    displayName: target.displayName || target.user?.username || target.id,
    username: target.user?.username || target.id,
  };
}

export type DuskAdminMutationDraft =
  | {
      kind: "adjust";
      targetId: string;
      target: AuditMember;
      amount: number;
      reason: string;
      sourceEventType: string;
      sourceEventId: string;
      idempotencyKey: string;
    }
  | {
      kind: "reverse";
      targetId: string;
      target: AuditMember;
      originalEntryId: string;
      reason: string;
      sourceEventType: string;
      sourceEventId: string;
      idempotencyKey: string;
    }
  | {
      kind: "resolve";
      targetId: string;
      target: AuditMember;
      reversalRequestId: string;
      resolutionType: DuskReversalResolutionType;
      reason: string;
      request: DuskAuditReversalRequest;
    };

function getAdminSubcommand(interaction: ChatInputCommandInteraction): string {
  try {
    return interaction.options.getSubcommand(false) ?? "audit";
  } catch {
    return "audit";
  }
}

export function isDuskMutationRuntimeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const pollingMode = String(env.POLLING_MODE ?? "").trim().toLowerCase();
  const pollingEnvironment = String(env.POLLING_ENV ?? "").trim().toLowerCase();
  if (pollingMode !== "active" || !PRODUCTION_ENVIRONMENT_VALUES.has(pollingEnvironment)) return false;

  for (const key of OPTIONAL_RUNTIME_ENVIRONMENT_KEYS) {
    const configuredValue = String(env[key] ?? "").trim().toLowerCase();
    if (configuredValue && !PRODUCTION_ENVIRONMENT_VALUES.has(configuredValue)) return false;
  }

  return String(env[DUSK_WALLET_MUTATION_FLAG] ?? "").trim().toLowerCase() === "true";
}

function mutationOptionDefinitions() {
  return [
    {
      name: "user",
      description: "Current guild member whose wallet is being corrected",
      type: ApplicationCommandOptionType.User,
      required: true,
    },
    {
      name: "amount",
      description: "Signed Duskits adjustment; negative debits are balance-checked",
      type: ApplicationCommandOptionType.Integer,
      required: true,
      minValue: -2_147_483_647,
      maxValue: 2_147_483_647,
    },
    {
      name: "reason",
      description: "Nonempty technical correction reason",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 500,
    },
  ];
}

function reverseOptionDefinitions() {
  return [
    {
      name: "user",
      description: "Current guild member whose wallet is being reviewed",
      type: ApplicationCommandOptionType.User,
      required: true,
    },
    {
      name: "transaction",
      description: "Original ledger entry ID to reverse",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 64,
    },
    {
      name: "reason",
      description: "Nonempty technical reversal reason",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 500,
    },
    {
      name: "source-type",
      description: "Durable reversal case type",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 64,
    },
    {
      name: "source-id",
      description: "Durable reversal case identifier",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 128,
    },
    {
      name: "idempotency-key",
      description: "Stable key for safe retries of this exact reversal",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 128,
    },
  ];
}

function resolveOptionDefinitions() {
  return [
    {
      name: "user",
      description: "Current guild member who owns the pending review",
      type: ApplicationCommandOptionType.User,
      required: true,
    },
    {
      name: "request",
      description: "Pending reversal request ID",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 64,
    },
    {
      name: "action",
      description: "Apply only if the balance can remain nonnegative, or decline",
      type: ApplicationCommandOptionType.String,
      required: true,
      choices: [
        { name: "Apply reversal", value: "apply" },
        { name: "Decline reversal", value: "decline" },
      ],
    },
    {
      name: "reason",
      description: "Nonempty review resolution reason",
      type: ApplicationCommandOptionType.String,
      required: true,
      maxLength: 500,
    },
  ];
}

function buildMutationPreview(draft: DuskAdminMutationDraft, currencyEmoji: string | null): string {
  if (draft.kind === "adjust") {
    return [
      "**Confirm technical Duskits adjustment**",
      `Target: ${buildMemberLabel(draft.target)}`,
      `Signed amount: ${formatDuskits(formatAmount(draft.amount), currencyEmoji)}`,
      `Reason: ${sanitize(draft.reason, 300)}`,
      `Source: ${sanitize(draft.sourceEventType, 64)}:${sanitize(draft.sourceEventId, 128)}`,
      `Idempotency key: ${sanitize(draft.idempotencyKey, 128)}`,
      "This appends one immutable correction entry. It is not a routine reward or a voluntary refund.",
    ].join("\n");
  }
  if (draft.kind === "reverse") {
    return [
      "**Confirm technical Duskits reversal**",
      `Target: ${buildMemberLabel(draft.target)}`,
      `Original transaction: ${sanitize(draft.originalEntryId, 80)}`,
      `Reason: ${sanitize(draft.reason, 300)}`,
      `Source: ${sanitize(draft.sourceEventType, 64)}:${sanitize(draft.sourceEventId, 128)}`,
      `Idempotency key: ${sanitize(draft.idempotencyKey, 128)}`,
      "If the wallet cannot absorb the reversal, this creates an auditable pending review instead of a negative balance.",
    ].join("\n");
  }
  return [
    `**Confirm pending reversal ${draft.resolutionType === DuskReversalResolutionType.APPLIED ? "application" : "decline"}**`,
    `Target: ${buildMemberLabel(draft.target)}`,
    `Request: ${sanitize(draft.reversalRequestId, 80)}`,
    `Requested amount: ${formatDuskits(formatAmount(draft.request.requestedAmount), currencyEmoji)}`,
    `Original transaction: ${sanitize(draft.request.originalEntryId, 80)}`,
    `Review reason: ${sanitize(draft.reason, 300)}`,
    `Original request key: ${sanitize(draft.request.idempotencyKey, 128)}`,
    draft.resolutionType === DuskReversalResolutionType.APPLIED
      ? "Apply appends the compensating entry only if the wallet remains nonnegative."
      : "Decline records an immutable resolution without changing the wallet.",
  ].join("\n");
}

function buildMutationControls(prefix: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:confirm`)
      .setLabel("Confirm")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${prefix}:cancel`)
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary),
  );
}

export function buildMutationReference(draft: DuskAdminMutationDraft): DuskLedgerMutationReference {
  if (draft.kind === "adjust") {
    return {
      operation: "correction",
      idempotencyKey: draft.idempotencyKey,
      sourceEventType: draft.sourceEventType,
      sourceEventId: draft.sourceEventId,
    };
  }
  if (draft.kind === "reverse") {
    return {
      operation: "reversal",
      idempotencyKey: draft.idempotencyKey,
      sourceEventType: draft.sourceEventType,
      sourceEventId: draft.sourceEventId,
      originalEntryId: draft.originalEntryId,
    };
  }
  return {
    operation: "pending-reversal-resolution",
    idempotencyKey: draft.request.idempotencyKey,
    sourceEventType: draft.request.sourceEventType,
    sourceEventId: draft.request.sourceEventId,
    originalEntryId: draft.request.originalEntryId,
    reversalRequestId: draft.reversalRequestId,
  };
}

function mergeMutationReferences(
  preferred: DuskLedgerMutationReference | undefined,
  fallback: DuskLedgerMutationReference,
): DuskLedgerMutationReference {
  return {
    operation: preferred?.operation ?? fallback.operation,
    ledgerEntryId: preferred?.ledgerEntryId ?? fallback.ledgerEntryId,
    idempotencyKey: preferred?.idempotencyKey ?? fallback.idempotencyKey,
    sourceEventType: preferred?.sourceEventType ?? fallback.sourceEventType,
    sourceEventId: preferred?.sourceEventId ?? fallback.sourceEventId,
    originalEntryId: preferred?.originalEntryId ?? fallback.originalEntryId,
    reversalRequestId: preferred?.reversalRequestId ?? fallback.reversalRequestId,
  };
}

function formatMutationReference(reference: DuskLedgerMutationReference): string {
  const values = [
    reference.reversalRequestId ? `request=${sanitize(reference.reversalRequestId, 80)}` : null,
    reference.ledgerEntryId ? `ledger-entry=${sanitize(reference.ledgerEntryId, 80)}` : null,
    reference.originalEntryId ? `transaction=${sanitize(reference.originalEntryId, 80)}` : null,
    reference.sourceEventType && reference.sourceEventId
      ? `source=${sanitize(reference.sourceEventType, 64)}:${sanitize(reference.sourceEventId, 128)}`
      : null,
    reference.idempotencyKey ? `idempotency=${sanitize(reference.idempotencyKey, 128)}` : null,
  ].filter((value): value is string => Boolean(value));
  return values.join(" · ") || "reference unavailable";
}

function addResultReference(
  result: DuskLedgerMutationResult | DuskPendingReversalResolutionResult,
  reference: DuskLedgerMutationReference,
): DuskLedgerMutationReference {
  const ledgerEntryId = result.outcome === "applied"
    ? result.entry.id
    : result.outcome === "resolved" && result.entry
      ? result.entry.id
      : undefined;
  return ledgerEntryId ? { ...reference, ledgerEntryId } : reference;
}

export function formatMutationError(
  error: unknown,
  fallbackReference: DuskLedgerMutationReference = { operation: "correction" },
): string {
  if (error instanceof DuskLedgerAmbiguousOutcomeError) {
    return [
      "**Duskits mutation outcome requires reconciliation**",
      "The database outcome is uncertain; no rollback is assumed. Do not retry with changed provenance.",
      `Reconcile privately using: ${formatMutationReference(mergeMutationReferences(error.reference, fallbackReference))}`,
    ].join("\n");
  }
  if (error instanceof DuskInsufficientBalanceError) {
    return "No wallet change was recorded: this is more than the available balance. Duskits held for a purchase cannot be debited.";
  }
  if (error instanceof DuskLedgerAlreadyReversedError) {
    return "No wallet change was recorded: that transaction is already reversed.";
  }
  if (error instanceof DuskLedgerReversalPendingError) {
    return "No wallet change was recorded: that transaction already has a pending review.";
  }
  if (error instanceof DuskLedgerIdempotencyConflictError) {
    return "No wallet change was recorded: the idempotency or provenance key conflicts with an existing request.";
  }
  if (error instanceof DuskLedgerValidationError) {
    return `No wallet change was recorded: ${sanitize(error.message, 400)}`;
  }
  return [
    "**Duskits mutation outcome requires reconciliation**",
    "The database outcome could not be confirmed; no rollback is assumed.",
    `Reconcile privately using: ${formatMutationReference(fallbackReference)}`,
  ].join("\n");
}

function formatMutationPreparationError(error: unknown): string {
  if (error instanceof DuskLedgerValidationError) {
    return `Duskits mutation could not be prepared: ${sanitize(error.message, 400)} No ledger operation was attempted.`;
  }
  return "Duskits mutation could not be prepared; no ledger operation was attempted.";
}

function formatMutationResult(
  result: DuskLedgerMutationResult | DuskPendingReversalResolutionResult,
  reference: DuskLedgerMutationReference,
  currencyEmoji: string | null,
): string {
  if (result.outcome === "pending_review") {
    return [
      "**Pending reversal review recorded**",
      `Request: ${sanitize(result.reversalRequest.id, 80)}`,
      `Requested amount: ${formatDuskits(formatAmount(result.reversalRequest.requestedAmount), currencyEmoji)}`,
      `Current balance: ${formatDuskits(result.balance, currencyEmoji)}`,
      `Reconcile: ${formatMutationReference(reference)}`,
      "No negative balance or reversal entry was created.",
    ].join("\n");
  }
  if (result.outcome === "resolved") {
    return [
      `**Pending reversal ${result.resolution.resolutionType === DuskReversalResolutionType.APPLIED ? "applied" : "declined"}**`,
      `Resolution: ${sanitize(result.resolution.id, 80)}${result.duplicate ? " (idempotent replay)" : ""}`,
      result.entry ? `Ledger entry: ${sanitize(result.entry.id, 80)} · Amount: ${formatDuskits(formatAmount(result.entry.amount), currencyEmoji)}` : "Ledger entry: none",
      `Balance: ${formatDuskits(result.balance, currencyEmoji)}`,
      `Reconcile: ${formatMutationReference(reference)}`,
    ].join("\n");
  }
  return [
    `**Duskits ${result.entry.transactionType.toLowerCase()} applied**${result.duplicate ? " (idempotent replay)" : ""}`,
    `Ledger entry: ${sanitize(result.entry.id, 80)} · Amount: ${formatDuskits(formatAmount(result.entry.amount), currencyEmoji)}`,
    `Balance: ${formatDuskits(result.balance, currencyEmoji)}`,
    `Reconcile: ${formatMutationReference(reference)}`,
  ].join("\n");
}

async function deliverMutationOutcome(
  component: MessageComponentInteraction,
  content: string,
  reference: DuskLedgerMutationReference,
  committed: boolean,
): Promise<void> {
  const payload = {
    content,
    components: [],
    allowedMentions: { parse: [] },
  };
  try {
    await component.editReply(payload);
    return;
  } catch (error) {
    dozzleLog.error(
      `[dusk-admin] mutation_response_failed committed=${committed ? 1 : 0} references=${sanitize(formatMutationReference(reference), 300)} error=${sanitize(String(error), 200)}`,
    );
  }

  const fallbackContent = committed
    ? [
        "**Duskits mutation completed, but Discord could not update the original confirmation.**",
        "The ledger mutation completed; no rollback is assumed.",
        `Reconcile privately using: ${formatMutationReference(reference)}`,
      ].join("\n")
    : content;
  try {
    await component.followUp({
      content: fallbackContent,
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  } catch (fallbackError) {
    dozzleLog.error(
      `[dusk-admin] mutation_response_fallback_failed committed=${committed ? 1 : 0} references=${sanitize(formatMutationReference(reference), 300)} error=${sanitize(String(fallbackError), 200)}`,
    );
  }
}

async function runDuskAdminMutation(
  interaction: ChatInputCommandInteraction,
  subcommand: "adjust" | "reverse" | "resolve",
): Promise<void> {
  if (!hasDuskAdministratorPermission(interaction)) {
    dozzleLog.warn(
      `[dusk-admin] mutation_denied guild=${interaction.guildId ?? "unknown"} reason=administrator_evidence_unavailable_or_missing`,
    );
    await interaction.reply({
      content: "This wallet mutation requires the Discord Administrator permission in a guild.",
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (!isDuskMutationRuntimeAllowed()) {
    dozzleLog.warn(
      `[dusk-admin] mutation_denied guild=${interaction.guildId ?? "unknown"} reason=runtime_not_explicitly_enabled_production`,
    );
    await interaction.reply({
      content: "Duskits wallet mutations are disabled outside the explicitly enabled active production runtime.",
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
    return;
  }

  const guild = interaction.guild;
  if (!guild || !interaction.guildId) {
    await interaction.reply({
      content: "This wallet mutation requires a current guild context.",
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
    return;
  }

  // Acknowledge first: the member lookup can outlast Discord's three-second window.
  await interaction.deferReply({ ephemeral: true });

  let targetUser: { id: string };
  try {
    targetUser = interaction.options.getUser("user", true);
  } catch {
    await interaction.editReply({
      content: "A current guild member target is required.",
      allowedMentions: { parse: [] },
    });
    return;
  }

  let targetMember: { id: string; displayName?: string; user?: { username?: string } } | null;
  try {
    targetMember = await guild.members.fetch({ user: targetUser.id, force: true });
  } catch {
    targetMember = null;
  }
  if (!targetMember || targetMember.id !== targetUser.id) {
    await interaction.editReply({
      content: "I could not verify that target as a current member of this guild.",
      allowedMentions: { parse: [] },
    });
    return;
  }

  const target = makeMember(targetMember);
  let draft: DuskAdminMutationDraft;
  try {
    if (subcommand === "adjust") {
      draft = {
        kind: "adjust",
        targetId: target.id,
        target,
        amount: interaction.options.getInteger("amount", true),
        reason: interaction.options.getString("reason", true),
        // Provenance and retry safety come from this command invocation, not from typed identifiers.
        sourceEventType: "admin-adjust",
        sourceEventId: interaction.id,
        idempotencyKey: `admin-adjust:${interaction.id}`,
      };
    } else if (subcommand === "reverse") {
      draft = {
        kind: "reverse",
        targetId: target.id,
        target,
        originalEntryId: interaction.options.getString("transaction", true),
        reason: interaction.options.getString("reason", true),
        sourceEventType: interaction.options.getString("source-type", true),
        sourceEventId: interaction.options.getString("source-id", true),
        idempotencyKey: interaction.options.getString("idempotency-key", true),
      };
    } else {
      const reversalRequestId = interaction.options.getString("request", true);
      const action = interaction.options.getString("action", true);
      const request = await duskLedgerService.getReversalRequest(interaction.guildId!, target.id, reversalRequestId);
      if (!request) {
        await interaction.editReply({
          content: "That reversal request was not found for the verified target member.",
            allowedMentions: { parse: [] },
        });
        return;
      }
      if (action !== "apply" && action !== "decline") {
        throw new DuskLedgerValidationError("action must be apply or decline.");
      }
      draft = {
        kind: "resolve",
        targetId: target.id,
        target,
        reversalRequestId,
        resolutionType: action === "apply" ? DuskReversalResolutionType.APPLIED : DuskReversalResolutionType.DECLINED,
        reason: interaction.options.getString("reason", true),
        request,
      };
    }
  } catch (error) {
    await interaction.editReply({
      content: formatMutationPreparationError(error),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const prefix = `dusk-admin:mutation:${interaction.id}`;
  await interaction.editReply({
    content: buildMutationPreview(draft, getDuskitsEmoji(interaction.guild)),
    components: [buildMutationControls(prefix)],
    allowedMentions: { parse: [] },
  });

  const message = await interaction.fetchReply();
  if (!("createMessageComponentCollector" in message)) return;
  const collector = message.createMessageComponentCollector({
    time: MUTATION_TIMEOUT_MS,
    filter: (component: MessageComponentInteraction) => component.customId.startsWith(prefix),
  });

  collector.on("collect", async (component: MessageComponentInteraction) => {
    let mutationAttempted = false;
    const reference = buildMutationReference(draft);
    try {
      if (!isAuthorizedDuskAdminInteraction(component, interaction.user.id, component.user.id, interaction.guildId!)) {
        await component.reply({
          content: "This wallet mutation session is no longer authorized.",
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (!component.isButton()) return;
      if (component.customId === `${prefix}:cancel`) {
        await component.update({
          content: "Wallet mutation cancelled; no ledger state changed.",
          components: [],
          allowedMentions: { parse: [] },
        });
        collector.stop("cancelled");
        return;
      }
      if (component.customId !== `${prefix}:confirm`) return;
      await component.deferUpdate();

      let currentTarget;
      try {
        currentTarget = await interaction.guild?.members.fetch({ user: draft.targetId, force: true });
      } catch {
        currentTarget = null;
      }
      if (!currentTarget || currentTarget.id !== draft.targetId) {
        await component.editReply({
          content: "The target is no longer a verified current guild member; no ledger operation was attempted.",
          components: [],
          allowedMentions: { parse: [] },
        });
        collector.stop("target_membership_changed");
        return;
      }

      if (
        !isAuthorizedDuskAdminInteraction(component, interaction.user.id, component.user.id, interaction.guildId!) ||
        !isDuskMutationRuntimeAllowed()
      ) {
        await component.editReply({
          content: "Wallet mutation authorization is no longer active; no ledger operation was attempted.",
          components: [],
          allowedMentions: { parse: [] },
        });
        collector.stop("authorization_changed");
        return;
      }

      mutationAttempted = true;
      let result: DuskLedgerMutationResult | DuskPendingReversalResolutionResult | undefined;
      let mutationError: unknown;
      try {
        const actorDiscordUserId = interaction.user.id;
        if (draft.kind === "adjust") {
          result = await duskLedgerService.recordCorrection({
            guildId: interaction.guildId!,
            discordUserId: draft.targetId,
            amount: draft.amount,
            sourceEventType: draft.sourceEventType,
            sourceEventId: draft.sourceEventId,
            idempotencyKey: draft.idempotencyKey,
            reason: draft.reason,
            actorDiscordUserId,
          });
        } else if (draft.kind === "reverse") {
          result = await duskLedgerService.reverse({
            guildId: interaction.guildId!,
            discordUserId: draft.targetId,
            originalEntryId: draft.originalEntryId,
            sourceEventType: draft.sourceEventType,
            sourceEventId: draft.sourceEventId,
            idempotencyKey: draft.idempotencyKey,
            reason: draft.reason,
            actorDiscordUserId,
          });
        } else {
          result = await duskLedgerService.resolvePendingReversal({
            guildId: interaction.guildId!,
            discordUserId: draft.targetId,
            reversalRequestId: draft.reversalRequestId,
            resolutionType: draft.resolutionType,
            reason: draft.reason,
            actorDiscordUserId,
          });
        }
      } catch (error) {
        mutationError = error;
      }

      const content = mutationError
        ? formatMutationError(mutationError, reference)
        : formatMutationResult(result!, addResultReference(result!, reference), getDuskitsEmoji(component.guild));
      await deliverMutationOutcome(
        component,
        content,
        result ? addResultReference(result, reference) : reference,
        Boolean(result),
      );
      collector.stop("completed");
    } catch (error) {
      if (mutationAttempted) {
        await deliverMutationOutcome(component, formatMutationError(error, reference), reference, false);
        collector.stop("completed");
        return;
      }
      const failure = {
        content: "Duskits mutation verification failed; no ledger operation was attempted.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      };
      if (component.replied || component.deferred) await component.followUp(failure).catch(() => undefined);
      else await component.reply(failure).catch(() => undefined);
    }
  });

  collector.on("end", async () => {
    await interaction.editReply({ components: [] }).catch(() => undefined);
  });
}

export const DuskAdmin: Command = {
  name: "dusk-admin",
  enforcedAudience: { audience: "administrator" },
  description: "Administrator-only Duskits wallet audit and technical controls",
  suppressVisibilityOption: true,
  options: [
    {
      name: "audit",
      description: "Inspect one current guild member's Duskits wallet",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "user",
          description: "Current member to inspect",
          type: ApplicationCommandOptionType.User,
          required: true,
        },
      ],
    },
    {
      name: "adjust",
      description: "Preview and append one signed technical correction",
      type: ApplicationCommandOptionType.Subcommand,
      options: mutationOptionDefinitions(),
    },
    {
      name: "reverse",
      description: "Preview and append one technical reversal",
      type: ApplicationCommandOptionType.Subcommand,
      options: reverseOptionDefinitions(),
    },
    {
      name: "resolve",
      description: "Preview and resolve one pending reversal review",
      type: ApplicationCommandOptionType.Subcommand,
      options: resolveOptionDefinitions(),
    },
    {
      name: "reconcile",
      description: "Settle or return one held Duskits purchase from delivery evidence",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "user", description: "Member with a held purchase", type: ApplicationCommandOptionType.User, required: true },
        { name: "reason", description: "Why this check is needed", type: ApplicationCommandOptionType.String, required: true },
        { name: "item", description: "Which purchase (personal +1 if not chosen)", type: ApplicationCommandOptionType.String, required: false,
          choices: [{ name: "Personal +1", value: "personal" }, { name: "Clean nickname", value: "nickname" }] },
      ],
    },
    {
      name: "consume-win",
      description: "End a member's Duskits +1 entry after a verified giveaway win",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "user", description: "Giveaway winner", type: ApplicationCommandOptionType.User, required: true },
        { name: "win-message", description: "Link to the message announcing the win", type: ApplicationCommandOptionType.String, required: true },
        { name: "reason", description: "Win details", type: ApplicationCommandOptionType.String, required: true },
        { name: "item", description: "Which entry won (personal +1 if not chosen)", type: ApplicationCommandOptionType.String, required: false,
          choices: [{ name: "Personal +1", value: "personal" }, { name: "Clan-wide +1", value: "sponsorship" }] },
      ],
    },
  ],
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    _cocService: CoCService,
  ) => {
    const subcommand = getAdminSubcommand(interaction);
    if (subcommand === "adjust" || subcommand === "reverse" || subcommand === "resolve") {
      await runDuskAdminMutation(interaction, subcommand);
      return;
    }
    if ((subcommand === "reconcile" || subcommand === "consume-win") && hasDuskAdministratorPermission(interaction)) {
      await runDuskAdminEntitlement(interaction, subcommand, {
        runtimeAllowed: () => isDuskMutationRuntimeAllowed(),
        componentAllowed: (component) =>
          isAuthorizedDuskAdminInteraction(component, interaction.user.id, component.user.id, interaction.guildId!),
      });
      return;
    }
    if (!hasDuskAdministratorPermission(interaction)) {
      dozzleLog.warn(
        `[dusk-admin] denied guild=${interaction.guildId ?? "unknown"} reason=administrator_evidence_unavailable_or_missing`,
      );
      await interaction.reply({
        content: "This audit requires the Discord Administrator permission in a guild.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({
        content: "This audit requires a current guild context.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }

    let targetMember;
    try {
      const targetUser = interaction.options.getUser("user", true);
      targetMember = await guild.members.fetch({ user: targetUser.id, force: true });
    } catch {
      dozzleLog.warn(
        `[dusk-admin] target_membership_unverified guild=${interaction.guildId ?? "unknown"}`,
      );
      await interaction.reply({
        content: "I could not verify that target as a current member of this guild.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }

    if (!targetMember) {
      await interaction.reply({
        content: "I could not verify that target as a current member of this guild.",
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
      return;
    }

    const target = makeMember(targetMember);
    const guildId = interaction.guildId!;
    const invokingAdminId = interaction.user.id;
    const prefix = `dusk-admin:${interaction.id}`;

    await interaction.deferReply({ ephemeral: true });

    try {
      const [balance, lifetimeEarned, recentPage, reversalRequests] = await Promise.all([
        duskLedgerService.getBalanceSummary(guildId, target.id),
        duskLedgerService.getLifetimeEarned(guildId, target.id),
        duskLedgerService.listAuditEntryPage(guildId, target.id, null, RECENT_ENTRY_LIMIT),
        duskLedgerService.listReversalRequests(guildId, target.id, 50),
      ]);

      let historyPages: DuskAuditEntryPage[] = [];
      let reversalPageNumber = 1;
      let view: "wallet" | "history" | "source" | "reversals" = "wallet";

      const renderWallet = async (component?: ButtonInteraction): Promise<void> => {
        view = "wallet";
        const payload = {
          embeds: [
              buildWalletEmbed({
              member: target,
              balance,
              lifetimeEarned,
              entries: recentPage.entries,
              reversalCount: reversalRequests.length,
              }, getDuskitsEmoji(interaction.guild)),
          ],
          components: [buildWalletRow(prefix)],
          allowedMentions: { parse: [] as never[] },
        };
        if (component) await component.editReply(payload);
        else await interaction.editReply(payload);
      };

      const renderHistory = async (component?: ButtonInteraction): Promise<void> => {
        view = "history";
        if (historyPages.length === 0) {
          historyPages.push(await duskLedgerService.listAuditEntryPage(guildId, target.id, null, AUDIT_PAGE_SIZE));
        }
        const page = historyPages.at(-1)!;
        const payload = {
          embeds: [buildHistoryEmbed(target, page, historyPages.length, getDuskitsEmoji(interaction.guild))],
          components: buildHistoryControls(prefix, historyPages.length, page, getDuskitsEmoji(interaction.guild)),
          allowedMentions: { parse: [] as never[] },
        };
        if (component) await component.editReply(payload);
        else await interaction.editReply(payload);
      };

      const renderReversals = async (component?: ButtonInteraction): Promise<void> => {
        view = "reversals";
        const pageCount = Math.max(1, Math.min(MAX_REVERSAL_PAGES, Math.ceil(reversalRequests.length / REVERSAL_PAGE_SIZE)));
        reversalPageNumber = Math.max(1, Math.min(reversalPageNumber, pageCount));
        const start = (reversalPageNumber - 1) * REVERSAL_PAGE_SIZE;
        const payload = {
          embeds: [buildReversalEmbed(target, reversalRequests.slice(start, start + REVERSAL_PAGE_SIZE), reversalPageNumber, getDuskitsEmoji(interaction.guild))],
          components: [buildReversalControls(prefix, reversalPageNumber, pageCount)],
          allowedMentions: { parse: [] as never[] },
        };
        if (component) await component.editReply(payload);
        else await interaction.editReply(payload);
      };

      const renderSource = async (component: StringSelectMenuInteraction): Promise<void> => {
        const entryId = component.values[0];
        if (!entryId) return;
        const detail = await duskLedgerService.getSourceEventAudit(guildId, target.id, entryId);
        if (!detail) {
          await component.followUp({
            content: "That transaction's source detail is unavailable.",
            ephemeral: true,
            allowedMentions: { parse: [] },
          });
          return;
        }
        view = "source";
        const clanTag = detail.operationalEvidence.record?.clanTag;
        const clan = typeof clanTag === "string"
          ? await prisma.trackedClan.findFirst({ where: { tag: clanTag }, select: { clanBadge: true } }).catch(() => null)
          : null;
        await component.editReply({
          embeds: [buildSourceEmbed(target, detail, formatClanBadgeEmoji(clan?.clanBadge ?? null) || null)],
          components: [buildSourceControls(prefix)],
          allowedMentions: { parse: [] },
        });
      };

      await renderWallet();
      const message = await interaction.fetchReply();
      if (!("createMessageComponentCollector" in message)) return;

      const collector = message.createMessageComponentCollector({
        time: AUDIT_TIMEOUT_MS,
        filter: (component) => component.customId.startsWith(prefix),
      });

      const handleComponent = async (
        component: MessageComponentInteraction,
      ): Promise<void> => {
        try {
          if (!isAuthorizedDuskAdminInteraction(component, invokingAdminId, component.user.id, guildId)) {
            await component.reply({
              content: "This administrator audit session is no longer authorized.",
              ephemeral: true,
              allowedMentions: { parse: [] },
            });
            return;
          }

          // Acknowledge before any ledger read; every view below edits the acknowledged message.
          await component.deferUpdate();
          if (component.isStringSelectMenu()) {
            await renderSource(component);
            return;
          }
          if (!component.isButton()) return;

          if (component.customId === `${prefix}:history`) {
            await renderHistory(component);
          } else if (component.customId === `${prefix}:reversals`) {
            await renderReversals(component);
          } else if (component.customId === `${prefix}:wallet`) {
            await renderWallet(component);
          } else if (component.customId === `${prefix}:older` && view === "history") {
            const current = historyPages.at(-1);
            if (current?.hasMore && current.nextCursor && historyPages.length < MAX_HISTORY_PAGES) {
              historyPages.push(await duskLedgerService.listAuditEntryPage(guildId, target.id, current.nextCursor, AUDIT_PAGE_SIZE));
            }
            await renderHistory(component);
          } else if (component.customId === `${prefix}:newer` && view === "history") {
            if (historyPages.length > 1) historyPages.pop();
            await renderHistory(component);
          } else if (component.customId === `${prefix}:reversal-older` && view === "reversals") {
            reversalPageNumber += 1;
            await renderReversals(component);
          } else if (component.customId === `${prefix}:reversal-newer` && view === "reversals") {
            reversalPageNumber = Math.max(1, reversalPageNumber - 1);
            await renderReversals(component);
          } else {
            return;
          }
        } catch {
          const failure = {
            content: "Duskits audit data is temporarily unavailable. Please try again later.",
            ephemeral: true,
            allowedMentions: { parse: [] },
          };
          if (component.replied || component.deferred) await component.followUp(failure).catch(() => undefined);
          else await component.reply(failure).catch(() => undefined);
        }
      };

      collector.on("collect", handleComponent);
      const end = async (): Promise<void> => {
        await interaction.editReply({ components: [] }).catch(() => undefined);
      };
      collector.on("end", end);
    } catch {
      await interaction.editReply({
        content: "Duskits audit data is temporarily unavailable. Please try again later.",
        embeds: [],
        components: [],
        allowedMentions: { parse: [] },
      });
    }
  },
};

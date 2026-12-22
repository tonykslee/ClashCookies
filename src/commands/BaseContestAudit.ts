import { ApplicationCommandOptionType, ChatInputCommandInteraction, escapeMarkdown } from "discord.js";
import { BaseContestError } from "../services/BaseContestService";
import {
  AuditOverview,
  BASE_CONTEST_MAX_EXPLANATION_LENGTH,
  BASE_CONTEST_MAX_RULE_LENGTH,
  BASE_CONTEST_MAX_VIOLATIONS,
  BaseContestAuditService,
  EntryAudit,
} from "../services/BaseContestAuditService";

const NO_MENTIONS = { parse: [] as never[] };

export type AuditCommandService = Pick<
  BaseContestAuditService,
  "addViolation" | "removeViolation" | "completeAudit" | "getEntryAudit" | "getOverview"
>;

export function AUDIT_SUBCOMMAND_OPTION<T extends object>(contest: T) {
  return {
    name: "audit",
    description: "Record rule violations on locked entries (judges)",
    type: ApplicationCommandOptionType.Subcommand,
    options: [
      {
        name: "action", description: "show, add, remove or complete", type: ApplicationCommandOptionType.String, required: true,
        choices: ["show", "add", "remove", "complete"].map((value) => ({ name: value, value })),
      },
      { name: "entry", description: "Entry number (omit with show for progress)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 1 },
      { name: "rule", description: "For add: the rule broken", type: ApplicationCommandOptionType.String, required: false, max_length: BASE_CONTEST_MAX_RULE_LENGTH },
      { name: "explanation", description: "For add: what breaks it", type: ApplicationCommandOptionType.String, required: false, max_length: BASE_CONTEST_MAX_EXPLANATION_LENGTH },
      { name: "violation", description: "For remove: violation number", type: ApplicationCommandOptionType.Integer, required: false, min_value: 1 },
      { name: "errors", description: "For complete: confirm the error count (0 = clean)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 0, max_value: BASE_CONTEST_MAX_VIOLATIONS },
      contest,
    ],
  };
}

function renderEntryAudit({ entry, violations, errors }: EntryAudit) {
  const status = errors === null
    ? `Not complete. When finished: \`action:complete errors:${violations.length}\`.`
    : errors === 0 ? "Reviewed: **no errors**." : `Reviewed: **${errors} ${errors === 1 ? "error" : "errors"}**.`;
  return {
    content: [
      `Entry #${entry.sequence} · revision ${entry.version}${entry.threadId ? ` · <#${entry.threadId}>` : ""}`,
      `**${escapeMarkdown(entry.title)}** · <${entry.layoutLink}>`,
      status,
    ].join("\n"),
    embeds: violations.length
      ? [{ description: violations.map((v) => `**${v.number}.** ${escapeMarkdown(v.rule)} — ${escapeMarkdown(v.explanation)} (<@${v.judgeDiscordUserId}>)`).join("\n").slice(0, 4096) }]
      : [],
    allowedMentions: NO_MENTIONS,
  };
}

function renderOverview(overview: AuditOverview) {
  const list = (numbers: number[]) =>
    `${numbers.slice(0, 40).map((n) => `#${n}`).join(", ")}${numbers.length > 40 ? ` and ${numbers.length - 40} more` : ""}`;
  return {
    content: [
      `Audited ${overview.eligible - overview.unaudited.length}/${overview.eligible} eligible entries.`,
      ...(overview.unaudited.length ? [`Waiting: ${list(overview.unaudited)}`] : []),
      ...(overview.unsynced.length ? [`Post missing or out of date (resolve first): ${list(overview.unsynced)}`] : []),
    ].join("\n"),
    allowedMentions: NO_MENTIONS,
  };
}

/** Purpose: serve a judge's private audit actions; the caller has already gated, authorized and deferred. */
export async function runAuditSubcommand(
  interaction: ChatInputCommandInteraction,
  service: AuditCommandService,
): Promise<void> {
  const guildId = interaction.guildId!;
  const contestName = interaction.options.getString("contest", false);
  const action = interaction.options.getString("action", true);
  const sequence = interaction.options.getInteger("entry", false);
  if (sequence === null) {
    if (action !== "show") throw new BaseContestError("INVALID_AUDIT", "Pass the `entry` number.");
    await interaction.editReply(renderOverview(await service.getOverview({ guildId, contestName })));
    return;
  }
  const target = { guildId, contestName, sequence, judgeUserId: interaction.user.id };
  let audit: EntryAudit;
  if (action === "add") {
    audit = await service.addViolation({
      ...target,
      rule: interaction.options.getString("rule", false) ?? "",
      explanation: interaction.options.getString("explanation", false) ?? "",
    });
  } else if (action === "remove") {
    const number = interaction.options.getInteger("violation", false);
    if (number === null) throw new BaseContestError("INVALID_AUDIT", "Pass the `violation` number to remove.");
    audit = await service.removeViolation({ ...target, number });
  } else if (action === "complete") {
    const errors = interaction.options.getInteger("errors", false);
    if (errors === null) throw new BaseContestError("INVALID_AUDIT", "Confirm the count with `errors` (0 for a clean entry).");
    audit = await service.completeAudit({ ...target, errors });
  } else {
    audit = await service.getEntryAudit(target);
  }
  await interaction.editReply(renderEntryAudit(audit));
}

/** Purpose: pure rendering for the recruitment checklist buttons and the consolidated review panel. */
import type { TicketRecruitment, TicketRecruitmentAccount } from "@prisma/client";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from "discord.js";
import { BLACKLIST_TYPES, BLACKLIST_TYPE_TEXT, parseBlacklistType } from "../ClanRecruitmentProfileService";
import { formatExpectedStorage, formatWeightConflict, type WeightConflict } from "../WeightClaimReview";

export const RECRUITMENT_PREFIX = "ticket:rec:";
export const REC_ACCOUNTS = `${RECRUITMENT_PREFIX}accounts:`;
export const REC_LINK = `${RECRUITMENT_PREFIX}link:`;
export const REC_WEIGHT = `${RECRUITMENT_PREFIX}weight:`;
export const REC_PREFS = `${RECRUITMENT_PREFIX}prefs:`;
export const REC_PREF_TYPE = `${RECRUITMENT_PREFIX}ptype:`;
export const REC_PREF_FAMILY = `${RECRUITMENT_PREFIX}pfam:`;
export const REC_DONE = `${RECRUITMENT_PREFIX}done:`;
export const REC_PICK = `${RECRUITMENT_PREFIX}pick:`;
export const REC_WEIGHT_PICK = `${RECRUITMENT_PREFIX}wpick:`;
export const REC_LINK_MODAL = `${RECRUITMENT_PREFIX}linkm:`;
export const REC_SUBMIT_MODAL = `${RECRUITMENT_PREFIX}subm:`;
export const REC_REVIEW_PICK = `${RECRUITMENT_PREFIX}rv:`;
export const REC_APPROVE = `${RECRUITMENT_PREFIX}ap:`;
export const REC_REJECT = `${RECRUITMENT_PREFIX}rj:`;
export const REC_REJECT_MODAL = `${RECRUITMENT_PREFIX}rjm:`;

export const REVIEW_FOOTER_PREFIX = "Recruitment review · Ticket #";
export const EVIDENCE_PREFIX = "Dusk evidence";
export const APPLICANT_CHECKLIST_FIELD = "FWA recruitment checklist";
export const MAX_RECRUITMENT_ACCOUNTS = 10;
/** How long an unconfirmed review-panel post is left alone before it is searched for again (as for ticket creation). */
export const PANEL_SETTLE_MS = 5 * 60 * 1000;

export type RecruitmentAccountRow = TicketRecruitmentAccount;
export type ComponentKey = "weight" | "base";

/** Purpose: footer identifying a ticket's review panel when reconciling an unrecorded post. */
export function reviewFooter(number: number): string {
  return `${REVIEW_FOOTER_PREFIX}${number}`;
}

/** Purpose: the line of text marking the bot's temporary screenshot copy, used to find it again. */
export function evidenceLabel(number: number, playerTag: string, revision: number): string {
  return `${EVIDENCE_PREFIX} · ticket #${number} · \`${playerTag}\` · base r${revision}`;
}

/** Purpose: recognize an evidence copy among a ticket's messages. */
export function isEvidenceLabel(content: string | null | undefined, number: number): boolean {
  return String(content ?? "").startsWith(`${EVIDENCE_PREFIX} · ticket #${number} · `);
}

/** Purpose: the checklist buttons that sit beneath the welcome embeds. */
export function buildRecruitmentRow(ticketId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${REC_ACCOUNTS}${ticketId}`).setLabel("Accounts").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${REC_LINK}${ticketId}`).setLabel("Link Account").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${REC_WEIGHT}${ticketId}`).setLabel("Add Weight").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`${REC_PREFS}${ticketId}`).setLabel("Preferences").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${REC_DONE}${ticketId}`).setLabel("Done").setStyle(ButtonStyle.Success),
  );
}

type PreferenceFields = {
  preferredType?: string | null;
  familyFriendlyRequired?: boolean | null;
};

/** Purpose: one line stating the applicant's saved preferences; unset values are labelled as such. */
export function describePreferences(prefs: PreferenceFields): string {
  const type = parseBlacklistType(prefs.preferredType);
  const typeText = type
    ? `Type ${type} — ${BLACKLIST_TYPE_TEXT[type]}`
    : prefs.preferredType === "NONE"
      ? "BL: no preference"
      : "BL preference: choose one";
  const family =
    prefs.familyFriendlyRequired === true
      ? "family-friendly clan required"
      : prefs.familyFriendlyRequired === false
        ? "no family-friendly preference"
        : "family-friendly not chosen";
  return `Preferences: ${typeText} · ${family}`;
}

/** Purpose: the applicant's private preference pickers, each pre-selected with the saved value. */
export function buildPreferenceComponents(ticketId: string, prefs: PreferenceFields) {
  const current = parseBlacklistType(prefs.preferredType);
  const typeMenu = new StringSelectMenuBuilder()
    .setCustomId(`${REC_PREF_TYPE}${ticketId}`)
    .setPlaceholder("What kind of clan do you want?")
    .addOptions(
      ...BLACKLIST_TYPES.map((type) => ({
        label: `Type ${type}`,
        description: BLACKLIST_TYPE_TEXT[type],
        value: type,
        default: current === type,
      })),
      { label: "No preference", description: "Any blacklist type is fine", value: "NONE", default: prefs.preferredType === "NONE" },
    );
  const familyMenu = new StringSelectMenuBuilder()
    .setCustomId(`${REC_PREF_FAMILY}${ticketId}`)
    .setPlaceholder("Family-friendly clan?")
    .addOptions([
      { label: "Family-friendly clan required", value: "required", default: prefs.familyFriendlyRequired === true },
      { label: "No preference", value: "none", default: prefs.familyFriendlyRequired === false },
    ]);
  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(typeMenu),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(familyMenu),
  ];
}

type ApplicantChecklistAccount = Pick<
  TicketRecruitmentAccount,
  "playerTag" | "weightStatus" | "baseStatus"
>;

type WelcomeSummary = { abbreviation: string };

/** Purpose: render applicant-safe progress, evidence decisions and next actions on the opening message. */
export function buildApplicantChecklist(input: {
  ticket: { number: number };
  recruitment: Pick<TicketRecruitment, "readyAt"> & PreferenceFields;
  accounts: ApplicantChecklistAccount[];
  welcomes: WelcomeSummary[];
}): EmbedBuilder {
  const total = input.accounts.length;
  const submittedWeights = input.accounts.filter((account) => ["PENDING", "COMMITTING", "APPROVED"].includes(account.weightStatus)).length;
  const submittedBases = input.accounts.filter((account) => ["PENDING", "COMMITTING", "APPROVED"].includes(account.baseStatus)).length;
  const reviewState = (component: "Weight" | "Base", status: string): string => {
    if (status === "APPROVED") return `☑ ${component} approved`;
    if (status === "PENDING") return `☐ ${component} approved · Pending review`;
    if (status === "COMMITTING") return `☐ ${component} approved · Approval in progress`;
    if (status === "REJECTED") return `☐ ${component} approved · Correction needed`;
    if (status === "NONE") return `☐ ${component} approved · Not submitted`;
    return `☐ ${component} approved · Status unavailable`;
  };
  const missingEvidence = input.accounts.flatMap((account) => [
    ...(account.weightStatus === "NONE" || account.weightStatus === "REJECTED"
      ? [{ tag: account.playerTag, item: "Weight", correction: account.weightStatus === "REJECTED" }]
      : []),
    ...(account.baseStatus === "NONE" || account.baseStatus === "REJECTED"
      ? [{ tag: account.playerTag, item: "Base screenshot", correction: account.baseStatus === "REJECTED" }]
      : []),
  ]);
  const nextEvidence = missingEvidence.find((item) => item.correction) ?? missingEvidence[0];
  const preference = input.recruitment.preferredType;
  const selectedPreference = parseBlacklistType(preference) ?? (preference === "NONE" ? "No preference" : null);
  const nextAction = total === 0
    ? "Select linked accounts with Accounts, or link one with Link Account."
    : nextEvidence
      ? `${nextEvidence.correction ? "Correct" : "Submit"} ${nextEvidence.item} for \`${nextEvidence.tag}\` with Add Weight.`
      : !selectedPreference
        ? "Choose a BL type or No preference in Preferences."
        : input.recruitment.readyAt
          ? "Staff are reviewing your application. You can still update it with the controls below."
          : "Press Done to send your application to staff.";
  const welcomeNames = [...new Set(input.welcomes.map((welcome) => welcome.abbreviation.trim()).filter(Boolean))].sort();
  const allWelcomeNames = welcomeNames.join(", ");
  const welcomeText = allWelcomeNames.length <= 160
    ? allWelcomeNames
    : (() => {
        let shown = "";
        let count = 0;
        for (const name of welcomeNames) {
          const nextValue = shown ? `${shown}, ${name}` : name;
          if (nextValue.length > 140) break;
          shown = nextValue;
          count += 1;
        }
        return `${shown}${shown ? ", " : ""}+${welcomeNames.length - count} more`;
      })();
  const preferenceLine = selectedPreference
    ? `☑ BL preference: ${selectedPreference}`
    : "☐ BL preference: choose one";
  const familyLine = input.recruitment.familyFriendlyRequired === true
    ? ["Family-friendly preference (optional): Required"]
    : input.recruitment.familyFriendlyRequired === false
      ? ["Family-friendly preference (optional): No preference"]
      : [];
  const lines = [
    "**Next step**",
    nextAction,
    "",
    "**Your checklist**",
    total > 0 ? `☑ Accounts selected (${total})` : "☐ Accounts selected (0)",
    `${submittedWeights === total && total > 0 ? "☑" : "☐"} Weight submitted${total > 0 ? ` (${submittedWeights}/${total})` : ""}`,
    `${submittedBases === total && total > 0 ? "☑" : "☐"} Base submitted${total > 0 ? ` (${submittedBases}/${total})` : ""}`,
    preferenceLine,
    ...familyLine,
    input.recruitment.readyAt ? "☑ Done — application sent to staff" : "☐ Done — send application to staff",
    "",
    "**Staff review**",
    ...input.accounts.flatMap((account) => [
      `\`${account.playerTag}\``,
      reviewState("Weight", account.weightStatus),
      reviewState("Base", account.baseStatus),
    ]),
    "",
    welcomeNames.length > 0
      ? `**Clan welcomes**\nRecorded sends: ${welcomeText}. A welcome does not confirm a move.`
      : "**Clan welcomes**\nNo recorded sends; older ticket history may be unknown. A welcome does not confirm a move.",
  ];
  const description = lines.join("\n");
  if (description.length > 4096) throw new Error("FWA recruitment checklist exceeds Discord's embed description limit.");
  return new EmbedBuilder().setTitle(APPLICANT_CHECKLIST_FIELD).setDescription(description);
}

const STATUS_ICON: Record<string, string> = {
  NONE: "⬜ not submitted",
  PENDING: "⏳ pending review",
  COMMITTING: "⏳ approving",
  APPROVED: "✅ approved",
  REJECTED: "❌ needs correction",
};

/** Purpose: describe one component's status with who decided and why, never including image data. */
export function describeComponent(
  status: string,
  detail: { reasons: string[]; note: string | null; decidedBy: string | null },
): string {
  const base = STATUS_ICON[status] ?? status;
  if (status === "APPROVED" && detail.decidedBy) return `${base} by <@${detail.decidedBy}>`;
  if (status !== "REJECTED") return base;
  const reasons = detail.reasons.length > 0 ? ` (${detail.reasons.join(", ").replace(/_/g, " ")})` : "";
  const note = detail.note ? ` — ${detail.note}` : "";
  return `${base}${reasons}${note}${detail.decidedBy ? ` · <@${detail.decidedBy}>` : ""}`;
}

/** Purpose: whether one component still needs a rep's decision. */
export function needsReview(status: string): boolean {
  return status === "PENDING" || status === "COMMITTING";
}

/**
 * Purpose: render the single consolidated review panel. It is edited in place as submissions and
 * decisions change; only its first post may ping.
 */
export function buildReviewPanel(input: {
  ticket: { id: string; number: number; openerUserId: string; typeLabel: string };
  recruitment: Pick<TicketRecruitment, "readyAt"> & PreferenceFields;
  accounts: RecruitmentAccountRow[];
  evidenceLinks: Map<string, string | null>;
  conflicts: Map<string, WeightConflict | null>;
  verified: Map<string, boolean>;
}) {
  const { ticket, accounts } = input;
  const open = accounts.filter((a) => needsReview(a.weightStatus) || needsReview(a.baseStatus));
  const lines = accounts.map((account) => {
    const name = account.playerName ? `**${account.playerName}** ` : "";
    const trust = input.verified.get(account.playerTag) ? "verified link" : "link not token-verified";
    const weight = account.claimedWeight === null ? "—" : account.claimedWeight.toLocaleString("en-US");
    const evidence = input.evidenceLinks.get(account.playerTag);
    const conflict = formatWeightConflict(
      input.conflicts.get(account.playerTag) ?? {
        effectiveWeight: null,
        effectiveSource: null,
        conflicts: false,
        outcome: "no_existing_weight",
      },
      account.claimedWeight ?? 0,
    );
    return [
      `${name}\`${account.playerTag}\` · ${trust}`,
      `Weight ${weight} (r${account.weightRevision}): ${describeComponent(account.weightStatus, {
        reasons: account.weightReasons,
        note: account.weightNote,
        decidedBy: account.weightDecidedByUserId,
      })}`,
      formatExpectedStorage(account.claimedWeight),
      account.claimedWeight !== null && conflict && needsReview(account.weightStatus) ? conflict : null,
      `Base (r${account.baseRevision}): ${describeComponent(account.baseStatus, {
        reasons: account.baseReasons,
        note: account.baseNote,
        decidedBy: account.baseDecidedByUserId,
      })}${evidence ? ` · [screenshot](${evidence})` : ""}`,
    ]
      .filter(Boolean)
      .join("\n");
  });
  const embed = new EmbedBuilder()
    .setTitle(open.length > 0 ? "Recruitment review — action needed" : "Recruitment review")
    .setDescription(
      [
        `Applicant: <@${ticket.openerUserId}> · ${ticket.typeLabel}`,
        describePreferences(input.recruitment),
        open.length > 0
          ? `${open.length} account(s) waiting. Pick an item below to approve or reject it.`
          : "Nothing is waiting for review.",
        "",
        lines.join("\n\n") || "No accounts selected.",
      ]
        .join("\n")
        .slice(0, 4000),
    )
    .setFooter({ text: reviewFooter(ticket.number) });

  const items = accounts.flatMap((account) =>
    (["weight", "base"] as const)
      .filter((component) => needsReview(component === "weight" ? account.weightStatus : account.baseStatus))
      .map((component) => {
        const revision = component === "weight" ? account.weightRevision : account.baseRevision;
        const label =
          component === "weight"
            ? `Weight ${account.claimedWeight?.toLocaleString("en-US") ?? "?"} — ${account.playerTag}`
            : `Base screenshot — ${account.playerTag}`;
        return new StringSelectMenuOptionBuilder()
          .setLabel(label.slice(0, 100))
          .setValue(`${account.id}:${component === "weight" ? "w" : "b"}:${revision}`);
      }),
  );
  const components =
    items.length > 0
      ? [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`${REC_REVIEW_PICK}${ticket.id}`)
              .setPlaceholder("Choose an item to review")
              .addOptions(items.slice(0, 25)),
          ),
        ]
      : [];
  return { embeds: [embed], components, allowedMentions: { parse: [] as never[] } };
}

/** Purpose: the Approve / Reject buttons for one revision-bound item, shown only to the reviewing rep. */
export function buildDecisionRow(
  ticketId: string,
  accountId: string,
  component: ComponentKey,
  revision: number,
  /** Fingerprint of the entries the rep was shown; present on the confirmation step. */
  ackToken: string | null = null,
  /** Link to the applicant's submitted base screenshot, when one is recorded. */
  evidenceUrl: string | null = null,
) {
  const ack = ackToken !== null;
  const key = `${ticketId}:${accountId}:${component === "weight" ? "w" : "b"}:${revision}`;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${REC_APPROVE}${key}${ack ? `:ack${ackToken}` : ""}`)
      .setLabel(ack ? "Approve anyway" : "Approve")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${REC_REJECT}${key}`).setLabel("Reject…").setStyle(ButtonStyle.Danger),
    ...(evidenceUrl
      ? [new ButtonBuilder().setLabel("Open base screenshot").setStyle(ButtonStyle.Link).setURL(evidenceUrl)]
      : []),
  );
}

/** Purpose: link to the bot's temporary screenshot copy, or null when none is recorded. */
export function evidenceUrlFor(
  guildId: string,
  account: { baseEvidenceChannelId: string | null; baseEvidenceMessageId: string | null },
): string | null {
  return account.baseEvidenceChannelId && account.baseEvidenceMessageId
    ? `https://discord.com/channels/${guildId}/${account.baseEvidenceChannelId}/${account.baseEvidenceMessageId}`
    : null;
}

/** Purpose: neutral note shown with the screenshot link; a base layout need not show storage. */
export const SCREENSHOT_NOTE =
  "Submitted base screenshot is linked below. It is a base-layout image and may not show storage; compare storage only if it is visible.";

/** Purpose: parse a decision key `ticketId:accountId:w|b:revision[:ack]`. */
export function parseDecisionKey(rest: string): {
  ticketId: string;
  accountId: string;
  component: ComponentKey;
  revision: number;
  /** The entry fingerprint acknowledged on the confirmation step, if this is that step. */
  ackToken: string | null;
} | null {
  const [ticketId, accountId, kind, revision, ack] = rest.split(":");
  const parsed = Number(revision);
  if (!ticketId || !accountId || (kind !== "w" && kind !== "b") || !Number.isInteger(parsed) || parsed < 0) return null;
  const acknowledged = ack?.startsWith("ack") ? ack.slice(3) : null;
  if (ack !== undefined && (acknowledged === null || !/^[0-9a-f]{12}$/.test(acknowledged))) return null;
  return { ticketId, accountId, component: kind === "w" ? "weight" : "base", revision: parsed, ackToken: acknowledged };
}

import type { DuskSourceEventAudit } from "../services/DuskLedgerService";

/** What each ledger source means, in words. An unlisted type is shown as its raw type in backticks. */
const SOURCE_LABELS: Record<string, string> = {
  "dusk-fwa-war": "FWA war, plan followed",
  "dusk-base-swap": "FWA proactive base swap",
  "dusk-weekly-quest": "Weekly quest",
  "rep-work-activity": "FWA rep action",
  "admin-adjust": "Administrator adjustment",
  "dusk-guild-shop": "Server shop purchase",
  "dusk-market": "Market purchase",
  "transfer-swap": "Transfer Hub",
  "weight-lab-verified-reward": "Weight Lab reward",
};

const RATE_KEYS: Record<string, string> = {
  "dusk-fwa-war": "fwaWar",
  "dusk-base-swap": "proactiveSwap",
  "dusk-weekly-quest": "weeklyQuest",
  "rep-work-activity": "repAction",
};

/** Stored identifiers are quoted for copy/paste; a backtick inside one would break out, so it is removed. */
export function duskCode(value: unknown, maxLength = 128): string {
  const text = String(value ?? "").replaceAll("`", "").replaceAll(/\s+/g, " ").trim();
  return text ? `\`${text.slice(0, maxLength)}\`` : "not recorded";
}

function when(value: unknown): string | null {
  const time = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? `<t:${Math.floor(time / 1000)}:f>` : null;
}

const snowflake = (value: unknown): string | null => (typeof value === "string" && /^\d{15,22}$/.test(value) ? value : null);

export function duskSourceLabel(sourceEventType: string): string {
  return SOURCE_LABELS[sourceEventType] ?? `Other source ${duskCode(sourceEventType, 64)}`;
}

/**
 * Purpose: one sentence about the activity, built only from stored fields. A missing fact is left out or
 * said to be missing; nothing is inferred from the member's current state.
 */
export function duskEvidenceNarrative(detail: DuskSourceEventAudit, clanBadge: string | null): string {
  const evidence = detail.operationalEvidence;
  if (evidence.status === "CONTRADICTED") return "The stored record belongs to a different member or server, so it is not shown.";
  const record = evidence.status === "SUPPORTED" ? evidence.record : null;
  if (!record) {
    return detail.entry.sourceEventType === "admin-adjust"
      ? "Made by hand by an administrator; the reason above is the record."
      : "UNKNOWN: no detailed record of the activity (accounts, war or message) is linked to this entry.";
  }
  const metadata = (record.metadata ?? {}) as Record<string, unknown>;
  const member = snowflake(record.discordUserId);
  const actor = member ? `<@${member}>` : "A member";
  const action = record.activityType === "MAIL_SENT"
    ? "sent clan mail"
    : record.activityType === "BASES_CHECKED" ? "posted a base-swap announcement" : "completed a rep action";
  const guild = snowflake(record.guildId);
  const channel = snowflake(metadata.mailChannelId);
  const message = snowflake(record.sourceMessageId);
  const link = guild && channel && message ? `[message](https://discord.com/channels/${guild}/${channel}/${message})` : null;
  const clan = record.clanTag ? `${clanBadge ? `${clanBadge} ` : ""}${duskCode(record.clanTag, 16)}` : "a clan";
  const at = when(record.eventAt);
  return [
    `${actor} ${action}${link ? ` (${link})` : ""} for ${clan}${at ? ` at ${at}` : ""}.`,
    record.opponentTag ? `Opponent: ${duskCode(record.opponentTag, 16)}.` : "",
    !link && message ? `Message ID ${duskCode(message)}; no link was saved.` : "",
  ].filter(Boolean).join(" ");
}

/** The rule and rate stored with the entry, never the rate configured today. */
export function duskRuleText(detail: DuskSourceEventAudit): string {
  const label = duskSourceLabel(detail.entry.sourceEventType);
  const policy = detail.policy;
  if (!policy) return `${label}\nNo rule version was stored for this entry.`;
  const rates = (policy.definition as { rates?: Record<string, unknown> } | null)?.rates;
  const rate = rates?.[RATE_KEYS[detail.entry.sourceEventType] ?? ""];
  return `${label}\nVersion ${duskCode(policy.version, 64)}${typeof rate === "number" ? ` · rate +${rate}` : ""}`;
}

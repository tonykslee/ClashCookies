/**
 * Purpose: the durable, guild-scoped configuration owner for the Dusk economy setup panel.
 * All product switches default closed. Platform safety controls remain separate owners.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { DEFAULT_DISCORD_LEVEL_CONFIG, DISCORD_LEVEL_COOLDOWN_CHOICES, type DiscordLevelGuildConfig } from "./discordLeveling/contracts";

export const DUSK_GUILD_ECONOMY_SETTINGS_VERSION = 1;
export const DUSK_MARKET_PERSONAL_PLUS_ONE = "DUSKITS_PLUS_ONE";
export const DUSK_MARKET_PERSONAL_PLUS_ONE_DEFAULT_PRICE = 100;
export const DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE = 1_000_000;

/**
 * Configurable Market eligibility requirements. FWA and other server clans are configured separately.
 * Account ownership, enrollment and ledger safeguards are not rules and cannot be switched off.
 */
export const DUSK_ELIGIBILITY_RULE_IDS = [
  "fwa-tenure",
  "fwa-compliance",
  "fwa-attacks",
  "fwa-base-ack",
  "other-tenure",
  "other-attacks",
] as const;
export type DuskEligibilityRuleId = (typeof DUSK_ELIGIBILITY_RULE_IDS)[number];
/** `days: null` keeps the approved default: two calendar months of tenure, 30 days for everything else. */
export type DuskEligibilityRuleSetting = { enabled: boolean; days: number | null };
export type DuskEligibilityRules = Partial<Record<DuskEligibilityRuleId, DuskEligibilityRuleSetting>>;
export const DUSK_ELIGIBILITY_MAX_DAYS = 180;

export function isDuskEligibilityRuleId(value: string): value is DuskEligibilityRuleId {
  return (DUSK_ELIGIBILITY_RULE_IDS as readonly string[]).includes(value);
}

/** A rule with no stored setting is on with its default lookback. */
export function duskEligibilityRuleSetting(config: DuskGuildEconomyConfig | null, ruleId: DuskEligibilityRuleId): DuskEligibilityRuleSetting {
  return config?.market.eligibility?.[ruleId] ?? { enabled: true, days: null };
}

function validEligibilityRules(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([ruleId, rule]) =>
    isDuskEligibilityRuleId(ruleId) && isRecord(rule) && typeof rule.enabled === "boolean" &&
    (rule.days === null || (Number.isSafeInteger(rule.days) && (rule.days as number) >= 1 && (rule.days as number) <= DUSK_ELIGIBILITY_MAX_DAYS)));
}

/** Earning rules a guild can re-price or switch off; defaults are the owner-approved rates. */
export const DUSK_EARNING_RULE_IDS = ["fwaWar", "proactiveSwap", "weeklyQuest", "repAction"] as const;
export type DuskEarningRuleId = (typeof DUSK_EARNING_RULE_IDS)[number];
export type DuskEarningRuleSetting = { enabled: boolean; amount: number };
export type DuskEarningRules = Partial<Record<DuskEarningRuleId, DuskEarningRuleSetting>>;
/** No rate may exceed the weekly cap of its bucket. */
export const DUSK_EARNING_RULE_DEFAULTS: Record<DuskEarningRuleId, { amount: number; max: number }> = {
  fwaWar: { amount: 4, max: 30 },
  proactiveSwap: { amount: 8, max: 30 },
  weeklyQuest: { amount: 8, max: 30 },
  repAction: { amount: 2, max: 20 },
};

export function isDuskEarningRuleId(value: string): value is DuskEarningRuleId {
  return (DUSK_EARNING_RULE_IDS as readonly string[]).includes(value);
}

export function duskEarningRuleSetting(config: Pick<DuskGuildEconomyConfig, "earning"> | null, ruleId: DuskEarningRuleId): DuskEarningRuleSetting {
  return config?.earning.rules?.[ruleId] ?? { enabled: true, amount: DUSK_EARNING_RULE_DEFAULTS[ruleId].amount };
}

/**
 * The rule as it stood when an activity happened, read from the settings audit. A later rate or switch
 * never reprices or revives earlier activity.
 */
export function duskEarningRuleAt(config: DuskGuildEconomyConfig | null, ruleId: DuskEarningRuleId, at: Date): DuskEarningRuleSetting {
  if (!config) return duskEarningRuleSetting(null, ruleId);
  const before = config.audit.filter((entry) => Date.parse(entry.at) <= at.getTime()).at(-1)?.newValue;
  return duskEarningRuleSetting(before ?? config.audit[0]?.oldValue ?? config, ruleId);
}

function validEarningRules(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([ruleId, rule]) =>
    isDuskEarningRuleId(ruleId) && isRecord(rule) && typeof rule.enabled === "boolean" &&
    Number.isSafeInteger(rule.amount) && (rule.amount as number) >= 1 && (rule.amount as number) <= DUSK_EARNING_RULE_DEFAULTS[ruleId].max);
}

const KEY_PREFIX = "dusk_guild_economy:";
const AUTHORITY_KEY = "dusk_guild_economy_authority";

export type DuskGuildEconomyConfig = {
  version: 1;
  guildId: string;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  reason: string | null;
  earning: { enabled: boolean; effectiveStartsAt: string | null; rules?: DuskEarningRules };
  proactiveSwap: { enabled: boolean; effectiveStartsAt: string | null };
  transfer: { mode: "off" | "preview" | "on"; paidEnabled: boolean; clanTags: string[]; effectiveStartsAt: string | null; paidEffectiveStartsAt: string | null };
  market: {
    mode: "closed" | "open" | "held";
    personalPlusOne: { enabled: boolean; priceDuskits: number; roleId: string | null };
    eligibility?: DuskEligibilityRules;
  };
  /** All member-facing level features remain separately default-off. */
  discordLeveling: DiscordLevelGuildConfig;
  accountEligibility: { requireVerifiedAccounts: boolean };
  audit: Array<{
    revision: number;
    actor: string;
    reason: string;
    at: string;
    oldValue: Omit<DuskGuildEconomyConfig, "audit">;
    newValue: Omit<DuskGuildEconomyConfig, "audit">;
  }>;
};

export type DuskGuildEconomyRead =
  | { status: "ready"; config: DuskGuildEconomyConfig }
  | { status: "unavailable"; reason: "malformed" | "unreadable" };

export type DuskGuildEconomyAuthority =
  | { source: "database"; config: DuskGuildEconomyConfig }
  | { source: "legacy" }
  | { source: "unavailable" };

type AuthorityRecord = { version: 1; actor: string; reason: string; at: string; importedGuildCount: number };

export type DuskGuildEconomyPatch = {
  earning?: Partial<DuskGuildEconomyConfig["earning"]>;
  proactiveSwap?: Partial<DuskGuildEconomyConfig["proactiveSwap"]>;
  transfer?: Partial<DuskGuildEconomyConfig["transfer"]>;
  market?: { mode?: DuskGuildEconomyConfig["market"]["mode"]; personalPlusOne?: Partial<DuskGuildEconomyConfig["market"]["personalPlusOne"]>; eligibility?: DuskEligibilityRules };
  discordLeveling?: Partial<DiscordLevelGuildConfig>;
  accountEligibility?: Partial<DuskGuildEconomyConfig["accountEligibility"]>;
};

export class DuskGuildEconomyStaleRevisionError extends Error {
  constructor() {
    super("Dusk economy settings changed while this panel was open. Refresh and confirm again.");
    this.name = "DuskGuildEconomyStaleRevisionError";
  }
}

export class DuskGuildEconomySettingsUnavailableError extends Error {
  constructor() {
    super("Guild economy settings are unavailable or malformed; no change was made.");
    this.name = "DuskGuildEconomySettingsUnavailableError";
  }
}

export class DuskGuildEconomyPurchaseConfigChangedError extends Error {
  constructor() {
    super("Dusk Market settings changed while this purchase was being confirmed.");
    this.name = "DuskGuildEconomyPurchaseConfigChangedError";
  }
}

/** Every variable the one-time compatibility import takes a server from. */
const LEGACY_ECONOMY_ENV = [
  "GUILD_ID",
  "DUSK_EARNING_GUILDS",
  "DUSK_PROACTIVE_SWAP_GUILDS",
  "DUSK_EARNING_RUNTIME_CONTROL_GUILDS",
  "DUSK_MARKET_RUNTIME_CONTROL_GUILD_IDS",
  "DUSK_MARKET_PURCHASE_GUILD_IDS",
  "DUSK_MARKET_TEST_GUILD_IDS",
  "DUSK_MARKET_ROLE_IDS",
  "DUSK_TRANSFER_ACCEPT_GUILDS",
  "DUSK_TRANSFER_GUILD_CLANS",
  "DUSK_TRANSFER_PAYOUT_GUILDS",
] as const;

/**
 * The only answer to "does this server have environment configuration to import?". Such a server, and
 * `GUILD_ID`, keep legacy behaviour until the import marker exists; every other server has nothing to
 * migrate and uses durable settings from the start. Any mention counts, even in a malformed entry.
 */
export function hasDuskLegacyEconomyConfig(guildId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return LEGACY_ECONOMY_ENV.some((name) => String(env[name] ?? "").split(/\D+/).includes(guildId));
}

export function defaultDuskGuildEconomyConfig(guildId: string): DuskGuildEconomyConfig {
  return {
    version: DUSK_GUILD_ECONOMY_SETTINGS_VERSION,
    guildId,
    revision: 0,
    updatedAt: null,
    updatedBy: null,
    reason: null,
    earning: { enabled: false, effectiveStartsAt: null },
    proactiveSwap: { enabled: false, effectiveStartsAt: null },
    transfer: { mode: "off", paidEnabled: false, clanTags: [], effectiveStartsAt: null, paidEffectiveStartsAt: null },
    market: {
      mode: "closed",
      personalPlusOne: { enabled: false, priceDuskits: DUSK_MARKET_PERSONAL_PLUS_ONE_DEFAULT_PRICE, roleId: null },
    },
    discordLeveling: { ...DEFAULT_DISCORD_LEVEL_CONFIG },
    accountEligibility: { requireVerifiedAccounts: false },
    audit: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

/** Strictly parse stored data. Unknown versions and partial/corrupt data fail closed. */
export function parseDuskGuildEconomyConfig(guildId: string, value: string): DuskGuildEconomyConfig | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(decoded) || decoded.version !== 1 || decoded.guildId !== guildId || !Number.isSafeInteger(decoded.revision) || (decoded.revision as number) < 0) return null;
  const earning = decoded.earning;
  const proactive = decoded.proactiveSwap;
  const transfer = decoded.transfer;
  const market = decoded.market;
  const accountEligibility = decoded.accountEligibility;
  const savedDiscordLeveling = isRecord(decoded.discordLeveling) ? decoded.discordLeveling : null;
  const savedCooldown = savedDiscordLeveling?.messageCooldownSeconds;
  const discordLeveling = savedDiscordLeveling
    ? {
      ...DEFAULT_DISCORD_LEVEL_CONFIG,
      ...savedDiscordLeveling,
      // Earlier setup builds offered these two values; normalize only those known values so
      // legacy Dusk settings remain readable while the unsupported cooldown is retired.
      messageCooldownSeconds: savedCooldown === 30 || savedCooldown === 900
        ? DEFAULT_DISCORD_LEVEL_CONFIG.messageCooldownSeconds
        : savedCooldown ?? DEFAULT_DISCORD_LEVEL_CONFIG.messageCooldownSeconds,
    }
    : DEFAULT_DISCORD_LEVEL_CONFIG;
  const product = isRecord(market) ? market.personalPlusOne : null;
  const audit = decoded.audit;
  if (!isRecord(earning) || typeof earning.enabled !== "boolean" || !validTimestamp(earning.effectiveStartsAt)) return null;
  if (!validEarningRules(earning.rules)) return null;
  if (!isRecord(proactive) || typeof proactive.enabled !== "boolean" || !validTimestamp(proactive.effectiveStartsAt)) return null;
  if (!isRecord(transfer) || !["off", "preview", "on"].includes(String(transfer.mode)) || typeof transfer.paidEnabled !== "boolean" || !Array.isArray(transfer.clanTags) || transfer.clanTags.some((tag) => typeof tag !== "string" || !/^#[0-9A-Z]{3,15}$/i.test(tag)) || !validTimestamp(transfer.effectiveStartsAt) || !validTimestamp(transfer.paidEffectiveStartsAt)) return null;
  if (!isRecord(market) || !["closed", "open", "held"].includes(String(market.mode)) || !isRecord(product) || typeof product.enabled !== "boolean" || !Number.isSafeInteger(product.priceDuskits) || (product.priceDuskits as number) < 1 || (product.priceDuskits as number) > DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE || !(product.roleId === null || (typeof product.roleId === "string" && /^\d{15,22}$/.test(product.roleId)))) return null;
  if (!validEligibilityRules(market.eligibility)) return null;
  if (accountEligibility !== undefined && (!isRecord(accountEligibility) || typeof accountEligibility.requireVerifiedAccounts !== "boolean")) return null;
  if (!isRecord(discordLeveling) || typeof discordLeveling.levelingEnabled !== "boolean" ||
    typeof discordLeveling.presentsEnabled !== "boolean" || typeof discordLeveling.leaderboardEnabled !== "boolean" ||
    discordLeveling.rawAnalyticsEnabled !== false || !Number.isSafeInteger(discordLeveling.messageCooldownSeconds) ||
    !DISCORD_LEVEL_COOLDOWN_CHOICES.includes(discordLeveling.messageCooldownSeconds as (typeof DISCORD_LEVEL_COOLDOWN_CHOICES)[number]) ||
    !Number.isSafeInteger(discordLeveling.weeklyPresentIssuanceCap) || (discordLeveling.weeklyPresentIssuanceCap as number) < 0 ||
    (discordLeveling.weeklyPresentIssuanceCap as number) > 3 ||
    !validTimestamp(discordLeveling.levelingActivatedAt) || !validTimestamp(discordLeveling.presentsActivatedAt) ||
    !Array.isArray(discordLeveling.excludedChannelIds) || discordLeveling.excludedChannelIds.length > 100 ||
    discordLeveling.excludedChannelIds.some((id) => typeof id !== "string" || !/^\d{15,22}$/.test(id)) ||
    new Set(discordLeveling.excludedChannelIds).size !== discordLeveling.excludedChannelIds.length ||
    !Array.isArray(discordLeveling.excludedCategoryIds) || discordLeveling.excludedCategoryIds.length > 100 ||
    discordLeveling.excludedCategoryIds.some((id) => typeof id !== "string" || !/^\d{15,22}$/.test(id)) ||
    new Set(discordLeveling.excludedCategoryIds).size !== discordLeveling.excludedCategoryIds.length) return null;
  if (!Array.isArray(audit)) return null;
  if (!(decoded.updatedAt === null || (typeof decoded.updatedAt === "string" && Number.isFinite(Date.parse(decoded.updatedAt)))) || !(decoded.updatedBy === null || typeof decoded.updatedBy === "string") || !(decoded.reason === null || typeof decoded.reason === "string")) return null;
  for (const entry of audit) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.revision) || typeof entry.actor !== "string" || !entry.actor.trim() || typeof entry.reason !== "string" || !entry.reason.trim() || typeof entry.at !== "string" || !Number.isFinite(Date.parse(entry.at)) || !isRecord(entry.oldValue) || !isRecord(entry.newValue)) return null;
    if (parseDuskGuildEconomyConfig(guildId, JSON.stringify({ ...entry.oldValue, audit: [] })) === null || parseDuskGuildEconomyConfig(guildId, JSON.stringify({ ...entry.newValue, audit: [] })) === null) return null;
  }
  return {
    ...decoded,
    discordLeveling,
    accountEligibility: accountEligibility ?? { requireVerifiedAccounts: false },
  } as unknown as DuskGuildEconomyConfig;
}

function keyOf(guildId: string): string {
  if (!/^\d{15,22}$/.test(guildId)) throw new Error("a valid guild ID is required");
  return `${KEY_PREFIX}${guildId}`;
}

function validGuildId(guildId: string): boolean {
  return /^\d{15,22}$/.test(guildId);
}

function withoutAudit(config: DuskGuildEconomyConfig): Omit<DuskGuildEconomyConfig, "audit"> {
  const { audit: _audit, ...value } = config;
  return value;
}

function applyPatch(config: DuskGuildEconomyConfig, patch: DuskGuildEconomyPatch, at: Date): DuskGuildEconomyConfig {
  const next: DuskGuildEconomyConfig = {
    ...config,
    earning: {
      ...config.earning,
      ...patch.earning,
      ...(config.earning.rules || patch.earning?.rules ? { rules: { ...config.earning.rules, ...patch.earning?.rules } } : {}),
    },
    proactiveSwap: { ...config.proactiveSwap, ...patch.proactiveSwap },
    transfer: { ...config.transfer, ...patch.transfer, clanTags: patch.transfer?.clanTags ? [...new Set(patch.transfer.clanTags)] : config.transfer.clanTags },
    market: {
      ...config.market,
      ...patch.market,
      personalPlusOne: { ...config.market.personalPlusOne, ...patch.market?.personalPlusOne },
      ...(config.market.eligibility || patch.market?.eligibility
        ? { eligibility: { ...config.market.eligibility, ...patch.market?.eligibility } }
        : {}),
    },
    discordLeveling: { ...config.discordLeveling, ...patch.discordLeveling },
    accountEligibility: { ...(config.accountEligibility ?? { requireVerifiedAccounts: false }), ...patch.accountEligibility },
  };
  if (config.discordLeveling.levelingEnabled !== next.discordLeveling.levelingEnabled) {
    next.discordLeveling.levelingActivatedAt = next.discordLeveling.levelingEnabled ? at.toISOString() : null;
  }
  if (config.discordLeveling.presentsEnabled !== next.discordLeveling.presentsEnabled) {
    next.discordLeveling.presentsActivatedAt = next.discordLeveling.presentsEnabled ? at.toISOString() : null;
  }
  if (!config.transfer.paidEnabled && next.transfer.paidEnabled && !next.transfer.paidEffectiveStartsAt) {
    next.transfer.paidEffectiveStartsAt = at.toISOString();
  }
  if (!validEarningRules(next.earning.rules)) throw new Error("earning rule amounts are outside their allowed range");
  if (next.earning.enabled && (!next.earning.effectiveStartsAt || !Number.isFinite(Date.parse(next.earning.effectiveStartsAt)))) throw new Error("earning activation needs an effective start time");
  if (next.proactiveSwap.enabled && (!next.proactiveSwap.effectiveStartsAt || !Number.isFinite(Date.parse(next.proactiveSwap.effectiveStartsAt)))) throw new Error("proactive swap activation needs an effective start time");
  if (next.transfer.mode !== "off" && (!next.transfer.effectiveStartsAt || !Number.isFinite(Date.parse(next.transfer.effectiveStartsAt)))) throw new Error("transfer activation needs an effective start time");
  if (next.transfer.paidEnabled && next.transfer.mode !== "on") throw new Error("paid transfers require Transfer Hub to be on");
  if (next.transfer.paidEnabled && (!next.transfer.paidEffectiveStartsAt || !Number.isFinite(Date.parse(next.transfer.paidEffectiveStartsAt)))) throw new Error("paid transfer activation needs an effective start time");
  if (next.market.mode === "open" && next.market.personalPlusOne.enabled && !next.market.personalPlusOne.roleId) throw new Error("the personal +1 item needs a guild role before purchases can open");
  if (!Number.isSafeInteger(next.market.personalPlusOne.priceDuskits) || next.market.personalPlusOne.priceDuskits < 1 || next.market.personalPlusOne.priceDuskits > DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE) throw new Error(`price must be a whole number from 1 to ${DUSK_MARKET_PERSONAL_PLUS_ONE_MAX_PRICE}`);
  if (next.market.personalPlusOne.roleId !== null && !/^\d{15,22}$/.test(next.market.personalPlusOne.roleId)) throw new Error("the award role ID is invalid");
  if (!validEligibilityRules(next.market.eligibility)) throw new Error(`an eligibility lookback must be a whole number of days from 1 to ${DUSK_ELIGIBILITY_MAX_DAYS}`);
  if (!isRecord(next.discordLeveling) || typeof next.discordLeveling.levelingEnabled !== "boolean" ||
    typeof next.discordLeveling.presentsEnabled !== "boolean" || typeof next.discordLeveling.leaderboardEnabled !== "boolean" ||
    next.discordLeveling.rawAnalyticsEnabled !== false || !Number.isSafeInteger(next.discordLeveling.messageCooldownSeconds) ||
    !DISCORD_LEVEL_COOLDOWN_CHOICES.includes(next.discordLeveling.messageCooldownSeconds as (typeof DISCORD_LEVEL_COOLDOWN_CHOICES)[number]) ||
    !Number.isSafeInteger(next.discordLeveling.weeklyPresentIssuanceCap) || next.discordLeveling.weeklyPresentIssuanceCap < 0 ||
    next.discordLeveling.weeklyPresentIssuanceCap > 3 ||
    !validTimestamp(next.discordLeveling.levelingActivatedAt) || !validTimestamp(next.discordLeveling.presentsActivatedAt) ||
    !Array.isArray(next.discordLeveling.excludedChannelIds) || next.discordLeveling.excludedChannelIds.length > 100 ||
    next.discordLeveling.excludedChannelIds.some((id) => !/^\d{15,22}$/.test(id)) || new Set(next.discordLeveling.excludedChannelIds).size !== next.discordLeveling.excludedChannelIds.length ||
    !Array.isArray(next.discordLeveling.excludedCategoryIds) || next.discordLeveling.excludedCategoryIds.length > 100 ||
    next.discordLeveling.excludedCategoryIds.some((id) => !/^\d{15,22}$/.test(id)) || new Set(next.discordLeveling.excludedCategoryIds).size !== next.discordLeveling.excludedCategoryIds.length) throw new Error("Discord leveling settings are invalid; raw analytics must remain off");
  if (next.transfer.clanTags.some((tag) => !/^#[0-9A-Z]{3,15}$/i.test(tag))) throw new Error("a transfer clan tag is invalid");

  if (!config.earning.enabled && next.earning.enabled) {
    next.earning.effectiveStartsAt = new Date(Math.max(Date.parse(next.earning.effectiveStartsAt!), at.getTime())).toISOString();
  } else if (config.earning.enabled && next.earning.effectiveStartsAt !== config.earning.effectiveStartsAt) {
    throw new Error("an active earning boundary cannot be moved");
  }
  if (!config.proactiveSwap.enabled && next.proactiveSwap.enabled) {
    next.proactiveSwap.effectiveStartsAt = new Date(Math.max(Date.parse(next.proactiveSwap.effectiveStartsAt!), at.getTime())).toISOString();
  } else if (config.proactiveSwap.enabled && next.proactiveSwap.effectiveStartsAt !== config.proactiveSwap.effectiveStartsAt) {
    throw new Error("an active proactive-swap boundary cannot be moved");
  }
  if (config.transfer.mode === "off" && next.transfer.mode !== "off") {
    next.transfer.effectiveStartsAt = new Date(Math.max(Date.parse(next.transfer.effectiveStartsAt!), at.getTime())).toISOString();
  } else if (config.transfer.mode !== "off" && next.transfer.effectiveStartsAt !== config.transfer.effectiveStartsAt) {
    throw new Error("an active transfer boundary cannot be moved");
  }
  if (!config.transfer.paidEnabled && next.transfer.paidEnabled) {
    next.transfer.paidEffectiveStartsAt = new Date(Math.max(Date.parse(next.transfer.paidEffectiveStartsAt ?? at.toISOString()), at.getTime())).toISOString();
  } else if (config.transfer.paidEnabled && next.transfer.paidEnabled && next.transfer.paidEffectiveStartsAt !== config.transfer.paidEffectiveStartsAt) {
    throw new Error("an active paid-transfer boundary cannot be moved");
  }
  return next;
}

type EconomySettingsDb = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;
type EconomySettingsReader = Pick<typeof prisma, "botSetting">;

/** One reading of the stored rows, shared by the plain and the transactional reads so they cannot disagree. */
function authorityFromRows(guildId: string, rows: Array<{ key: string; value: string }>, env: NodeJS.ProcessEnv): DuskGuildEconomyAuthority {
  const configRow = rows.find((row) => row.key === keyOf(guildId));
  const authorityRow = rows.find((row) => row.key === AUTHORITY_KEY);
  if (authorityRow && !parseAuthorityRecord(authorityRow.value)) return { source: "unavailable" };
  // Rows written by the one-time importer are inert until its single marker commits.
  if (!authorityRow && hasDuskLegacyEconomyConfig(guildId, env)) return { source: "legacy" };
  if (!configRow) return { source: "database", config: defaultDuskGuildEconomyConfig(guildId) };
  const config = parseDuskGuildEconomyConfig(guildId, configRow.value);
  return config ? { source: "database", config } : { source: "unavailable" };
}

/** Resolve the durable guild config before legacy environment behavior. The global marker is written last by migration. */
export async function getDuskGuildEconomyAuthority(
  guildId: string,
  db: EconomySettingsReader = prisma,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskGuildEconomyAuthority> {
  // Discord guild IDs are snowflakes. Legacy fixtures sometimes use symbolic IDs; those cannot address
  // a durable key, so keep their pre-cutover compatibility behavior without a database query.
  if (!validGuildId(guildId)) return { source: "legacy" };
  const key = keyOf(guildId);
  try {
    const rows = await db.botSetting.findMany({ where: { key: { in: [key, AUTHORITY_KEY] } } });
    return authorityFromRows(guildId, rows, env);
  } catch {
    return { source: "unavailable" };
  }
}

/** Transactional authority read shared with config writes so an admission snapshots one committed revision. */
export async function getDuskGuildEconomyAuthorityLocked(
  guildId: string,
  tx: Prisma.TransactionClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DuskGuildEconomyAuthority> {
  if (!validGuildId(guildId)) return { source: "legacy" };
  const key = keyOf(guildId);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${key}))`;
  const rows = await tx.$queryRaw<Array<{ key: string; value: string }>>`
    SELECT "key", "value" FROM "BotSetting" WHERE "key" IN (${key}, ${AUTHORITY_KEY}) FOR SHARE
  `;
  return authorityFromRows(guildId, rows, env);
}

export async function listDuskGuildEconomyConfiguredGuildIds(): Promise<string[]> {
  const rows = await prisma.botSetting.findMany({ where: { key: { startsWith: KEY_PREFIX } }, select: { key: true, value: true }, take: 500 });
  return rows.flatMap((row) => {
    const guildId = row.key.slice(KEY_PREFIX.length);
    return /^\d{15,22}$/.test(guildId) && parseDuskGuildEconomyConfig(guildId, row.value) ? [guildId] : [];
  });
}

function parseAuthorityRecord(value: string): AuthorityRecord | null {
  try {
    const decoded: unknown = JSON.parse(value);
    if (!isRecord(decoded) || decoded.version !== 1 || typeof decoded.actor !== "string" || !decoded.actor.trim() || typeof decoded.reason !== "string" || !decoded.reason.trim() || typeof decoded.at !== "string" || !Number.isFinite(Date.parse(decoded.at)) || !Number.isSafeInteger(decoded.importedGuildCount) || (decoded.importedGuildCount as number) < 0) return null;
    return decoded as AuthorityRecord;
  } catch {
    return null;
  }
}

/** Mark the database authority only after every reviewed legacy guild snapshot was imported. */
export async function enableDuskGuildEconomyDatabaseAuthority(input: {
  actor: string;
  reason: string;
  expectedImportedGuilds: readonly string[];
  tx?: Prisma.TransactionClient;
}): Promise<void> {
  const actor = input.actor.trim();
  const reason = input.reason.trim();
  if (!actor || !reason) throw new Error("an actor and reason are required");
  const guildIds = [...new Set(input.expectedImportedGuilds)];
  const writeAuthority = async (tx: Prisma.TransactionClient): Promise<void> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${AUTHORITY_KEY}))`;
    const rows = await tx.$queryRaw<Array<{ value: string }>>`SELECT "value" FROM "BotSetting" WHERE "key" = ${AUTHORITY_KEY} FOR UPDATE`;
    if (rows.length && !parseAuthorityRecord(rows[0]!.value)) throw new DuskGuildEconomySettingsUnavailableError();
    if (rows.length) return;
    if (guildIds.some((guildId) => !/^\d{15,22}$/.test(guildId))) throw new Error("one imported guild ID is invalid");
    const keys = guildIds.map(keyOf);
    const imported = keys.length ? await tx.$queryRaw<Array<{ key: string; value: string }>>`SELECT "key", "value" FROM "BotSetting" WHERE "key" IN (${Prisma.join(keys)}) FOR SHARE` : [];
    if (imported.length !== keys.length || imported.some((row) => parseDuskGuildEconomyConfig(guildIds[keys.indexOf(row.key)]!, row.value) === null)) {
      throw new Error("every reviewed guild snapshot must be present and valid before database authority can be enabled");
    }
    const actor = input.actor.trim().slice(0, 64);
    const reason = input.reason.trim().slice(0, 200);
    if (!actor || !reason) throw new Error("an actor and reason are required");
    const record: AuthorityRecord = { version: 1, actor, reason, at: new Date().toISOString(), importedGuildCount: guildIds.length };
    const key = AUTHORITY_KEY;
    const value = JSON.stringify(record);
    await tx.$executeRaw`INSERT INTO "BotSetting" ("key", "value", "createdAt", "updatedAt") VALUES (${key}, ${value}, NOW(), NOW())`;
  };
  if (input.tx) return writeAuthority(input.tx);
  await prisma.$transaction(writeAuthority);
}

/** Read durable guild config. A missing key is a safe, default-off configuration. */
export async function readDuskGuildEconomySettings(guildId: string, db: EconomySettingsDb = prisma): Promise<DuskGuildEconomyRead> {
  const key = keyOf(guildId);
  try {
    const rows = await db.$queryRaw<Array<{ value: string }>>`SELECT "value" FROM "BotSetting" WHERE "key" = ${key} LIMIT 1`;
    if (rows.length === 0) return { status: "ready", config: defaultDuskGuildEconomyConfig(guildId) };
    const config = parseDuskGuildEconomyConfig(guildId, rows[0]!.value);
    return config ? { status: "ready", config } : { status: "unavailable", reason: "malformed" };
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
}

/** Atomically compare revision, validate, write and audit a guild-local setting change. */
export async function updateDuskGuildEconomySettings(input: {
  guildId: string;
  expectedRevision: number;
  actor: string;
  reason: string;
  patch: DuskGuildEconomyPatch;
  at?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<DuskGuildEconomyConfig> {
  const key = keyOf(input.guildId);
  const actor = input.actor.trim().slice(0, 64);
  const reason = input.reason.trim().slice(0, 200);
  const at = input.at ?? new Date();
  if (!actor || !reason) throw new Error("an actor and reason are required");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("a valid settings revision is required");
  if (!Number.isFinite(at.getTime())) throw new Error("a valid change time is required");

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${AUTHORITY_KEY}))`;
    const authorityRows = await tx.$queryRaw<Array<{ value: string }>>`SELECT "value" FROM "BotSetting" WHERE "key" = ${AUTHORITY_KEY} FOR SHARE`;
    const writable = authorityRows.length
      ? parseAuthorityRecord(authorityRows[0]!.value) !== null
      : !hasDuskLegacyEconomyConfig(input.guildId, input.env);
    if (!writable) throw new DuskGuildEconomySettingsUnavailableError();
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    const rows = await tx.$queryRaw<Array<{ value: string }>>`SELECT "value" FROM "BotSetting" WHERE "key" = ${key} FOR UPDATE`;
    let current: DuskGuildEconomyConfig;
    if (rows.length === 0) {
      current = defaultDuskGuildEconomyConfig(input.guildId);
    } else {
      const parsed = parseDuskGuildEconomyConfig(input.guildId, rows[0]!.value);
      if (!parsed) throw new DuskGuildEconomySettingsUnavailableError();
      current = parsed;
    }
    if (current.revision !== input.expectedRevision) throw new DuskGuildEconomyStaleRevisionError();
    const updatedAt = at.toISOString();
    const changed = applyPatch(current, input.patch, at);
    const same = JSON.stringify(withoutAudit(changed)) === JSON.stringify(withoutAudit(current));
    if (same) return current;
    const nextRevision = current.revision + 1;
    const nextWithoutAudit = {
      ...withoutAudit(changed), revision: nextRevision, updatedAt, updatedBy: actor, reason,
    };
    const next: DuskGuildEconomyConfig = {
      ...nextWithoutAudit,
      audit: [...current.audit, {
        revision: nextRevision,
        actor,
        reason,
        at: updatedAt,
        oldValue: withoutAudit(current),
        newValue: nextWithoutAudit,
      }],
    };
    await tx.$executeRaw`
      INSERT INTO "BotSetting" ("key", "value", "createdAt", "updatedAt")
      VALUES (${key}, ${JSON.stringify(next)}, NOW(), NOW())
      ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = NOW()
    `;
    return next;
  });
}

/** One-time reviewed legacy backfill. Existing valid config is never overwritten; malformed rows halt migration. */
export async function seedDuskGuildEconomySettingsIfMissing(input: {
  guildId: string;
  snapshot: Omit<DuskGuildEconomyConfig, "audit" | "revision" | "updatedAt" | "updatedBy" | "reason">;
  actor: string;
  reason: string;
  at?: Date;
  tx?: Prisma.TransactionClient;
}): Promise<"imported" | "already_configured"> {
  const key = keyOf(input.guildId);
  const actor = input.actor.trim().slice(0, 64);
  const reason = input.reason.trim().slice(0, 200);
  const at = input.at ?? new Date();
  if (!actor || !reason || !Number.isFinite(at.getTime())) throw new Error("a valid actor, reason and migration time are required");
  const candidate: DuskGuildEconomyConfig = { ...input.snapshot, revision: 0, updatedAt: null, updatedBy: null, reason: null, audit: [] };
  if (!parseDuskGuildEconomyConfig(input.guildId, JSON.stringify(candidate))) throw new Error("legacy snapshot is invalid; no row was imported");
  const seed = async (tx: Prisma.TransactionClient): Promise<"imported" | "already_configured"> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    const rows = await tx.$queryRaw<Array<{ value: string }>>`SELECT "value" FROM "BotSetting" WHERE "key" = ${key} FOR UPDATE`;
    if (rows.length) {
      const existing = parseDuskGuildEconomyConfig(input.guildId, rows[0]!.value);
      if (!existing) throw new DuskGuildEconomySettingsUnavailableError();
      if (
        existing.earning.enabled !== candidate.earning.enabled || existing.earning.effectiveStartsAt !== candidate.earning.effectiveStartsAt ||
        existing.proactiveSwap.enabled !== candidate.proactiveSwap.enabled || existing.proactiveSwap.effectiveStartsAt !== candidate.proactiveSwap.effectiveStartsAt ||
        existing.transfer.mode !== candidate.transfer.mode || existing.transfer.paidEnabled !== candidate.transfer.paidEnabled ||
        existing.transfer.effectiveStartsAt !== candidate.transfer.effectiveStartsAt || existing.transfer.paidEffectiveStartsAt !== candidate.transfer.paidEffectiveStartsAt ||
        JSON.stringify([...existing.transfer.clanTags].sort()) !== JSON.stringify([...candidate.transfer.clanTags].sort()) ||
        existing.market.mode !== candidate.market.mode ||
        existing.market.personalPlusOne.enabled !== candidate.market.personalPlusOne.enabled ||
        existing.market.personalPlusOne.priceDuskits !== candidate.market.personalPlusOne.priceDuskits ||
        existing.market.personalPlusOne.roleId !== candidate.market.personalPlusOne.roleId ||
        existing.accountEligibility.requireVerifiedAccounts !== candidate.accountEligibility.requireVerifiedAccounts
      ) throw new Error("a durable guild settings row conflicts with the reviewed legacy snapshot; migration was not completed");
      return "already_configured";
    }
    const nextRevision = 1;
    const newValue = { ...input.snapshot, revision: nextRevision, updatedAt: at.toISOString(), updatedBy: actor, reason };
    const initial = withoutAudit(defaultDuskGuildEconomyConfig(input.guildId));
    const state: DuskGuildEconomyConfig = {
      ...newValue,
      audit: [{ revision: nextRevision, actor, reason, at: at.toISOString(), oldValue: initial, newValue }],
    };
    await tx.$executeRaw`
      INSERT INTO "BotSetting" ("key", "value", "createdAt", "updatedAt") VALUES (${key}, ${JSON.stringify(state)}, NOW(), NOW())
    `;
    return "imported";
  };
  if (input.tx) return seed(input.tx);
  return prisma.$transaction(seed);
}

/** Fence a Market reservation against a concurrent guild config edit. Legacy mode stays on its existing controls. */
export async function assertDuskGuildEconomyMarketSnapshotForReservation(
  guildId: string,
  expectedRevision: number,
  tx: Prisma.TransactionClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"legacy" | "database"> {
  const key = keyOf(guildId);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${key}))`;
  const rows = await tx.$queryRaw<Array<{ key: string; value: string }>>`
    SELECT "key", "value" FROM "BotSetting" WHERE "key" IN (${key}, ${AUTHORITY_KEY}) FOR SHARE
  `;
  const configRow = rows.find((row) => row.key === key);
  const authorityRow = rows.find((row) => row.key === AUTHORITY_KEY);
  if (authorityRow && !parseAuthorityRecord(authorityRow.value)) throw new DuskGuildEconomySettingsUnavailableError();
  if (!authorityRow && hasDuskLegacyEconomyConfig(guildId, env)) return "legacy";
  if (!configRow) throw new DuskGuildEconomyPurchaseConfigChangedError();
  const config = parseDuskGuildEconomyConfig(guildId, configRow.value);
  if (!config) throw new DuskGuildEconomySettingsUnavailableError();
  if (
    config.revision !== expectedRevision ||
    config.market.mode !== "open" ||
    !config.market.personalPlusOne.enabled ||
    !config.market.personalPlusOne.roleId
  ) throw new DuskGuildEconomyPurchaseConfigChangedError();
  return "database";
}

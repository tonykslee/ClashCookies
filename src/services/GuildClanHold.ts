/**
 * Which server clans Dusk holds: does no work for that clan in that server until the platform owner decides. Derived
 * on every use from the server clan list, the blacklist and the owner's decisions in the saved platform policy, so
 * no list of held clans is stored. With no saved policy nothing is held.
 */
import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { blacklistClanService } from "./BlacklistClanService";
import { managedPolicy } from "./platformPolicy/activePolicy";
import { clanDecisionKey, clanHeld } from "./platformPolicy/policyDocument";
import { SettingsService } from "./SettingsService";

/** All a server is told. */
export const HELD_CLAN_MESSAGE = "Dusk isn't running for this clan right now.";

const BLACKLIST_TTL_MS = 60_000;
const LAST_HELD_KEY = "guild-clan.last-held.v1";
/** Longer than any reward window reaches back. */
const LAST_HELD_KEPT_MS = 35 * 24 * 60 * 60 * 1000;

export type HeldClan = (guildId: string, clanTag: string) => boolean;
type ServerClan = { guildId: string; clanTag: string };

let confirmed: ReadonlySet<string> | null = null;
let attemptedAt = 0;
let reading: Promise<void> | null = null;

/** For tests. */
export function forgetBlacklistRead(): void {
  confirmed = null;
  attemptedAt = 0;
}

/** Active blacklist tags, at most a minute old; a failed read keeps the last confirmed set. Null before the first. */
async function blacklistedTags(): Promise<ReadonlySet<string> | null> {
  if (confirmed && Date.now() - attemptedAt < BLACKLIST_TTL_MS) return confirmed;
  reading ??= (async () => {
    try {
      const rows = await blacklistClanService.listBlacklistClans({ active: true });
      confirmed = new Set(rows.map((row) => row.clanTag));
    } catch (error) {
      console.warn(`[guild-clan] event=blacklist_unreadable error=${formatError(error)}`);
    } finally {
      attemptedAt = Date.now();
      reading = null;
    }
  })();
  await reading;
  return confirmed;
}

/** Purpose: the holds in force now. `GUILD_ID` is never held. */
export async function heldClans(): Promise<HeldClan> {
  const policy = managedPolicy();
  if (!policy) return () => false;
  const blacklist = policy.autoHold ? await blacklistedTags() : null;
  const home = String(process.env.GUILD_ID ?? "").trim();
  return (guildId, clanTag) =>
    guildId !== home &&
    clanHeld(policy, blacklist ? blacklist.has(clanTag) : null, clanDecisionKey(guildId, clanTag)) === true;
}

/** Of `clanTags`, those held in every server that lists them: for work that belongs to no one server. */
export async function clansHeldEverywhere(clanTags: string[]): Promise<Set<string>> {
  if (!managedPolicy() || !clanTags.length) return new Set();
  const held = await heldClans();
  const rows = await prisma.guildClan.findMany({
    where: { clanTag: { in: clanTags } },
    select: { guildId: true, clanTag: true },
  });
  const running = new Set(rows.filter((row) => !held(row.guildId, row.clanTag)).map((row) => row.clanTag));
  return new Set(rows.map((row) => row.clanTag).filter((tag) => !running.has(tag)));
}

async function readLastHeld(settings: SettingsService): Promise<Record<string, string>> {
  const raw = await settings.get(LAST_HELD_KEY);
  try {
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Purpose: note that these clans are held now, so releasing them later pays nothing for work from before. */
export async function recordHeldClans(clans: ServerClan[], now: Date, settings = new SettingsService()): Promise<void> {
  if (!clans.length) return;
  const marks = await readLastHeld(settings);
  for (const clan of clans) marks[clanDecisionKey(clan.guildId, clan.clanTag)] = now.toISOString();
  const kept = Object.entries(marks).filter(([, at]) => Date.parse(at) > now.getTime() - LAST_HELD_KEPT_MS);
  await settings.set(LAST_HELD_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** When one server's clans were last noted as held; null for a clan that never was. */
export async function lastHeld(guildId: string, settings = new SettingsService()): Promise<(clanTag: string) => Date | null> {
  const marks = await readLastHeld(settings);
  return (clanTag) => {
    const at = marks[clanDecisionKey(guildId, clanTag)];
    return at ? new Date(at) : null;
  };
}

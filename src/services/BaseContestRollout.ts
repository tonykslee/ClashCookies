import { policyDecision } from "./platformPolicy/activePolicy";

const MAX_TEST_GUILDS = 5;

/**
 * Purpose: operator-controlled rollout shared by commands, components and command registration. Only the exact
 * listed test guilds are enabled; a missing or partly malformed list disables everything. No wildcard, no
 * administrator bypass.
 */
export function isBaseContestEnabled(guildId: string): boolean {
  // A saved platform policy takes the place of the list below.
  const decision = policyDecision("base-contest", { guildId });
  if (decision !== "unmanaged") return decision === "allowed";
  const ids = (process.env.BASE_CONTEST_TEST_GUILD_ID ?? "").split(",").map((id) => id.trim());
  if (ids.length > MAX_TEST_GUILDS || ids.some((id) => !/^[1-9]\d{16,19}$/.test(id))) return false;
  return ids.includes(guildId);
}

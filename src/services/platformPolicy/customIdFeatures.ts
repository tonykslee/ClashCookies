/**
 * Which feature owns a component or modal custom id. tests/platformPolicyCustomIds.test.ts reads every custom id the
 * source creates and fails on one that is neither here nor listed as unmanaged, so a new one needs a decision.
 */
import type { FeatureId } from "./featureCatalog";

/** A prefix ending in `-` or `:` matches what starts with it; any other matches itself and itself followed by `:`. */
export const CUSTOM_ID_FEATURES: ReadonlyArray<readonly [string, FeatureId]> = [
  ["dlevel:", "discord-leveling"],
  ["help-", "help"],
  ["dusk:", "help"],
  ["dusk-setup:", "help"],
  ["dusk-hub:", "help"],
  ["guild-setup:", "help"],
  ["dusk-intro:todo", "todo"],
  ["dusk-intro:", "link"],
  ["link-", "link"],
  ["reminder-link", "link"],
  ["accounts:", "link"],
  ["acct:", "personal-account"],
  ["todo-page", "todo"],
  ["todo-refresh", "todo"],
  ["remindme:", "remindme"],
  ["tracked-clan-", "clan"],
  ["tracked-clan:", "clan"],
  ["unlinked:", "clan"],
  ["permission-list-", "permission"],
  ["developer:", "developer"],
  ["developer-review:", "developer"],
  ["roster-", "roster"],
  ["cwl-season", "roster"],
  ["base-contest:", "base-contest"],
  ["ticket:", "ticket"],
  ["fwa-match-", "farm-war"],
  ["fwa-mail-", "farm-war"],
  ["fwa-outcome-action", "farm-war"],
  ["fwa-base-swap", "farm-war"],
  ["fwa-base-swap-", "farm-war"],
  ["fwa-compliance-view", "farm-war"],
  ["fwa-weight-view", "farm-war"],
  ["fwa:violations:", "farm-war"],
  ["points-post-channel", "farm-war"],
  ["warplan-", "farm-war"],
  ["compo-", "compo"],
];

/** Created by commands the catalog does not stage, or not a feature's own control. */
export const UNMANAGED_CUSTOM_IDS: Readonly<Record<string, string>> = {
  "admin-adjust:": "/dusk-admin is not staged",
  "autorole-page-": "/autorole is not staged",
  "ban:": "/ban is not staged",
  "battle-day-dashboard:": "stored key, not a control",
  "bot:": "/bot is not staged",
  "clan-health": "/clan-health is not staged",
  "cwl-rot-": "/cwl is not staged",
  "defer-config:": "/defer is not staged",
  "discord:": "reminder delivery key, not a control",
  "dusk-admin:": "/dusk-admin is not staged",
  "emoji-list:": "/emoji is not staged",
  "fillers:": "/fillers is not staged",
  "guild:": "stored setting key, not a control",
  "fwa-dashboard-status": "follows /sync, which is not staged",
  "guild_sync_": "stored setting key, not a control",
  "inactive:": "/inactive is not staged",
  "kick-list:": "/kick-list is not staged",
  "lastseen:": "/lastseen is not staged",
  "layout": "/layout is not staged",
  "layout-": "/layout and /layout-admin are not staged",
  "notify-war-": "/notify and war event posts are not staged",
  "player:": "reminder delivery key, not a control",
  "post-channel": "reposts another reply; it follows the command that made the message",
  "post-sync-time": "/sync is not staged",
  "raids": "/raids is not staged",
  "raids-": "/raids is not staged",
  "raids:": "/raids is not staged",
  "recruitment-": "/recruitment is not staged",
  "reminders-list:": "/reminders is not staged",
  "reminders:": "/reminders is not staged",
  "repwork:": "/repwork is not staged",
  "rnotem:": "/release-notes is not staged",
  "rnotes:": "/release-notes is not staged",
  "role-users-": "/role-users is not staged",
  "say-": "/say is not staged",
  "sync-": "/sync and its posts are not staged",
  "sync-time:": "/sync and its posts are not staged",
  "weight-lab-": "/weight-lab-link is not staged",
  "wml:": "stored key, not a control",
};

export function customIdMatches(customId: string, prefix: string): boolean {
  if (!customId.startsWith(prefix)) return false;
  return /[-:_]$/.test(prefix) || customId.length === prefix.length || customId[prefix.length] === ":";
}

/** The longest mapped prefix wins; an unmanaged one that is longer still means no feature. */
export function customIdFeature(customId: string): FeatureId | null {
  let best: { length: number; feature: FeatureId | null } = { length: 0, feature: null };
  for (const [prefix, feature] of CUSTOM_ID_FEATURES) {
    if (prefix.length > best.length && customIdMatches(customId, prefix)) best = { length: prefix.length, feature };
  }
  for (const prefix of Object.keys(UNMANAGED_CUSTOM_IDS)) {
    if (prefix.length > best.length && customIdMatches(customId, prefix)) best = { length: prefix.length, feature: null };
  }
  return best.feature;
}

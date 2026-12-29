/** Code-owned list of what the platform owner can stage. Pure: no database, no Discord, no environment. */

export const STAGES = ["off", "test", "on"] as const;
export type Stage = (typeof STAGES)[number];

/** Who an open feature is for. */
export type FeatureRule = "all" | "farm-war" | "verified-leader" | "personal" | "site";

/** The highest stage code allows. "primary" means the stage is off or test and works only in the primary server. */
export type FeatureCeiling = "primary" | "test" | "on";

export type Feature = {
  name: string;
  /** Slash command names. No command belongs to two server features; personal features are a separate install. */
  commands: readonly string[];
  rule: FeatureRule;
  ceiling: FeatureCeiling;
  /** Another feature that must also allow the use. */
  needs?: string;
  /** Cannot leave "on". */
  core?: true;
  initialStage: Stage;
};

const open = (name: string, commands: string[], extra: Partial<Feature> = {}): Feature =>
  ({ name, commands, rule: "all", ceiling: "on", initialStage: "on", ...extra });

export const FEATURES = {
  help: open("Help and setup", ["help", "dusk"], { core: true }),
  announce: open("Announcements", ["announce"]),
  link: open("Account links", ["link", "accounts"]),
  todo: open("To-do", ["todo"]),
  remindme: open("Personal reminders", ["remindme"]),
  clan: open("Clan list", ["clan"]),
  permission: open("Command permissions", ["permission"]),
  developer: open("Developer access", ["developer"]),
  shop: open("Server shop", ["shop"], { needs: "duskit" }),
  // Pilot servers until its link and ownership checks are fixed (#2797).
  roster: open("Rosters", ["roster"], { ceiling: "test", initialStage: "test" }),
  duskit: open("Duskits", ["duskit"], { initialStage: "test" }),
  "base-contest": open("Base contest", ["base-contest"], { initialStage: "off" }),
  "transfer-hub": open("Transfer hub", ["transfer-hub"], { initialStage: "test" }),
  ticket: open("Tickets", ["ticket"], { ceiling: "primary", initialStage: "test" }),
  "farm-war": open("Farm war tools", ["fwa", "warplan"], { rule: "farm-war", ceiling: "primary", initialStage: "test" }),
  compo: open("Compo tools", ["compo"], { rule: "verified-leader", ceiling: "primary", initialStage: "test" }),
  "personal-todo": open("Personal to-do", ["todo"], { rule: "personal", initialStage: "test" }),
  "personal-potion": open("Personal potion calculator", ["potion"], { rule: "personal", initialStage: "off" }),
  "personal-account": open("Personal account page", ["account"], { rule: "personal" }),
} satisfies Record<string, Feature>;

export type FeatureId = keyof typeof FEATURES;

export function findFeature(id: string): Feature | undefined {
  return Object.prototype.hasOwnProperty.call(FEATURES, id) ? FEATURES[id as FeatureId] : undefined;
}

export function withinCeiling(feature: Feature, stage: Stage): boolean {
  return stage !== "on" || feature.ceiling === "on";
}

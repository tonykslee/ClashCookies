import { duskEarningDigest } from "./DuskEarningPolicy";

export const DUSK_QUEST_THRESHOLDS_ENV = "DUSK_QUEST_THRESHOLDS";

/** Test thresholds, overridable with `DUSK_QUEST_THRESHOLDS=name=value[,…]`. */
export const DUSK_QUEST_DEFAULT_THRESHOLDS = {
  compliantWars: 3,
  capitalGold: 20_000,
  districtHits: 2,
  peakHits: 3,
  netDonations: 500,
  capitalContributed: 20_000,
} as const;

export type DuskQuestThresholds = Record<keyof typeof DUSK_QUEST_DEFAULT_THRESHOLDS, number>;

/** Purpose: configured thresholds; anything that is not a known positive whole number keeps its default. */
export function resolveDuskQuestThresholds(env: NodeJS.ProcessEnv = process.env): DuskQuestThresholds {
  const thresholds: DuskQuestThresholds = { ...DUSK_QUEST_DEFAULT_THRESHOLDS };
  for (const item of String(env[DUSK_QUEST_THRESHOLDS_ENV] ?? "").split(",")) {
    const [name, value] = item.split("=").map((part) => part.trim());
    if (Object.prototype.hasOwnProperty.call(thresholds, name) && /^[1-9]\d{0,8}$/.test(value ?? "")) {
      thresholds[name as keyof DuskQuestThresholds] = Number(value);
    }
  }
  return thresholds;
}

/** Verified facts a quest may be measured against. Add a field only once its evidence is durable. */
export type DuskQuestEvidence = {
  /** Activity time of each distinct sync in which the member fought a compliant FWA war this week. */
  compliantWarTimes: readonly Date[];
  /** Capital Gold one account looted in one finalized weekend; accounts are never added together. */
  capitalGold: ReadonlyArray<{ at: Date; looted: number }>;
  /** Districts one account alone cleared in a finalized weekend, with the hits it took. */
  soloDistricts: ReadonlyArray<{ at: Date; hits: number; capitalPeak: boolean }>;
  /** Troop space donated beyond what the member's accounts received this week. */
  netDonations: ReadonlyArray<{ at: Date; net: number }>;
  /** Capital Gold one account contributed this week; accounts are never added together. */
  capitalContributed: ReadonlyArray<{ at: Date; contributed: number }>;
};

export const EMPTY_DUSK_QUEST_EVIDENCE: DuskQuestEvidence = {
  compliantWarTimes: [],
  capitalGold: [],
  soloDistricts: [],
  netDonations: [],
  capitalContributed: [],
};

export type DuskQuestResult = {
  completed: number;
  target: number;
  /** When the quest was completed; null while it is not. */
  completedAt: Date | null;
};

export type DuskQuest = {
  id: string;
  /** Raid and contribution quests are offered only to members with recent history of that kind. */
  source: "war" | "raid" | "contribution";
  threshold: keyof DuskQuestThresholds;
  title: (threshold: number) => string;
  evaluate: (evidence: DuskQuestEvidence, threshold: number) => DuskQuestResult;
};

function earliest(dates: readonly Date[]): Date | null {
  return dates.reduce<Date | null>((first, date) => (!first || date < first ? date : first), null);
}

function soloClear(capitalPeak: boolean): DuskQuest["evaluate"] {
  return (evidence, maxHits) => {
    const completedAt = earliest(
      evidence.soloDistricts
        .filter((clear) => clear.capitalPeak === capitalPeak && clear.hits <= maxHits)
        .map((clear) => clear.at),
    );
    return { completed: completedAt ? 1 : 0, target: 1, completedAt };
  };
}

/** The best single entry counts; entries are never summed. */
function bestOf(
  read: (evidence: DuskQuestEvidence) => ReadonlyArray<{ at: Date; value: number }>,
): DuskQuest["evaluate"] {
  return (evidence, target) => {
    const entries = read(evidence);
    const best = Math.max(0, ...entries.map((entry) => entry.value));
    return {
      completed: Math.min(best, target),
      target,
      completedAt: earliest(entries.filter((entry) => entry.value >= target).map((entry) => entry.at)),
    };
  };
}

/**
 * Only quests whose evidence is verified belong here; the rest are assessed in
 * docs/diagnostics/dusk-quest-evidence.md. Order is part of the weekly pick, so only append.
 */
export const DUSK_QUESTS: readonly DuskQuest[] = [
  {
    id: "three-compliant-wars",
    source: "war",
    threshold: "compliantWars",
    title: (count) => `Fight ${count} compliant FWA wars`,
    evaluate: (evidence, target) => {
      const times = [...evidence.compliantWarTimes].sort((a, b) => a.getTime() - b.getTime());
      return { completed: Math.min(times.length, target), target, completedAt: times[target - 1] ?? null };
    },
  },
  {
    id: "capital-gold-looted",
    source: "raid",
    threshold: "capitalGold",
    title: (gold) => `Loot ${gold.toLocaleString("en-US")} Capital Gold in a raid weekend`,
    evaluate: (evidence, target) => {
      const best = Math.max(0, ...evidence.capitalGold.map((entry) => entry.looted));
      return {
        completed: Math.min(best, target),
        target,
        completedAt: earliest(evidence.capitalGold.filter((entry) => entry.looted >= target).map((entry) => entry.at)),
      };
    },
  },
  {
    id: "solo-district",
    source: "raid",
    threshold: "districtHits",
    title: (hits) => `Solo a Capital district in ${hits} hits or fewer`,
    evaluate: soloClear(false),
  },
  {
    id: "solo-capital-peak",
    source: "raid",
    threshold: "peakHits",
    title: (hits) => `Solo the Capital Peak in ${hits} hits or fewer`,
    evaluate: soloClear(true),
  },
  {
    id: "net-donations",
    source: "contribution",
    threshold: "netDonations",
    title: (space) => `Donate ${space.toLocaleString("en-US")} more troop space than you receive (paid after the week)`,
    evaluate: bestOf((evidence) => evidence.netDonations.map(({ at, net }) => ({ at, value: net }))),
  },
  {
    id: "capital-gold-contributed",
    source: "contribution",
    threshold: "capitalContributed",
    title: (gold) => `Contribute ${gold.toLocaleString("en-US")} Capital Gold with one account`,
    evaluate: bestOf((evidence) =>
      evidence.capitalContributed.map(({ at, contributed }) => ({ at, value: contributed })),
    ),
  },
];

/** Purpose: pseudo-random but repeatable weekly pick among the quests this member can complete. */
export function selectDuskQuest(
  input: {
    guildId: string;
    identityId: string;
    weekStart: Date;
    raidEligible: boolean;
    contributionEligible?: boolean;
  },
  quests: readonly DuskQuest[] = DUSK_QUESTS,
): DuskQuest | null {
  const eligible = quests.filter(
    (quest) =>
      (quest.source !== "raid" || input.raidEligible) &&
      (quest.source !== "contribution" || input.contributionEligible === true),
  );
  if (eligible.length === 0) return null;
  const digest = duskEarningDigest("quest", input.guildId, input.identityId, input.weekStart.toISOString());
  return eligible[parseInt(digest.slice(0, 8), 16) % eligible.length];
}

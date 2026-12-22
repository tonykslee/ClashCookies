import { duskEarningDigest } from "./DuskEarningPolicy";

/** Verified facts a quest may be measured against. Add a field only once its evidence is durable. */
export type DuskQuestEvidence = {
  /** Activity time of each distinct sync in which the member fought a compliant FWA war this week. */
  compliantWarTimes: readonly Date[];
};

export type DuskQuest = {
  id: string;
  title: string;
  target: number;
  /** Instants of the verified actions that count towards this quest, oldest first. */
  progress: (evidence: DuskQuestEvidence) => readonly Date[];
};

/**
 * Only quests whose evidence is already verified belong here. Donation, raid, Capital Gold and Dusk
 * activity quests are assessed in docs/diagnostics/dusk-quest-evidence.md and are not eligible yet.
 */
export const DUSK_QUESTS: readonly DuskQuest[] = [
  {
    id: "three-compliant-wars",
    title: "Fight three compliant FWA wars",
    target: 3,
    progress: (evidence) => [...evidence.compliantWarTimes].sort((a, b) => a.getTime() - b.getTime()),
  },
];

/** Purpose: pseudo-random but repeatable weekly pick, so restarts and replays never reroll a quest. */
export function selectDuskQuest(
  input: { guildId: string; identityId: string; weekStart: Date },
  quests: readonly DuskQuest[] = DUSK_QUESTS,
): DuskQuest | null {
  if (quests.length === 0) return null;
  const digest = duskEarningDigest("quest", input.guildId, input.identityId, input.weekStart.toISOString());
  return quests[parseInt(digest.slice(0, 8), 16) % quests.length];
}

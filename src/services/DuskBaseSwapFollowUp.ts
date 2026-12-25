import { normalizeClashTagWithHash } from "../helper/clashTag";
import { formatError } from "../helper/formatError";
import { findEffectiveDuskEarningProgram, isDuskEarningRuntime } from "./DuskEarningPolicy";
import { withDuskEarningCaptureAdmission } from "./DuskEarningRuntimeControl";

/**
 * Purpose: append when each listed account was first acknowledged. The tracked post only holds a
 * mutable flag, so this cannot be recovered later. It proves a reaction by the named member, not a
 * swap or a fix, and nothing pays from it. Never rejects: the reaction must still be handled.
 */
export async function recordBaseSwapAcknowledgments(input: {
  tracked: { guildId: string; clanTag: string | null; messageId: string; referenceId: string | null };
  clanKind: "FWA" | "CWL";
  warStartTimeIso: string | null;
  discordUserId: string;
  entries: ReadonlyArray<{ playerTag: string; section: string }>;
}): Promise<void> {
  const { tracked } = input;
  try {
    if (input.clanKind !== "FWA" || !isDuskEarningRuntime() || !(await findEffectiveDuskEarningProgram(tracked.guildId))) return;
    const acknowledgedAt = new Date();
    await withDuskEarningCaptureAdmission({
      guildId: tracked.guildId,
      write: (db, status) => {
        if (status.effectiveStartsAt && acknowledgedAt.getTime() < Date.parse(status.effectiveStartsAt)) return Promise.resolve({ count: 0 });
        return db.fwaBaseSwapAcknowledgment.createMany({
        data: input.entries.map((entry) => ({
          guildId: tracked.guildId,
          clanTag: normalizeClashTagWithHash(tracked.clanTag ?? ""),
          postKey: tracked.referenceId ?? tracked.messageId,
          playerTag: normalizeClashTagWithHash(entry.playerTag),
          section: entry.section,
          discordUserId: input.discordUserId,
          warStartTime: input.warStartTimeIso ? new Date(input.warStartTimeIso) : null,
          acknowledgedAt,
        })),
        skipDuplicates: true,
        });
      },
    });
  } catch (error) {
    console.error(`[dusk] base-swap acknowledgment capture failed guild=${tracked.guildId}: ${formatError(error)}`);
  }
}

import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import { isActivePollingMode } from "./PollingModeService";
import { normalizeTag } from "./war-events/core";

export type FwaPointsPageObservation = {
  clanTag: string;
  balance: number | null;
  header: {
    syncNumber: number | null;
    primaryTag: string | null;
    opponentTag: string | null;
  };
  observedAtMs: number;
};

type BaselineWriteDb = {
  fwaClanPointsBaseline: {
    createMany: (args: unknown) => Promise<unknown>;
  };
};

/**
 * Purpose: keep the balances that points pages already fetched show for any clan.
 * It never fetches. A page counts only when its matchup header names the clan.
 */
export class FwaPointsBaselineService {
  public constructor(
    private readonly db?: BaselineWriteDb,
    private readonly ownsWrites = () => isActivePollingMode(process.env),
  ) {}

  /** Purpose: store one page's balance when its matchup header names the clan. */
  public async recordFromPointsPage(input: FwaPointsPageObservation): Promise<void> {
    const clanTag = normalizeTag(input.clanTag);
    const primaryTag = normalizeTag(input.header.primaryTag ?? "");
    const otherTag = normalizeTag(input.header.opponentTag ?? "");
    const opponentTag = clanTag === primaryTag ? otherTag : clanTag === otherTag ? primaryTag : "";
    const { balance } = input;
    const { syncNumber } = input.header;
    if (!clanTag || !opponentTag || balance === null || !Number.isFinite(balance)) return;
    if (syncNumber === null || !Number.isFinite(syncNumber)) return;
    if (!this.ownsWrites()) return;
    try {
      const db = this.db ?? (prisma as unknown as BaselineWriteDb);
      // The first sighting of a matchup is kept: a later one may follow the war.
      await db.fwaClanPointsBaseline.createMany({
        data: [{
          clanTag,
          opponentTag,
          syncNumber: Math.trunc(syncNumber),
          balance: Math.trunc(balance),
          observedAt: new Date(input.observedAtMs),
        }],
        skipDuplicates: true,
      });
    } catch (error) {
      dozzleLog.debug(`[points-baseline] event=write_failed clan_tag=${clanTag} error=${String(error)}`);
    }
  }
}

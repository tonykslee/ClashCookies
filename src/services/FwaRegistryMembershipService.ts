import { prisma } from "../prisma";
import { normalizeClanTag } from "./PlayerLinkService";

export type FwaRegistryMembershipDb = {
  fwaClanCatalog: {
    findFirst(args: any): Promise<{ lastSeenAt: Date } | null>;
    findMany(args: any): Promise<Array<{ clanTag: string; lastSeenAt: Date }>>;
  };
};

export class FwaRegistryMembershipService {
  constructor(private readonly db: FwaRegistryMembershipDb = prisma) {}

  /**
   * Purpose: whether every clan is listed in the latest applied FWA registry feed. This is
   * membership evidence that does not depend on the points site having published the matchup.
   * A clan the feed has dropped keeps an older `lastSeenAt` and does not count.
   */
  async areAllListed(tags: Iterable<string>): Promise<boolean> {
    const requested = Array.from(tags, (tag) => normalizeClanTag(String(tag ?? "")));
    if (requested.length === 0 || requested.some((tag) => !tag)) return false;
    const latest = await this.db.fwaClanCatalog.findFirst({
      orderBy: { lastSeenAt: "desc" },
      select: { lastSeenAt: true },
    });
    if (!latest) return false;
    const rows = await this.db.fwaClanCatalog.findMany({
      where: { clanTag: { in: requested } },
      select: { clanTag: true, lastSeenAt: true },
    });
    const listed = new Set(
      rows
        .filter((row) => row.lastSeenAt.getTime() === latest.lastSeenAt.getTime())
        .map((row) => normalizeClanTag(row.clanTag)),
    );
    return requested.every((tag) => listed.has(tag));
  }
}

export const fwaRegistryMembershipService = new FwaRegistryMembershipService();

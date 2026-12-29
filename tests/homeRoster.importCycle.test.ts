import { describe, expect, it, vi } from "vitest";

vi.mock("../src/prisma", () => ({
  prisma: {
    clanHomeMembershipPeriod: { findMany: vi.fn().mockResolvedValue([]) },
    fwaClanMemberCurrent: { findMany: vi.fn().mockResolvedValue([]) },
    fwaPlayerCatalog: { findMany: vi.fn().mockResolvedValue([]) },
    fwaFeedSyncState: { findUnique: vi.fn().mockResolvedValue(null) },
    trackedClan: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

// The bot reaches HomeRosterService while PlayerCurrentService is still loading, so this import order matters.
import "../src/services/PlayerCurrentService";
import { homeRosterService } from "../src/services/HomeRosterService";

describe("homeRosterService loaded through the PlayerCurrentService import cycle", () => {
  it("still reads a clan's Home roster", async () => {
    await expect(
      homeRosterService.getClanHomeRoster({ guildId: "1", clanTag: "#2RYGLU2UY" }),
    ).resolves.toMatchObject({ clanTag: "#2RYGLU2UY", homeMemberCount: 0 });
  });
});

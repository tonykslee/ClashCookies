import type {
  FwaWarArchiveLookup, FwaWarArchiveParticipation, FwaWarArchiveRow,
} from "../src/services/api/fwaWarArchiveResource";

export const ARCHIVE_GUILD = "1000000000000001";
export const SECOND_ARCHIVE_GUILD = "1000000000000002";
export const FOREIGN_ARCHIVE_GUILD = "1000000000000003";
export const ARCHIVE_NOW = new Date("2026-12-20T00:00:00.000Z");
export const ARCHIVE_CLAN = "#PYLQ0289";
export const ARCHIVE_OTHER_CLAN = "#2QG2C08UP";
export const ARCHIVE_OPPONENT = "#RVGJYLC0";
export const ARCHIVE_TEST_PLAYERS = ["#PYPYQ0R2", "#2YL8R0QP"];

export function archiveWar(warId = 100): FwaWarArchiveRow {
  return {
    warId,
    warStartTime: new Date("2026-10-11T12:00:00.000Z"),
    warEndTime: new Date("2026-10-12T12:00:00.000Z"),
    clanTag: ARCHIVE_CLAN,
    clanName: "Audit Test Clan",
    opponentTag: ARCHIVE_OPPONENT,
    opponentName: "Audit Test Opponent",
    clanStars: 0,
    opponentStars: 1,
    clanDestruction: 0,
    opponentDestruction: 10,
  };
}

export function archiveLookup(war: FwaWarArchiveRow): FwaWarArchiveLookup {
  return {
    clanTag: war.clanTag,
    opponentTag: war.opponentTag,
    startTime: war.warStartTime,
    endTime: war.warEndTime,
    payload: {
      warMeta: {
        warId: war.warId, clanTag: war.clanTag, opponentTag: war.opponentTag,
        state: "warEnded", synced: true, teamSize: ARCHIVE_TEST_PLAYERS.length,
        startTime: war.warStartTime.toISOString(), endTime: war.warEndTime.toISOString(),
      },
      clan: { members: ARCHIVE_TEST_PLAYERS.map((tag) => ({ tag })) },
      compliance: { canonical: {
        participants: ARCHIVE_TEST_PLAYERS.map((playerTag) => ({ playerTag, attacksUsed: 0 })),
        attacks: [],
      } },
      discordUserId: FOREIGN_ARCHIVE_GUILD,
      plannedSyncTime: "private-planned-sync",
      diagnostics: "private-raw-blob",
    },
  };
}

export function archiveParticipation(guildId = ARCHIVE_GUILD): FwaWarArchiveParticipation[] {
  return ARCHIVE_TEST_PLAYERS.map((playerTag, index) => ({
    guildId, playerTag, playerName: index ? "Player Two" : `Player One <@${FOREIGN_ARCHIVE_GUILD}>`,
    playerPosition: index ? null : 1, townHall: index ? null : 18,
  }));
}

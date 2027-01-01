-- Clan-wide stars of server clan wars and current CWL rounds, shown in /todo. Null means not observed.
ALTER TABLE "GuildClanWar" ADD COLUMN "clanStars" INTEGER;
ALTER TABLE "GuildClanWar" ADD COLUMN "opponentStars" INTEGER;
ALTER TABLE "CurrentCwlRound" ADD COLUMN "clanStars" INTEGER;
ALTER TABLE "CurrentCwlRound" ADD COLUMN "opponentStars" INTEGER;

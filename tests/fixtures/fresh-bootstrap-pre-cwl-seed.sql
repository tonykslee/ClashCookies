-- Synthetic pre-CWL-event-instance rows for scripts/verify_fresh_bootstrap.py (#2216).
-- Every timestamp is explicit so two databases seeded from this file can be compared exactly.
-- #A: newer season is current, bounds come from several sources. #TIE: equal observation, later season wins.
-- #LATE: the older season was observed last, so it stays current. #HIST: only a player row knows the event.
-- #Z and #B/2026-02: rotation plans with no event, handled by the later rotation-scoping migration.
INSERT INTO "CurrentCwlRound"("season","clanTag","roundDay","roundState","sourceUpdatedAt","createdAt","updatedAt") VALUES
 ('2026-05','#A',7,'warEnded','2026-05-09','2026-05-01','2026-05-09'),
 ('2026-06','#A',2,'inWar','2026-06-03','2026-06-01','2026-06-03'),
 ('2026-05','#B',7,'warEnded','2026-05-09','2026-05-01','2026-05-09'),
 ('2026-05','#TIE',1,'warEnded','2026-06-01','2026-05-01','2026-06-01'),
 ('2026-06','#TIE',1,'inWar','2026-06-01','2026-06-01','2026-06-01'),
 ('2026-05','#LATE',7,'warEnded','2026-06-10','2026-05-01','2026-06-10'),
 ('2026-06','#LATE',1,'inWar','2026-06-02','2026-06-01','2026-06-02');
INSERT INTO "CwlRoundMemberCurrent"("season","clanTag","playerTag","roundDay","playerName","stars","createdAt","updatedAt") VALUES
 ('2026-05','#A','#P1',7,'one',3,'2026-05-09','2026-05-09'),
 ('2026-06','#A','#P1',2,'one',2,'2026-06-03','2026-06-03');
INSERT INTO "CurrentCwlPrepSnapshot"("season","clanTag","roundDay","roundState","lineupJson","sourceUpdatedAt","createdAt","updatedAt") VALUES
 ('2026-06','#A',3,'preparation','[{"tag":"#P1"}]','2026-06-04','2026-06-04','2026-06-04');
INSERT INTO "CwlRoundHistory"("season","clanTag","roundDay","roundState","sourceUpdatedAt","createdAt","updatedAt") VALUES
 ('2026-05','#A',1,'warEnded','2026-05-02','2026-05-02','2026-05-02'),
 ('2026-05','#A',2,'warEnded','2026-05-03','2026-05-03','2026-05-03');
INSERT INTO "CwlRoundMemberHistory"("season","clanTag","roundDay","playerTag","playerName","stars","createdAt","updatedAt") VALUES
 ('2026-05','#A',1,'#P1','one',3,'2026-05-02','2026-05-02'),
 ('2026-05','#A',2,'#P1','one',1,'2026-05-03','2026-05-03');
INSERT INTO "CwlPlayerClanSeason"("season","playerTag","cwlClanTag","daysParticipated","createdAt","updatedAt") VALUES
 ('2026-05','#P1','#A',2,'2026-05-04','2026-05-04'),
 ('2026-04','#P2','#HIST',1,'2026-04-04','2026-04-04');
INSERT INTO "CwlSeasonRosterState"("season","clanTag","authoritativeRosterCount","reconciledAt","createdAt","updatedAt") VALUES
 ('2026-06','#A',15,'2026-06-05','2026-06-05','2026-06-05');
INSERT INTO "CwlRotationPlan"("id","clanTag","season","version","rosterSize","createdAt","updatedAt") VALUES
 ('plan-known','#A','2026-06',1,15,'2026-06-04','2026-06-05'),
 ('plan-orphan','#Z','2026-03',1,15,'2026-03-04','2026-03-05'),
 ('plan-orphan-old','#B','2026-02',1,15,'2026-02-04','2026-02-05');

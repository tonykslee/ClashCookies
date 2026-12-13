import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { AutoRoleRuleType, AutoRoleRunTrigger } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dozzleConsoleSink } from "../src/helper/dozzleLogger";
import { autoRoleRefreshService } from "../src/services/AutoRoleRefreshService";
import { autoRoleService } from "../src/services/AutoRoleService";

/** 1,645-member guild replay: outcomes and log output of scheduled versus manual refreshes. */

const prismaMock = vi.hoisted(() => ({
  autoRoleSyncRun: { create: vi.fn(), update: vi.fn() },
  autoRoleMemberState: { findMany: vi.fn() },
  playerCurrent: { findMany: vi.fn() },
  playerLink: { findMany: vi.fn() },
  trackedClan: { findMany: vi.fn() },
  cwlTrackedClan: { findMany: vi.fn() },
  cwlEventClan: { findMany: vi.fn() },
  cwlRoundMemberCurrent: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  cwlPlayerClanSeason: { findMany: vi.fn() },
  autoRolePendingRemoval: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
}));
const writeMemberStatesMock = vi.hoisted(() => vi.fn());

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));
vi.mock("../src/services/PollingModeService", () => ({ isMirrorPollingMode: () => false }));
vi.mock("../src/services/AutoRoleMemberStatePersistence", () => ({
  AUTOROLE_MEMBER_STATE_BATCH_SIZE: 200,
  writeAutoRoleMemberStates: writeMemberStatesMock,
}));

const { toVictoriaLogRecord } = createRequire(import.meta.url)("../ops/observability/scripts/stream-docker-logs.js");

const GUILD = "100000000000000001";
const TOTAL = 1645;
const CLANS = 13;
const EXCLUDED_FROM = 1610;
const EXCLUDED_ROLE = "200000000000000002";
const VERIFIED_ROLE = "200000000000000001";
const FAMILY_ROLE = "200000000000000003";
const VISITOR_ROLE = "200000000000000004";
const STALE_TH_ROLE = "210000000000000008";
const LEAGUES = ["Champion League I", "Master League I", "Crystal League I", "Titan League I", "Legend League"];
const NOW = new Date("2026-05-01T12:00:00.000Z");

const userId = (index: number) => `3${String(index).padStart(17, "0")}`;
const tagFrom = (prefix: string, index: number) =>
  `#${prefix}${String(index).padStart(5, "0").replace(/\d/g, (digit) => "0289PYLQGR"[Number(digit)]!)}`;
const playerTag = (index: number) => tagFrom("P", index);
const clanTag = (index: number) => tagFrom("C", index);
const clanOf = (index: number) => index % CLANS;

const trackedClanRows = Array.from({ length: CLANS }, (_, clan) => ({
  tag: clanTag(clan),
  name: `Clan ${clan}`,
  shortName: `C${clan}`,
  clanRoleId: `22${String(clan).padStart(16, "0")}`,
  leadRoleId: `23${String(clan).padStart(16, "0")}`,
}));

function rule(id: string, type: AutoRoleRuleType, targetValue: string, discordRoleId: string) {
  return { id, guildId: GUILD, type, targetValue, discordRoleId, priority: 100, enabled: true, createdAt: NOW, updatedAt: NOW };
}

const rules = [
  rule("verified", AutoRoleRuleType.VERIFIED, "__verified__", VERIFIED_ROLE),
  ...Array.from({ length: 10 }, (_, i) =>
    rule(`th-${i + 8}`, AutoRoleRuleType.TOWN_HALL, String(i + 8), `2100000000000000${String(i + 8).padStart(2, "0")}`)),
  ...LEAGUES.map((league, i) => rule(`league-${i}`, AutoRoleRuleType.LEAGUE, league, `24000000000000000${i}`)),
  ...trackedClanRows.map((clan, i) => rule(`clan-${i}`, AutoRoleRuleType.CLAN, clan.tag, clan.clanRoleId)),
  rule("leader", AutoRoleRuleType.CLAN_ROLE, "leader", "250000000000000001"),
  { ...rule("disabled", AutoRoleRuleType.TOWN_HALL, "7", "260000000000000001"), enabled: false },
];

let ruleReads = 0;
for (const entry of rules) {
  const { enabled } = entry;
  Object.defineProperty(entry, "enabled", { get: () => ((ruleReads += 1), enabled), enumerable: true });
}

const snapshot = {
  config: {
    enabled: true,
    killSwitchEnabled: false,
    removeStaleManagedRoles: true,
    applyNicknames: true,
    nicknameTemplate: "{player} | {trackedclans}",
    nicknameExcludeRoleIds: [] as string[],
    trustedLinksAllowed: true,
    verifiedOnlyMode: false,
    verifiedRoleId: null,
    familyRoleId: FAMILY_ROLE,
    cwlClanRoleId: null,
    nonMemberRoleId: VISITOR_ROLE,
    nonMemberEnabled: true,
    clanRoleRemovalDelayMinutes: 60,
  },
  rules,
  exclusions: { users: [], roles: [{ discordRoleId: EXCLUDED_ROLE }] },
};

const linkedRows = Array.from({ length: TOTAL }, (_, index) => ({
  playerTag: playerTag(index),
  discordUserId: userId(index),
  discordUsername: `u${index}`,
  playerName: `P${index}`,
  linkSource: "SELF_SERVICE",
  verificationStatus: "VERIFIED",
  verificationMethod: "PLAYER_API_TOKEN",
  createdAt: NOW,
  updatedAt: NOW,
}));

const cocService = {
  getClan: async (tag: string) => {
    const clan = trackedClanRows.findIndex((row) => row.tag === tag);
    const members = Array.from({ length: TOTAL }, (_, index) => index)
      .filter((index) => clanOf(index) === clan && index % 3 !== 0)
      .slice(0, 50)
      .map((index) => ({
        tag: playerTag(index),
        name: `P${index}`,
        townHallLevel: 8 + (index % 10),
        role: index < CLANS ? "leader" : "member",
        leagueTier: { id: 1, name: LEAGUES[index % LEAGUES.length] },
      }));
    return { tag, name: `Clan ${clan}`, members: members.length, memberList: members, memberCount: members.length };
  },
} as any;

function makeGuild() {
  const mutations: string[] = [];
  const failingAdds = new Set<string>();
  const members = new Map(
    Array.from({ length: TOTAL }, (_, index) => {
      const id = userId(index);
      const roles = new Set<string>(index >= EXCLUDED_FROM ? [EXCLUDED_ROLE] : []);
      const member = {
        id,
        user: { id, bot: false },
        displayName: `P${index}`,
        nickname: null as string | null,
        roles: {
          cache: { keys: () => roles.values(), has: (roleId: string) => roles.has(roleId) },
          add: async (roleId: string) => {
            if (failingAdds.has(id)) throw new Error("Missing Permissions");
            mutations.push(`add:${index}:${roleId}`);
            roles.add(roleId);
          },
          remove: async (roleId: string) => {
            mutations.push(`remove:${index}:${roleId}`);
            roles.delete(roleId);
          },
        },
        setNickname: async (nickname: string | null) => {
          mutations.push(`nickname:${index}:${nickname}`);
          member.displayName = nickname ?? "";
          member.nickname = nickname;
        },
        roleSet: roles,
      };
      return [id, member] as const;
    }),
  );
  const guild = {
    id: GUILD,
    memberCount: TOTAL,
    roles: { cache: { has: () => true } },
    members: { cache: members, fetch: async (id: string) => members.get(id) },
  } as any;
  return { guild, members, mutations, failingAdds };
}

type Replay = ReturnType<typeof makeGuild>;

/** Introduce Discord-side drift: stale roles, a missing role whose re-add fails, and edited nicknames. */
function drift({ members, failingAdds }: Replay) {
  for (const index of [101, 102, 103, 104, 105, 106, 107, 108, 109, 111]) members.get(userId(index))!.roleSet.add(STALE_TH_ROLE);
  for (let index = 200; index < 205; index += 1) {
    members.get(userId(index))!.roleSet.delete(VERIFIED_ROLE);
    failingAdds.add(userId(index));
  }
  for (let index = 300; index < 305; index += 1) members.get(userId(index))!.displayName = "Edited";
}

const lines: string[] = [];
for (const method of ["log", "debug", "info", "warn", "error"] as const) {
  vi.spyOn(dozzleConsoleSink, method).mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
}

const refresh = (replay: Replay, trigger: AutoRoleRunTrigger) => {
  lines.length = 0;
  writeMemberStatesMock.mockClear();
  return autoRoleRefreshService.refreshGuild({ guild: replay.guild, guildId: GUILD, cocService, now: NOW, trigger });
};

const perMemberLines = () => lines.filter((line) => /event=(evaluate|skip) /.test(line));
const bytes = (input: string[]) => input.reduce((total, line) => total + Buffer.byteLength(line), 0);

async function replayDriftedRun(trigger: AutoRoleRunTrigger) {
  const replay = makeGuild();
  await refresh(replay, trigger);
  drift(replay);
  replay.mutations.length = 0;
  const result = await refresh(replay, trigger);
  const writes = writeMemberStatesMock.mock.calls.flatMap(([batch]) => batch);
  const digest = createHash("sha256")
    .update(JSON.stringify({ members: result.memberResults, mutations: replay.mutations, writes }))
    .digest("hex");
  return { result, digest, mutations: replay.mutations };
}

beforeEach(() => {
  vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue(snapshot as any);
  prismaMock.autoRoleSyncRun.create.mockResolvedValue({ id: "run-1" });
  prismaMock.autoRoleSyncRun.update.mockResolvedValue({});
  prismaMock.autoRoleMemberState.findMany.mockResolvedValue([]);
  prismaMock.playerLink.findMany.mockResolvedValue(linkedRows);
  prismaMock.playerCurrent.findMany.mockResolvedValue(
    linkedRows.map((row, index) => ({
      playerTag: row.playerTag,
      playerName: row.playerName,
      townHall: 8 + (index % 10),
      currentClanTag: clanTag(clanOf(index)),
      currentClanName: `Clan ${clanOf(index)}`,
      role: "member",
      leagueName: LEAGUES[index % LEAGUES.length],
      lastFetchedAt: NOW,
      lastSeenAt: NOW,
      updatedAt: NOW,
    })),
  );
  prismaMock.trackedClan.findMany.mockResolvedValue(trackedClanRows);
  prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
  prismaMock.cwlEventClan.findMany.mockResolvedValue([]);
  prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
  prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
  prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
  prismaMock.autoRolePendingRemoval.findMany.mockResolvedValue([]);
  prismaMock.autoRolePendingRemoval.upsert.mockResolvedValue({});
  prismaMock.autoRolePendingRemoval.deleteMany.mockResolvedValue({ count: 0 });
});

describe("autorole 1,645-member replay", () => {
  it("keeps outcomes identical while scheduled runs log only changes, failures and one summary", async () => {
    const manual = await replayDriftedRun(AutoRoleRunTrigger.MANUAL);
    const manualLines = perMemberLines();
    const scheduled = await replayDriftedRun(AutoRoleRunTrigger.SCHEDULED);
    const scheduledLines = perMemberLines();
    const summaries = lines.filter((line) => line.includes("event=member_pass_summary"));
    process.stdout.write(
      `[replay] digest=${scheduled.digest} member_lines=${scheduledLines.length} member_line_bytes=${bytes(scheduledLines)} summary_bytes=${bytes(summaries)} all_lines=${lines.length} all_bytes=${bytes(lines)}\n`,
    );

    expect(scheduled.digest).toBe(manual.digest);
    expect(scheduled.result.failedCount).toBe(5);
    expect(scheduled.mutations.filter((entry) => entry.startsWith("remove:"))).toHaveLength(10);
    expect(scheduled.mutations.filter((entry) => entry.startsWith("nickname:"))).toHaveLength(5);

    // Manual refreshes keep one diagnostic per member.
    expect(manualLines).toHaveLength(TOTAL);
    expect(scheduledLines).toHaveLength(20);
    expect(scheduledLines.filter((line) => line.includes("outcome=failed"))).toHaveLength(5);
    expect(scheduledLines.filter((line) => line.includes("outcome=applied"))).toHaveLength(15);

    expect(summaries).toHaveLength(1);
    expect(toVictoriaLogRecord({ raw: summaries[0], timestamp: "2026-05-01T12:00:00Z" })).toMatchObject({
      level: "info",
      component: "autorole",
      event: "member_pass_summary",
      run_id: "run-1",
      status: "completed",
      candidate_count: TOTAL,
      processed_count: TOTAL,
      evaluated_count: EXCLUDED_FROM,
      applied_count: 15,
      failed_count: 5,
      unchanged_count: TOTAL - 20,
      excluded_count: TOTAL - EXCLUDED_FROM,
      roles_removed: 10,
      nicknames_changed: 5,
      skip_reasons: `excluded_role_${EXCLUDED_ROLE}:${TOTAL - EXCLUDED_FROM}`,
    });
    expect(
      toVictoriaLogRecord({
        raw: scheduledLines.find((line) => line.includes("outcome=failed")),
        timestamp: "2026-05-01T12:00:00Z",
      }),
    ).toMatchObject({ event: "evaluate", user_id: userId(200), run_id: "run-1", failure_reason: expect.stringContaining("Missing Permissions") });
  }, 60_000);

  it("reads the configured rules once per pass, not once per member", async () => {
    const replay = makeGuild();
    await refresh(replay, AutoRoleRunTrigger.SCHEDULED);
    ruleReads = 0;

    await refresh(replay, AutoRoleRunTrigger.SCHEDULED);

    expect(ruleReads).toBeLessThan(rules.length * 10);
  }, 60_000);

  it("reports a partial pass and the member that aborted it", async () => {
    prismaMock.autoRolePendingRemoval.deleteMany.mockImplementation(async (args: any) => {
      if (args.where.discordUserId === userId(500)) throw new Error("database unavailable");
      return { count: 0 };
    });

    await expect(refresh(makeGuild(), AutoRoleRunTrigger.SCHEDULED)).rejects.toThrow("database unavailable");

    expect(lines.filter((line) => line.includes("outcome=error"))).toEqual([expect.stringContaining(userId(500))]);
    const summary = lines.find((line) => line.includes("event=member_pass_summary"));
    expect(summary).toMatch(/^\[warn\]/);
    expect(summary).toContain(`status=failed candidate_count=${TOTAL} processed_count=500`);
    expect(lines.some((line) => line.includes("event=autorole_run_failed"))).toBe(true);
  }, 60_000);
});

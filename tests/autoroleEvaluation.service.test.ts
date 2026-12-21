import { AutoRoleRuleType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { AutoRoleEvaluationService } from "../src/services/AutoRoleEvaluationService";
import type {
  AutoRoleClanMembershipIndex,
  AutoRoleGuildConfigSnapshot,
  AutoRoleEvaluationMemberLike,
} from "../src/services/AutoRoleEvaluationService";
import type { PlayerCurrentLike } from "../src/services/PlayerCurrentService";
import type { PlayerLinkWithTrust } from "../src/services/PlayerLinkService";

function makeConfig(overrides: Partial<AutoRoleGuildConfigSnapshot> = {}): AutoRoleGuildConfigSnapshot {
  return {
    enabled: true,
    killSwitchEnabled: false,
    removeStaleManagedRoles: true,
    applyNicknames: false,
    nicknameTemplate: null,
    nicknameExcludeRoleIds: [],
    trustedLinksAllowed: true,
    verifiedOnlyMode: false,
    verifiedRoleId: null,
    familyRoleId: null,
    cwlClanRoleId: null,
    nonMemberRoleId: null,
    nonMemberEnabled: false,
    clanRoleRemovalDelayMinutes: null,
    ...overrides,
  };
}

function makeMember(id = "111111111111111111"): AutoRoleEvaluationMemberLike {
  return {
    id,
    displayName: "Member",
    nickname: null,
    user: {
      username: "DiscordUser",
      globalName: null,
    },
    roles: {
      cache: {
        keys: () => [].values(),
        has: () => false,
      },
      add: async () => undefined,
      remove: async () => undefined,
    },
  };
}

function makeLinkedAccount(input: {
  playerTag: string;
  verified?: boolean;
  verificationStatus?: "VERIFIED" | "UNVERIFIED" | "REVOKED";
  verificationMethod?: "PLAYER_API_TOKEN" | "DISCORD_OAUTH" | null;
}): PlayerLinkWithTrust {
  return {
    playerTag: input.playerTag,
    discordUserId: "111111111111111111",
    discordUsername: "DiscordUser",
    playerName: "Alpha",
    linkSource: "SELF_SERVICE",
    verificationStatus: input.verificationStatus ?? (input.verified === false ? "UNVERIFIED" : "VERIFIED"),
    verificationMethod:
      input.verificationMethod ?? (input.verified === false ? null : "PLAYER_API_TOKEN"),
    verifiedAt:
      input.verificationStatus === "REVOKED" || input.verified === false
        ? null
        : new Date("2026-04-01T00:00:00.000Z"),
    verifiedByDiscordUserId: null,
    lastVerifiedAt: null,
    verificationFailureReason: null,
    importBatchKey: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
  };
}

function makePlayerCurrent(input: {
  playerTag: string;
  leagueName?: string | null;
  currentClanTag?: string | null;
  townHall?: number;
  role?: "member" | "elder" | "coLeader" | "leader" | null;
  lastFetchedAt?: Date | null;
  lastSource?: string | null;
  leagueObservationUncertain?: boolean;
}): PlayerCurrentLike {
  return {
    playerTag: input.playerTag,
    playerName: "Alpha",
    townHall: input.townHall ?? 16,
    currentClanTag: input.currentClanTag ?? "#2QG2C08UP",
    currentClanName: "Clan Name",
    trophies: null,
    builderTrophies: null,
    warStars: null,
    expLevel: null,
    role: input.role ?? null,
    leagueName: input.leagueName ?? null,
    currentWeight: null,
    currentWeightSource: null,
    currentWeightMeasuredAt: null,
    achievementsJson: null,
    lastSeenAt: null,
    lastFetchedAt: input.lastFetchedAt ?? new Date(),
    lastSource: input.lastSource ?? "live_refresh",
    createdAt: null,
    updatedAt: null,
    source: "player_current",
    liveRefreshInvoked: false,
    leagueObservationUncertain: input.leagueObservationUncertain,
  };
}

function makeRule(
  targetValue: string,
  type: AutoRoleRuleType = AutoRoleRuleType.LEAGUE,
) {
  return {
    id: "rule-1",
    guildId: "111111111111111111",
    type,
    targetValue,
    discordRoleId: "222222222222222222",
    priority: 100,
    enabled: true,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
  };
}

describe("AutoRoleEvaluationService league rules", () => {
  const service = new AutoRoleEvaluationService();
  const clanMembershipByTag: AutoRoleClanMembershipIndex = new Map();
  const trackedClanScope = {
    fwaClanTags: new Set(["#2QG2C08UP"]),
    cwlClanTags: new Set(["#PYLQ0289"]),
    fwaMemberTags: new Set(["#2QG2C08UP"]),
    cwlMemberTags: new Set(["#PYLQ0289"]),
  };

  it("assigns only the highest configured Town Hall across multiple eligible linked accounts", () => {
    const lowerRole = { ...makeRule("18", AutoRoleRuleType.TOWN_HALL), id: "rule-18", discordRoleId: "333333333333333333" };
    const higherRole = { ...makeRule("19", AutoRoleRuleType.TOWN_HALL), id: "rule-19", discordRoleId: "444444444444444444" };
    const links = [
      makeLinkedAccount({ playerTag: "#2QG2C08UP" }),
      makeLinkedAccount({ playerTag: "#PYLQ0289" }),
    ];
    const currents = new Map([
      ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", townHall: 18 })],
      ["#PYLQ0289", makePlayerCurrent({ playerTag: "#PYLQ0289", townHall: 19 })],
    ]);
    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [lowerRole, higherRole],
      managedRoleIds: new Set([lowerRole.discordRoleId, higherRole.discordRoleId]),
      member: makeMember(),
      linkedAccounts: links,
      playerCurrentByTag: currents,
      clanMembershipByTag,
      trackedClanScope,
    });
    expect(result.desiredManagedRoleIds).toContain(higherRole.discordRoleId);
    expect(result.desiredManagedRoleIds).not.toContain(lowerRole.discordRoleId);

    // A TH19 rule whose role is not configured in this guild must not suppress the TH18 role.
    const withoutNewRole = service.evaluateMember({
      config: makeConfig(),
      rules: [lowerRole, higherRole],
      managedRoleIds: new Set([lowerRole.discordRoleId]),
      member: makeMember(),
      linkedAccounts: links,
      playerCurrentByTag: currents,
      clanMembershipByTag,
      trackedClanScope,
    });
    expect(withoutNewRole.desiredManagedRoleIds).toContain(lowerRole.discordRoleId);
  });

  it("matches a linked account with leagueName set to Legend III", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#2QG2C08UP" })];
    const playerCurrentByTag = new Map([
      ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", leagueName: "Legend III" })],
    ]);

    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [makeRule("Legend League")],
      managedRoleIds: new Set(["222222222222222222"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(result.desiredManagedRoleIds).toContain("222222222222222222");
    expect(result.matchedRuleIds).toContain("rule-1");
  });

  it("matches case-insensitively and with normalized whitespace", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#2QG2C08UP" })];
    const playerCurrentByTag = new Map([
      ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", leagueName: "  LEGEND   iii  " })],
    ]);

    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [makeRule("legend league")],
      managedRoleIds: new Set(["222222222222222222"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(result.desiredManagedRoleIds).toContain("222222222222222222");
    expect(result.matchedRuleIds).toContain("rule-1");
  });

  it("does not match when the league differs or is missing", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#2QG2C08UP" })];
    const differentLeagueResult = service.evaluateMember({
      config: makeConfig(),
      rules: [makeRule("Titan League")],
      managedRoleIds: new Set(["222222222222222222"]),
      member,
      linkedAccounts,
      playerCurrentByTag: new Map([
        ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", leagueName: "Legend III" })],
      ]),
      clanMembershipByTag,
      trackedClanScope,
    });

    const missingLeagueResult = service.evaluateMember({
      config: makeConfig(),
      rules: [makeRule("Legend League")],
      managedRoleIds: new Set(["222222222222222222"]),
      member,
      linkedAccounts,
      playerCurrentByTag: new Map([
        ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", leagueName: null })],
      ]),
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(differentLeagueResult.desiredManagedRoleIds).not.toContain("222222222222222222");
    expect(differentLeagueResult.matchedRuleIds).not.toContain("rule-1");
    expect(missingLeagueResult.desiredManagedRoleIds).not.toContain("222222222222222222");
    expect(missingLeagueResult.matchedRuleIds).not.toContain("rule-1");
  });

  it("does not grant from stale or uncertain league evidence", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#2QG2C08UP" })];
    const now = new Date("2026-11-20T12:00:00.000Z");
    const evaluate = (current: PlayerCurrentLike) => service.evaluateMember({
      config: makeConfig(),
      rules: [makeRule("Legend League")],
      managedRoleIds: new Set(["222222222222222222"]),
      member,
      linkedAccounts,
      playerCurrentByTag: new Map([["#2QG2C08UP", current]]),
      clanMembershipByTag,
      trackedClanScope,
      now,
    });

    expect(evaluate(makePlayerCurrent({
      playerTag: "#2QG2C08UP",
      leagueName: "Legend League",
      lastFetchedAt: new Date("2026-11-20T00:00:00.000Z"),
    })).desiredManagedRoleIds).not.toContain("222222222222222222");
    expect(evaluate(makePlayerCurrent({
      playerTag: "#2QG2C08UP",
      leagueName: "Legend League",
      leagueObservationUncertain: true,
    })).desiredManagedRoleIds).not.toContain("222222222222222222");
    expect(evaluate(makePlayerCurrent({
      playerTag: "#2QG2C08UP",
      leagueName: "Legend League",
      lastFetchedAt: now,
    })).desiredManagedRoleIds).toContain("222222222222222222");
  });

  it("grants the CWL clan role and family role for eligible linked accounts in tracked CWL clans", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#PYLQ0289" })];
    const playerCurrentByTag = new Map([
      ["#PYLQ0289", makePlayerCurrent({ playerTag: "#PYLQ0289", currentClanTag: "#QGRJ2222" })],
    ]);

    const result = service.evaluateMember({
      config: makeConfig({
        familyRoleId: "333333333333333333",
        cwlClanRoleId: "444444444444444444",
      }),
      rules: [],
      managedRoleIds: new Set(["333333333333333333", "444444444444444444"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(result.desiredManagedRoleIds).toEqual([
      "333333333333333333",
      "444444444444444444",
    ]);
  });

  it("grants the family role for eligible linked accounts in tracked FWA clans", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#PYLQ0289" })];
    const playerCurrentByTag = new Map([
      ["#PYLQ0289", makePlayerCurrent({ playerTag: "#PYLQ0289", currentClanTag: "#QGRJ2222" })],
    ]);
    const fwaTrackedScope = {
      ...trackedClanScope,
      fwaMemberTags: new Set(["#PYLQ0289"]),
      cwlMemberTags: new Set<string>(),
    };

    const result = service.evaluateMember({
      config: makeConfig({
        familyRoleId: "333333333333333333",
        cwlClanRoleId: "444444444444444444",
      }),
      rules: [],
      managedRoleIds: new Set(["333333333333333333", "444444444444444444"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope: fwaTrackedScope,
    });

    expect(result.desiredManagedRoleIds).toEqual(["333333333333333333"]);
  });

  it("matches clan roles from current clan tags as before", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#2QG2C08UP" })];
    const playerCurrentByTag = new Map([
      ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", currentClanTag: "#2QG2C08UP" })],
    ]);

    const result = service.evaluateMember({
      config: makeConfig({
        familyRoleId: "333333333333333333",
        cwlClanRoleId: "444444444444444444",
      }),
      rules: [
        {
          id: "rule-1",
          guildId: "111111111111111111",
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: "555555555555555555",
          priority: 100,
          enabled: true,
          createdAt: new Date("2026-04-01T00:00:00.000Z"),
          updatedAt: new Date("2026-04-01T00:00:00.000Z"),
        },
      ],
      managedRoleIds: new Set(["333333333333333333", "444444444444444444", "555555555555555555"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(result.desiredManagedRoleIds).toContain("555555555555555555");
    expect(result.matchedRuleIds).toContain("rule-1");
  });

  it("prefers fresh current-clan tags over stale clan membership when requested", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#2QG2C08UP" })];
    const playerCurrentByTag = new Map([
      ["#2QG2C08UP", makePlayerCurrent({ playerTag: "#2QG2C08UP", currentClanTag: "#QGRJ2222" })],
    ]);
    const staleClanMembershipByTag: AutoRoleClanMembershipIndex = new Map([
      ["#2QG2C08UP", { source: "FWA", playerTags: new Set(["#2QG2C08UP"]) }],
    ]);

    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [
        {
          id: "rule-1",
          guildId: "111111111111111111",
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: "555555555555555555",
          priority: 100,
          enabled: true,
          createdAt: new Date("2026-04-01T00:00:00.000Z"),
          updatedAt: new Date("2026-04-01T00:00:00.000Z"),
        },
      ],
      managedRoleIds: new Set(["555555555555555555"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag: staleClanMembershipByTag,
      trackedClanScope,
      preferCurrentClanTagForClanRules: true,
    });

    expect(result.desiredManagedRoleIds).not.toContain("555555555555555555");
    expect(result.matchedRuleIds).not.toContain("rule-1");
  });

  it("does not grant tracked-clan roles to untrusted or revoked links when trusted links are disabled", () => {
    const member = makeMember();
    const untrustedLink = makeLinkedAccount({ playerTag: "#PYLQ0289", verified: false });
    const revokedLink = {
      ...makeLinkedAccount({ playerTag: "#QGRJ2222" }),
      verificationStatus: "REVOKED" as const,
      verificationMethod: null,
      verifiedAt: null,
    };
    const playerCurrentByTag = new Map([
      ["#PYLQ0289", makePlayerCurrent({ playerTag: "#PYLQ0289", currentClanTag: "#PYLQ0289" })],
      ["#QGRJ2222", makePlayerCurrent({ playerTag: "#QGRJ2222", currentClanTag: "#PYLQ0289" })],
    ]);

    const result = service.evaluateMember({
      config: makeConfig({
        trustedLinksAllowed: false,
        verifiedOnlyMode: true,
        familyRoleId: "333333333333333333",
        cwlClanRoleId: "444444444444444444",
      }),
      rules: [],
      managedRoleIds: new Set(["333333333333333333", "444444444444444444"]),
      member,
      linkedAccounts: [untrustedLink, revokedLink as PlayerLinkWithTrust],
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(result.desiredManagedRoleIds).toEqual([]);
  });

  it("does not grant family or CWL clan roles when the linked account is in neither tracked scope", () => {
    const member = makeMember();
    const linkedAccounts = [makeLinkedAccount({ playerTag: "#QGRJ2222" })];
    const playerCurrentByTag = new Map([
      ["#QGRJ2222", makePlayerCurrent({ playerTag: "#QGRJ2222", currentClanTag: "#QGRJ2222" })],
    ]);

    const result = service.evaluateMember({
      config: makeConfig({
        familyRoleId: "333333333333333333",
        cwlClanRoleId: "444444444444444444",
      }),
      rules: [],
      managedRoleIds: new Set(["333333333333333333", "444444444444444444"]),
      member,
      linkedAccounts,
      playerCurrentByTag,
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(result.desiredManagedRoleIds).toEqual([]);
  });

  it("grants a tracked-clan lead role when the linked account is leader or coLeader in that clan", () => {
    const member = makeMember();
    const leadRoleId = "555555555555555555";
    const trackedClans = [{ tag: "#2QG2C08UP", leadRoleId }];

    const leaderResult = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([leadRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#2QG2C08UP" })],
      playerCurrentByTag: new Map([
        [
          "#2QG2C08UP",
          makePlayerCurrent({
            playerTag: "#2QG2C08UP",
            currentClanTag: "#2QG2C08UP",
            role: "leader",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
      trackedClans,
    });

    const coLeaderResult = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([leadRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#2QG2C08UP" })],
      playerCurrentByTag: new Map([
        [
          "#2QG2C08UP",
          makePlayerCurrent({
            playerTag: "#2QG2C08UP",
            currentClanTag: "#2QG2C08UP",
            role: "coLeader",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
      trackedClans,
    });

    expect(leaderResult.desiredManagedRoleIds).toContain(leadRoleId);
    expect(coLeaderResult.desiredManagedRoleIds).toContain(leadRoleId);
  });

  it("does not grant a tracked-clan lead role when the linked account is only a member or elder", () => {
    const member = makeMember();
    const leadRoleId = "555555555555555555";
    const trackedClans = [{ tag: "#2QG2C08UP", leadRoleId }];

    const memberResult = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([leadRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#2QG2C08UP" })],
      playerCurrentByTag: new Map([
        [
          "#2QG2C08UP",
          makePlayerCurrent({
            playerTag: "#2QG2C08UP",
            currentClanTag: "#2QG2C08UP",
            role: "member",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
      trackedClans,
    });

    const elderResult = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([leadRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#2QG2C08UP" })],
      playerCurrentByTag: new Map([
        [
          "#2QG2C08UP",
          makePlayerCurrent({
            playerTag: "#2QG2C08UP",
            currentClanTag: "#2QG2C08UP",
            role: "elder",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
      trackedClans,
    });

    expect(memberResult.desiredManagedRoleIds).not.toContain(leadRoleId);
    expect(elderResult.desiredManagedRoleIds).not.toContain(leadRoleId);
  });

  it("does not use stale PlayerCurrent for configured tracked-clan roles when live membership is authoritative", () => {
    const member = makeMember();
    const clanRoleId = "666666666666666666";
    const leadRoleId = "777777777777777777";
    const trackedClans = [{ tag: "#2QG2C08UP", clanRoleId, leadRoleId }];
    const liveMembership: AutoRoleClanMembershipIndex = new Map([
      ["#2QG2C08UP", { source: "FWA", playerTags: new Set<string>() }],
    ]);
    const staleCurrent = new Map([
      [
        "#2QG2C08UP",
        makePlayerCurrent({
          playerTag: "#2QG2C08UP",
          currentClanTag: "#2QG2C08UP",
          role: "coLeader",
        }),
      ],
    ]);

    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([clanRoleId, leadRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#2QG2C08UP" })],
      playerCurrentByTag: staleCurrent,
      clanMembershipByTag: liveMembership,
      trackedClanScope,
      trackedClans,
      trackedClanMembershipAuthoritative: true,
    });

    expect(result.desiredManagedRoleIds).not.toContain(clanRoleId);
    expect(result.desiredManagedRoleIds).not.toContain(leadRoleId);
  });

  it("retains configured tracked-clan roles for a current qualifying linked account despite another stale account", () => {
    const member = makeMember();
    const leadRoleId = "777777777777777777";
    const trackedClans = [{ tag: "#2QG2C08UP", leadRoleId }];
    const liveMembership: AutoRoleClanMembershipIndex = new Map([
      ["#2QG2C08UP", { source: "FWA", playerTags: new Set(["#QGRJ2222"]) }],
    ]);
    const current = new Map([
      [
        "#2QG2C08UP",
        makePlayerCurrent({
          playerTag: "#2QG2C08UP",
          currentClanTag: "#2QG2C08UP",
          role: "coLeader",
        }),
      ],
      [
        "#QGRJ2222",
        makePlayerCurrent({
          playerTag: "#QGRJ2222",
          currentClanTag: "#2QG2C08UP",
          role: "leader",
        }),
      ],
    ]);

    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([leadRoleId]),
      member,
      linkedAccounts: [
        makeLinkedAccount({ playerTag: "#2QG2C08UP" }),
        makeLinkedAccount({ playerTag: "#QGRJ2222" }),
      ],
      playerCurrentByTag: current,
      clanMembershipByTag: liveMembership,
      trackedClanScope,
      trackedClans,
      trackedClanMembershipAuthoritative: true,
    });

    expect(result.desiredManagedRoleIds).toContain(leadRoleId);
  });

  it("does not grant a tracked-clan lead role for a different tracked clan", () => {
    const member = makeMember();
    const leadRoleId = "555555555555555555";
    const trackedClans = [{ tag: "#2QG2C08UP", leadRoleId }];

    const result = service.evaluateMember({
      config: makeConfig(),
      rules: [],
      managedRoleIds: new Set([leadRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#QGRJ2222" })],
      playerCurrentByTag: new Map([
        [
          "#QGRJ2222",
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            currentClanTag: "#QGRJ2222",
            role: "leader",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
      trackedClans,
    });

    expect(result.desiredManagedRoleIds).not.toContain(leadRoleId);
    expect(result.matchedRuleIds).not.toContain("rule-1");
  });

  it("grants the leader clan role only when the linked account is in a tracked FWA clan", () => {
    const member = makeMember();
    const rule = makeRule("leader", AutoRoleRuleType.CLAN_ROLE);
    const trackedClanResult = service.evaluateMember({
      config: makeConfig(),
      rules: [rule],
      managedRoleIds: new Set([rule.discordRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#2QG2C08UP" })],
      playerCurrentByTag: new Map([
        [
          "#2QG2C08UP",
          makePlayerCurrent({
            playerTag: "#2QG2C08UP",
            currentClanTag: "#2QG2C08UP",
            role: "leader",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(trackedClanResult.desiredManagedRoleIds).toContain(rule.discordRoleId);
    expect(trackedClanResult.matchedRuleIds).toContain(rule.id);
  });

  it("does not grant the leader clan role for a linked account in a tracked clan that is not FWA", () => {
    const member = makeMember();
    const rule = makeRule("leader", AutoRoleRuleType.CLAN_ROLE);
    const cwlTrackedButNotFwaResult = service.evaluateMember({
      config: makeConfig(),
      rules: [rule],
      managedRoleIds: new Set([rule.discordRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#PYLQ0289" })],
      playerCurrentByTag: new Map([
        [
          "#PYLQ0289",
          makePlayerCurrent({
            playerTag: "#PYLQ0289",
            currentClanTag: "#PYLQ0289",
            role: "leader",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(cwlTrackedButNotFwaResult.desiredManagedRoleIds).not.toContain(rule.discordRoleId);
    expect(cwlTrackedButNotFwaResult.matchedRuleIds).not.toContain(rule.id);
  });

  it("does not grant the leader clan role for a linked account in an untracked clan", () => {
    const member = makeMember();
    const rule = makeRule("leader", AutoRoleRuleType.CLAN_ROLE);
    const untrackedClanResult = service.evaluateMember({
      config: makeConfig(),
      rules: [rule],
      managedRoleIds: new Set([rule.discordRoleId]),
      member,
      linkedAccounts: [makeLinkedAccount({ playerTag: "#QGRJ2222" })],
      playerCurrentByTag: new Map([
        [
          "#QGRJ2222",
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            currentClanTag: "#QGRJ2222",
            role: "leader",
          }),
        ],
      ]),
      clanMembershipByTag,
      trackedClanScope,
    });

    expect(untrackedClanResult.desiredManagedRoleIds).not.toContain(rule.discordRoleId);
    expect(untrackedClanResult.matchedRuleIds).not.toContain(rule.id);
  });
});

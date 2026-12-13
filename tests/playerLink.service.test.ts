import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  playerLink: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import {
  createPlayerLink,
  createPlayerLinkFromEmbed,
  deletePlayerLink,
  backfillMissingDiscordUsernamesForClanMembers,
  getPlayerLinkTrustTier,
  getPlayerLinksForDiscordUserWithTrust,
  listCurrentWeightsForClanMembers,
  listPlayerLinksForClanMembers,
  listPlayerLinksForDiscordUser,
  markPlayerLinkVerified,
  revokePlayerLinkVerification,
  isPlayerLinkTrustedForAutorole,
  isPlayerLinkVerifiedForAutorole,
  sanitizeDiscordUsernameForPersistence,
  normalizePersistedDiscordUsername,
  normalizePersistedPlayerName,
} from "../src/services/PlayerLinkService";
import { onPlayerLinkChanged } from "../src/services/playerLinkChangeNotifier";

describe("PlayerLinkService link identity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.playerLink.findUnique.mockReset();
    prismaMock.playerLink.create.mockReset();
    prismaMock.playerLink.update.mockReset();
    prismaMock.playerLink.delete.mockReset();
    prismaMock.playerLink.deleteMany.mockReset();
    prismaMock.playerLink.findMany.mockReset();
    prismaMock.playerLink.updateMany.mockReset();
    prismaMock.fwaClanMemberCurrent.findMany.mockReset();
  });

  it("normalizes persisted discord username text deterministically", () => {
    expect(normalizePersistedDiscordUsername("  a   b  ")).toBe("a b");
    expect(normalizePersistedDiscordUsername("\n\t")).toBeNull();
    expect(normalizePersistedDiscordUsername(null)).toBeNull();
    expect(sanitizeDiscordUsernameForPersistence("\n\t")).toBe("unknown");
  });

  it("normalizes persisted player name text deterministically", () => {
    expect(normalizePersistedPlayerName("  a   b  ")).toBe("a b");
    expect(normalizePersistedPlayerName("\n\t")).toBeNull();
    expect(normalizePersistedPlayerName(null)).toBeNull();
  });

  it("deletes an owner's link with an owner and version conditional", async () => {
    const observedAt = new Date("2026-12-12T00:00:00.000Z");
    prismaMock.playerLink.findUnique.mockResolvedValue({
      discordUserId: "111111111111111111",
      updatedAt: observedAt,
    });
    prismaMock.playerLink.deleteMany.mockResolvedValue({ count: 1 });

    const result = await deletePlayerLink({
      playerTag: "#PYLQ0289",
      requestingDiscordUserId: "111111111111111111",
      allowAdminDelete: false,
    });

    expect(prismaMock.playerLink.deleteMany).toHaveBeenCalledWith({
      where: { playerTag: "#PYLQ0289", discordUserId: "111111111111111111", updatedAt: observedAt },
    });
    expect(prismaMock.playerLink.delete).not.toHaveBeenCalled();
    expect(result.outcome).toBe("deleted");
  });

  it("does not delete or notify after a concurrent ownership transfer", async () => {
    const observedAt = new Date("2026-12-12T00:00:00.000Z");
    const transferredAt = new Date("2026-12-13T00:00:00.000Z");
    const currentRow = { discordUserId: "111111111111111111", updatedAt: observedAt };
    prismaMock.playerLink.findUnique.mockResolvedValue(currentRow);
    prismaMock.playerLink.deleteMany.mockImplementation(async ({ where }: any) => {
      // Model another verified transfer committing after authorization read but before the delete.
      currentRow.discordUserId = "222222222222222222";
      currentRow.updatedAt = transferredAt;
      return currentRow.discordUserId === where.discordUserId && currentRow.updatedAt.getTime() === where.updatedAt.getTime()
        ? { count: 1 }
        : { count: 0 };
    });
    let notified = false;
    const unsubscribe = onPlayerLinkChanged(() => { notified = true; });

    const result = await deletePlayerLink({
      playerTag: "#PYLQ0289",
      requestingDiscordUserId: "111111111111111111",
      allowAdminDelete: false,
    });
    unsubscribe();

    expect(result).toMatchObject({ outcome: "concurrent_change", playerTag: "#PYLQ0289" });
    expect(currentRow.discordUserId).toBe("222222222222222222");
    expect(notified).toBe(false);
  });

  it("returns user-scoped links with linkedName from persisted playerName", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        playerName: "  Alpha One  ",
        createdAt: new Date("2026-03-15T09:07:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        playerName: " ",
        createdAt: new Date("2026-03-15T09:08:00.000Z"),
      },
    ]);

    const links = await listPlayerLinksForDiscordUser({
      discordUserId: "111111111111111111",
    });

    expect(prismaMock.playerLink.findMany).toHaveBeenCalledWith({
      where: { discordUserId: "111111111111111111" },
      orderBy: [{ createdAt: "asc" }, { playerTag: "asc" }],
      select: {
        playerTag: true,
        discordUserId: true,
        discordUsername: true,
        playerName: true,
        linkSource: true,
        verificationStatus: true,
        verificationMethod: true,
        verifiedAt: true,
        verifiedByDiscordUserId: true,
        lastVerifiedAt: true,
        verificationFailureReason: true,
        importBatchKey: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    expect(links).toEqual([
      {
        playerTag: "#PYLQ0289",
        linkedAt: new Date("2026-03-15T09:07:00.000Z"),
        linkedName: "Alpha One",
      },
      {
        playerTag: "#QGRJ2222",
        linkedAt: new Date("2026-03-15T09:08:00.000Z"),
        linkedName: null,
      },
    ]);
  });

  it("returns clan-scoped links with persisted discordUsername", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        discordUserId: "111111111111111111",
        discordUsername: "  Persisted User  ",
        createdAt: new Date("2026-03-15T09:07:00.000Z"),
      },
    ]);

    const links = await listPlayerLinksForClanMembers({
      memberTagsInOrder: ["#PYLQ0289"],
    });

    expect(links).toEqual([
      {
        playerTag: "#PYLQ0289",
        discordUserId: "111111111111111111",
        discordUsername: "Persisted User",
        linkedAt: new Date("2026-03-15T09:07:00.000Z"),
      },
    ]);
  });

  it("backfills only empty discordUsername rows and does not overwrite existing values", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        discordUserId: "111111111111111111",
        discordUsername: null,
      },
      {
        playerTag: "#QGRJ2222",
        discordUserId: "111111111111111111",
        discordUsername: "",
      },
      {
        playerTag: "#G2RC8899",
        discordUserId: "222222222222222222",
        discordUsername: null,
      },
    ]);
    prismaMock.playerLink.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });

    const resolveDiscordUsername = vi.fn(async (discordUserId: string) => {
      if (discordUserId === "111111111111111111") return "  PersistedOne  ";
      return null;
    });

    const result = await backfillMissingDiscordUsernamesForClanMembers({
      memberTagsInOrder: ["#PYLQ0289", "#QGRJ2222", "#G2RC8899"],
      resolveDiscordUsername,
    });

    expect(prismaMock.playerLink.findMany).toHaveBeenCalledWith({
      where: {
        playerTag: { in: ["#PYLQ0289", "#QGRJ2222", "#G2RC8899"] },
        discordUserId: { not: null },
        OR: [{ discordUsername: null }, { discordUsername: "" }],
      },
      select: {
        playerTag: true,
        discordUserId: true,
        discordUsername: true,
      },
    });

    expect(resolveDiscordUsername).toHaveBeenCalledTimes(2);
    expect(prismaMock.playerLink.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.playerLink.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        playerTag: "#PYLQ0289",
        OR: [{ discordUsername: null }, { discordUsername: "" }],
      },
      data: {
        discordUsername: "PersistedOne",
      },
    });
    expect(prismaMock.playerLink.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        playerTag: "#QGRJ2222",
        OR: [{ discordUsername: null }, { discordUsername: "" }],
      },
      data: {
        discordUsername: "PersistedOne",
      },
    });

    expect(result).toEqual({
      candidateLinks: 3,
      uniqueUsers: 2,
      resolvedUsers: 1,
      updatedLinks: 2,
    });
  });

  it("creates player link from embed flow with sanitized username", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue(null);
    prismaMock.playerLink.create.mockResolvedValue({});

    const result = await createPlayerLinkFromEmbed({
      playerTag: "pyl0289",
      submittingDiscordUserId: "111111111111111111",
      submittingDiscordUsername: "  test   user  ",
    });

    expect(prismaMock.playerLink.create).toHaveBeenCalledWith({
      data: {
        playerTag: "#PYL0289",
        discordUserId: "111111111111111111",
        discordUsername: "test user",
        linkSource: "EMBED_SELF_SERVICE",
        verificationStatus: "UNVERIFIED",
        verificationMethod: null,
        verifiedAt: null,
        verifiedByDiscordUserId: null,
        lastVerifiedAt: null,
        verificationFailureReason: null,
        importBatchKey: null,
      },
    });
    expect(result).toEqual({
      outcome: "created",
      playerTag: "#PYL0289",
      discordUserId: "111111111111111111",
    });
  });

  it("maps uniqueness races to deterministic already_linked outcome", async () => {
    prismaMock.playerLink.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ discordUserId: "222222222222222222" });
    prismaMock.playerLink.create.mockRejectedValue({ code: "P2002" });

    const result = await createPlayerLinkFromEmbed({
      playerTag: "#PYL0289",
      submittingDiscordUserId: "111111111111111111",
      submittingDiscordUsername: "test user",
    });

    expect(result).toEqual({
      outcome: "already_linked",
      playerTag: "#PYL0289",
      discordUserId: "111111111111111111",
      existingDiscordUserId: "222222222222222222",
    });
  });

  it("maps self-link create races to deterministic conflict outcomes", async () => {
    prismaMock.playerLink.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ discordUserId: "222222222222222222" });
    prismaMock.playerLink.create.mockRejectedValue({ code: "P2002" });

    const result = await createPlayerLink({
      playerTag: "#PYLQ0289",
      targetDiscordUserId: "111111111111111111",
      selfService: true,
    });

    expect(result).toEqual({
      outcome: "already_linked_to_other_user",
      playerTag: "#PYLQ0289",
      discordUserId: "111111111111111111",
      existingDiscordUserId: "222222222222222222",
    });
  });

  it("returns current clan member weights by player tag in deterministic order", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#QGRJ2222",
        weight: 98000,
        sourceSyncedAt: new Date("2026-03-21T11:00:00.000Z"),
      },
      {
        playerTag: "#PYLQ0289",
        weight: 145000,
        sourceSyncedAt: new Date("2026-03-20T10:00:00.000Z"),
      },
    ]);

    const weights = await listCurrentWeightsForClanMembers({
      memberTagsInOrder: ["#PYLQ0289", "#QGRJ2222"],
    });

    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledWith({
      where: { playerTag: { in: ["#PYLQ0289", "#QGRJ2222"] } },
      select: { playerTag: true, weight: true, sourceSyncedAt: true },
    });
    expect(Array.from(weights.entries())).toEqual([
      ["#PYLQ0289", 145000],
      ["#QGRJ2222", 98000],
    ]);
  });

  it("keeps the latest weight per player tag when duplicate rows exist", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        weight: 144000,
        sourceSyncedAt: new Date("2026-03-20T09:00:00.000Z"),
      },
      {
        playerTag: "#PYLQ0289",
        weight: 145000,
        sourceSyncedAt: new Date("2026-03-20T11:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        weight: null,
        sourceSyncedAt: new Date("2026-03-20T11:00:00.000Z"),
      },
    ]);

    const weights = await listCurrentWeightsForClanMembers({
      memberTagsInOrder: ["#PYLQ0289", "#QGRJ2222"],
    });

    expect(Array.from(weights.entries())).toEqual([["#PYLQ0289", 145000]]);
  });

  it("returns trust tiers and autorole trust helpers for persisted links", async () => {
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        discordUserId: "111111111111111111",
        discordUsername: "discord-user",
        playerName: "Player One",
        linkSource: "ADMIN_CREATE",
        verificationStatus: "UNVERIFIED",
        verificationMethod: null,
        verifiedAt: null,
        verifiedByDiscordUserId: null,
        lastVerifiedAt: null,
        verificationFailureReason: null,
        importBatchKey: null,
        createdAt: new Date("2026-03-20T10:00:00.000Z"),
        updatedAt: new Date("2026-03-20T10:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        discordUserId: "111111111111111111",
        discordUsername: "discord-user",
        playerName: "Player Two",
        linkSource: "SELF_SERVICE",
        verificationStatus: "VERIFIED",
        verificationMethod: "PLAYER_API_TOKEN",
        verifiedAt: new Date("2026-03-21T10:00:00.000Z"),
        verifiedByDiscordUserId: "111111111111111111",
        lastVerifiedAt: new Date("2026-03-21T10:00:00.000Z"),
        verificationFailureReason: null,
        importBatchKey: null,
        createdAt: new Date("2026-03-20T11:00:00.000Z"),
        updatedAt: new Date("2026-03-21T10:00:00.000Z"),
      },
    ]);

    const links = await getPlayerLinksForDiscordUserWithTrust({
      discordUserId: "111111111111111111",
    });

    expect(links).toHaveLength(2);
    expect(getPlayerLinkTrustTier(links[0])).toBe("trusted");
    expect(isPlayerLinkTrustedForAutorole(links[0])).toBe(true);
    expect(isPlayerLinkVerifiedForAutorole(links[0])).toBe(false);
    expect(getPlayerLinkTrustTier(links[1])).toBe("verified");
    expect(isPlayerLinkTrustedForAutorole(links[1])).toBe(true);
    expect(isPlayerLinkVerifiedForAutorole(links[1])).toBe(true);
  });

  it("marks and revokes verification state without changing ownership", async () => {
    prismaMock.playerLink.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.playerLink.updateMany.mockResolvedValueOnce({ count: 1 });

    await expect(
      markPlayerLinkVerified({
        playerTag: "#PYLQ0289",
        verifiedByDiscordUserId: "111111111111111111",
        verificationMethod: "PLAYER_API_TOKEN",
      }),
    ).resolves.toBe(true);

    expect(prismaMock.playerLink.updateMany).toHaveBeenNthCalledWith(1, {
      where: { playerTag: "#PYLQ0289" },
      data: {
        verificationStatus: "VERIFIED",
        verificationMethod: "PLAYER_API_TOKEN",
        verifiedAt: expect.any(Date),
        verifiedByDiscordUserId: "111111111111111111",
        lastVerifiedAt: expect.any(Date),
        verificationFailureReason: null,
      },
    });

    await expect(
      revokePlayerLinkVerification({
        playerTag: "#PYLQ0289",
      }),
    ).resolves.toBe(true);

    expect(prismaMock.playerLink.updateMany).toHaveBeenNthCalledWith(2, {
      where: { playerTag: "#PYLQ0289" },
      data: {
        verificationStatus: "REVOKED",
        verificationMethod: null,
        verifiedAt: null,
        verifiedByDiscordUserId: null,
        verificationFailureReason: null,
      },
    });
  });
});

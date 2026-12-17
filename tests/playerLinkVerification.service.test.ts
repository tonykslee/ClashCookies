import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerLinkVerificationService } from "../src/services/PlayerLinkVerificationService";
import { onPlayerLinkChanged } from "../src/services/playerLinkChangeNotifier";

const prismaMock = vi.hoisted(() => ({
  playerLink: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
  },
}));
const UPDATED_AT = new Date("2026-12-12T00:00:00.000Z");

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

describe("PlayerLinkVerificationService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.playerLink.findUnique.mockReset();
    prismaMock.playerLink.updateMany.mockReset();
    prismaMock.playerLink.create.mockReset();
  });

  it("verifies a self-linked account and atomically refreshes ownership metadata", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue({
      discordUserId: "111111111111111111",
      updatedAt: UPDATED_AT,
    });
    prismaMock.playerLink.updateMany.mockResolvedValue({ count: 1 });
    const cocService = {
      verifyPlayerToken: vi.fn().mockResolvedValue({
        tag: "#PYL0289",
        status: "ok",
      }),
    };

    const service = new PlayerLinkVerificationService(cocService as any);
    const result = await service.verifyPlayerToken({
      playerTag: "#pyl0289",
      discordUserId: "111111111111111111",
      token: "TOKEN-123",
      discordUsername: "player",
    });

    expect(cocService.verifyPlayerToken).toHaveBeenCalledWith(
      "#PYL0289",
      "TOKEN-123",
    );
    expect(prismaMock.playerLink.updateMany).toHaveBeenCalledWith({
      where: { playerTag: "#PYL0289", discordUserId: "111111111111111111", updatedAt: UPDATED_AT },
      data: expect.objectContaining({
        discordUserId: "111111111111111111",
        discordUsername: "player",
        linkSource: "SELF_SERVICE",
        verificationStatus: "VERIFIED",
        verificationMethod: "PLAYER_API_TOKEN",
        verifiedAt: expect.any(Date),
        verifiedByDiscordUserId: "111111111111111111",
        lastVerifiedAt: expect.any(Date),
        verificationFailureReason: null,
        importBatchKey: null,
      }),
    });
    expect(prismaMock.playerLink.updateMany.mock.calls[0][0].where).toEqual({ playerTag: "#PYL0289", discordUserId: "111111111111111111", updatedAt: UPDATED_AT });
    expect(result).toEqual({
      outcome: "verified",
      playerTag: "#PYL0289",
      discordUserId: "111111111111111111",
    });
  });

  it("creates a verified link after successful token validation", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue(null);
    prismaMock.playerLink.create.mockResolvedValue({});
    const cocService = { verifyPlayerToken: vi.fn().mockResolvedValue({ tag: "#PYL0289", status: "ok" }) };
    const result = await new PlayerLinkVerificationService(cocService as any).verifyPlayerToken({
      playerTag: "#PYL0289", discordUserId: "111111111111111111", token: "TOKEN-123",
    });
    expect(prismaMock.playerLink.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      playerTag: "#PYL0289", discordUserId: "111111111111111111", linkSource: "SELF_SERVICE",
      verificationStatus: "VERIFIED", verificationMethod: "PLAYER_API_TOKEN",
    }) });
    expect(result.outcome).toBe("verified");
  });

  it("transfers even a previously verified link only after token validation", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue({ discordUserId: "222222222222222222", verificationStatus: "VERIFIED", verificationMethod: "PLAYER_API_TOKEN", updatedAt: UPDATED_AT });
    prismaMock.playerLink.updateMany.mockResolvedValue({ count: 1 });
    const cocService = { verifyPlayerToken: vi.fn().mockResolvedValue({ tag: "#PYL0289", status: "ok" }) };
    let notified: unknown;
    const unsubscribe = onPlayerLinkChanged((change) => { notified = change; });
    const result = await new PlayerLinkVerificationService(cocService as any).verifyPlayerToken({
      playerTag: "#PYL0289", discordUserId: "111111111111111111", token: "TOKEN-123",
    });
    unsubscribe();
    expect(prismaMock.playerLink.updateMany.mock.calls[0][0].where).toEqual({ playerTag: "#PYL0289", discordUserId: "222222222222222222", updatedAt: UPDATED_AT });
    expect(prismaMock.playerLink.updateMany.mock.calls[0][0].data).toMatchObject({ discordUserId: "111111111111111111", verificationStatus: "VERIFIED" });
    expect(result.outcome).toBe("verified");
    expect(notified).toEqual({ discordUserIds: ["222222222222222222", "111111111111111111"], playerTags: ["#PYL0289"] });
  });

  it("leaves existing links unchanged when token validation fails or returns a mismatched tag", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue({
      discordUserId: "111111111111111111",
    });
    const cocService = {
      verifyPlayerToken: vi.fn().mockResolvedValue(null),
    };

    const service = new PlayerLinkVerificationService(cocService as any);
    const result = await service.verifyPlayerToken({
      playerTag: "#pyl0289",
      discordUserId: "111111111111111111",
      token: "TOKEN-123",
    });

    expect(prismaMock.playerLink.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.playerLink.create).not.toHaveBeenCalled();
    expect(result).toEqual({
      outcome: "invalid_token",
      playerTag: "#PYL0289",
      discordUserId: "111111111111111111",
    });
    cocService.verifyPlayerToken.mockResolvedValue({ tag: "#OTHER", status: "ok" });
    const mismatch = await service.verifyPlayerToken({ playerTag: "#PYL0289", discordUserId: "111111111111111111", token: "TOKEN-123" });
    expect(mismatch.outcome).toBe("invalid_token");
    expect(prismaMock.playerLink.updateMany).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", "error", "pending", "OK", "unknown"])(
    "rejects a matching-tag response with missing or non-ok status %s without writes or notifications",
    async (status) => {
      prismaMock.playerLink.findUnique.mockResolvedValue({
        discordUserId: "222222222222222222",
        updatedAt: UPDATED_AT,
      });
      const cocService = {
        verifyPlayerToken: vi.fn().mockResolvedValue({ tag: "#PYL0289", status }),
      };
      const notified: unknown[] = [];
      const unsubscribe = onPlayerLinkChanged((change) => notified.push(change));
      const result = await new PlayerLinkVerificationService(cocService as any).verifyPlayerToken({
        playerTag: "#PYL0289", discordUserId: "111111111111111111", token: "TOKEN-123",
      });
      unsubscribe();

      expect(result.outcome).toBe("invalid_token");
      expect(prismaMock.playerLink.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.playerLink.create).not.toHaveBeenCalled();
      expect(notified).toEqual([]);
    },
  );

  it("leaves existing links unchanged when the CoC API fails", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue({ discordUserId: "222222222222222222", updatedAt: UPDATED_AT });
    const cocService = { verifyPlayerToken: vi.fn().mockRejectedValue(new Error("upstream unavailable")) };
    const result = await new PlayerLinkVerificationService(cocService as any).verifyPlayerToken({
      playerTag: "#PYL0289", discordUserId: "111111111111111111", token: "TOKEN-123",
    });
    expect(result.outcome).toBe("service_error");
    expect(prismaMock.playerLink.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.playerLink.create).not.toHaveBeenCalled();
  });

  it("fails safely when another verified transfer wins the compare-and-set", async () => {
    prismaMock.playerLink.findUnique.mockResolvedValue({
      discordUserId: "222222222222222222",
      updatedAt: UPDATED_AT,
    });
    const cocService = {
      verifyPlayerToken: vi.fn().mockResolvedValue({ tag: "#PYL0289", status: "ok" }),
    };
    prismaMock.playerLink.updateMany.mockResolvedValue({ count: 0 });

    const service = new PlayerLinkVerificationService(cocService as any);
    const result = await service.verifyPlayerToken({
      playerTag: "#pyl0289",
      discordUserId: "111111111111111111",
      token: "TOKEN-123",
    });

    expect(cocService.verifyPlayerToken).toHaveBeenCalled();
    expect(result).toEqual({
      outcome: "concurrent_change",
      playerTag: "#PYL0289",
      discordUserId: "111111111111111111",
    });
  });
});


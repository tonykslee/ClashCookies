import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";

const txMock = vi.hoisted(() => ({
  duskIdentity: { create: vi.fn() },
  duskIdentityBinding: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  duskIdentityErasure: { findUnique: vi.fn() },
  duskWallet: {
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  duskLedgerEntry: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    findMany: vi.fn(),
  },
  duskLedgerSourceEvent: {
    create: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  duskLedgerSourceEventClaim: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  duskLedgerReversalRequest: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    findMany: vi.fn(),
  },
  duskLedgerReversalResolution: {
    create: vi.fn(),
  },
  repWorkActivityEvent: {
    findUnique: vi.fn(),
  },
}));

const prismaMock = vi.hoisted(() => ({
  duskIdentity: { create: vi.fn() },
  duskIdentityBinding: { findUnique: vi.fn(), create: vi.fn() },
  duskIdentityErasure: { findUnique: vi.fn() },
  duskWallet: {
    create: vi.fn(),
    findUnique: vi.fn(),
  },
  duskLedgerEntry: {
    aggregate: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
  },
  duskLedgerSourceEvent: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  duskLedgerSourceEventClaim: {
    findFirst: vi.fn(),
  },
  duskLedgerReversalRequest: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  repWorkActivityEvent: {
    findUnique: vi.fn(),
  },
  $transaction: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  DuskLedgerAmbiguousOutcomeError,
  DuskInsufficientBalanceError,
  DuskLedgerAlreadyReversedError,
  DuskLedgerEventAlreadyClaimedError,
  DuskLedgerIdempotencyConflictError,
  DuskLedgerService,
  DuskLedgerValidationError,
} from "../src/services/DuskLedgerService";
import { DuskReversalResolutionType, Prisma } from "@prisma/client";

const baseInput = {
  guildId: "guild-1",
  discordUserId: "discord-1",
  sourceEventType: "test",
  sourceEventId: "event-1",
  idempotencyKey: "request-1",
  policyVersion: null,
  actorDiscordUserId: null,
  reason: "focused test",
};

const TEST_IDENTITIES: Record<string, string> = {
  "discord-1": "11111111-1111-4111-8111-111111111111",
  "admin-1": "22222222-2222-4222-8222-222222222222",
  "admin-2": "33333333-3333-4333-8333-333333333333",
  "actor-1": "44444444-4444-4444-8444-444444444444",
  "actor-2": "55555555-5555-4555-8555-555555555555",
  "discord-2": "66666666-6666-4666-8666-666666666666",
  "discord-race": "77777777-7777-4777-8777-777777777777",
  "member-1": "99999999-9999-4999-8999-999999999999",
};
const testIdentityFor = (principalId: string) => TEST_IDENTITIES[principalId] ?? "88888888-8888-4888-8888-888888888888";

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    guildId: "guild-1",
    walletId: "wallet-1",
    amount: 10,
    transactionType: "EARNING",
    beneficiaryMode: "SINGLE_RECIPIENT",
    beneficiaryIdentityId: null,
    sourceEventType: "test",
    sourceEventId: "event-1",
    idempotencyKey: "request-1",
    policyVersion: null,
    reason: "focused test",
    actorIdentityId: null,
    reversalOfId: null,
    createdAt: new Date("2026-11-12T20:00:00.000Z"),
    ...overrides,
  };
}

function configureSuccessfulTransaction() {
  prismaMock.$transaction.mockImplementation(async (work: (tx: typeof txMock) => Promise<unknown>) => work(txMock));
  txMock.duskIdentity.create.mockImplementation(async () => ({ id: TEST_IDENTITIES["discord-1"] }));
  txMock.duskIdentityBinding.create.mockImplementation(async ({ data }: { data: { identityId: string } }) => data);
  txMock.duskWallet.update.mockResolvedValue({ walletId: "wallet-1", balance: 10 });
  txMock.duskWallet.updateMany.mockResolvedValue({ count: 1 });
  txMock.duskWallet.findUnique.mockImplementation(async ({ select }: { select?: unknown }) =>
    select ? { balance: 10, walletId: "wallet-1", identityId: TEST_IDENTITIES["discord-1"] } : null,
  );
  txMock.duskLedgerEntry.findUnique.mockResolvedValue(null);
  txMock.duskLedgerEntry.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
    makeEntry(data),
  );
  txMock.duskLedgerSourceEvent.create.mockImplementation(
    async ({ data }: { data: { beneficiaryMode: string } }) => ({
      id: "source-1",
      responsibleGuildId: "guild-1",
      beneficiaryMode: data.beneficiaryMode,
      responsibleGuildId: "guild-1",
    }),
  );
  txMock.duskLedgerSourceEvent.findUnique.mockResolvedValue(null);
  txMock.duskLedgerSourceEventClaim.findFirst.mockResolvedValue(null);
  txMock.duskLedgerSourceEventClaim.create.mockResolvedValue({ id: "claim-1" });
  txMock.duskLedgerReversalRequest.findUnique.mockResolvedValue(null);
  txMock.duskLedgerReversalRequest.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({ id: "pending-1", createdAt: new Date(), ...data }),
  );
}

describe("DuskLedgerService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureSuccessfulTransaction();
    prismaMock.duskIdentityBinding.findUnique.mockImplementation(async ({ where }: any) =>
      Object.prototype.hasOwnProperty.call(TEST_IDENTITIES, where.discordUserId)
        ? { discordUserId: where.discordUserId, identityId: testIdentityFor(where.discordUserId) }
        : null,
    );
    prismaMock.duskIdentityErasure.findUnique.mockResolvedValue(null);
    prismaMock.duskIdentity.create.mockResolvedValue({ id: TEST_IDENTITIES["discord-1"] });
    prismaMock.duskIdentityBinding.create.mockImplementation(async ({ data }: any) => data);
    prismaMock.duskWallet.create.mockImplementation(async ({ data }: { data: { guildId: string; identityId: string } }) => ({
      walletId: "wallet-1",
      guildId: data.guildId,
      identityId: data.identityId,
      balance: 0,
    }));
    prismaMock.duskWallet.findUnique.mockImplementation(async ({ where, select }: any) => {
      if (select?.walletId) return { walletId: "wallet-1", identityId: where.guildId_identityId?.identityId ?? TEST_IDENTITIES["discord-1"] };
      if (select?.identityId) return { identityId: TEST_IDENTITIES["discord-1"] };
      if (select?.balance) return { balance: 0 };
      return null;
    });
    prismaMock.duskLedgerEntry.findUnique.mockResolvedValue(null);
    prismaMock.duskLedgerEntry.findFirst.mockResolvedValue(null);
    prismaMock.duskLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: null } });
    prismaMock.duskLedgerSourceEvent.findUnique.mockResolvedValue(null);
    prismaMock.duskLedgerSourceEvent.findFirst.mockResolvedValue(null);
    prismaMock.duskLedgerSourceEventClaim.findFirst.mockResolvedValue(null);
    prismaMock.duskLedgerReversalRequest.findUnique.mockResolvedValue(null);
    prismaMock.duskLedgerEntry.findMany.mockResolvedValue([]);
    prismaMock.duskLedgerSourceEvent.findMany.mockResolvedValue([]);
    prismaMock.duskLedgerReversalRequest.findMany.mockResolvedValue([]);
    txMock.duskLedgerEntry.findMany.mockResolvedValue([]);
    txMock.duskLedgerSourceEvent.findMany.mockResolvedValue([]);
    txMock.duskLedgerReversalRequest.findMany.mockResolvedValue([]);
    txMock.duskIdentityBinding.findMany.mockResolvedValue([{ discordUserId: "111111111111111", identityId: TEST_IDENTITIES["discord-1"] }]);
    txMock.duskWallet.findMany.mockResolvedValue([{ walletId: "wallet-1", guildId: "guild-1", identityId: TEST_IDENTITIES["discord-1"] }]);
    prismaMock.repWorkActivityEvent.findUnique.mockResolvedValue(null);
  });

  it("reads reconciliation evidence through one repeatable-read transaction, filters claims at snapshotAt, and includes canonical keys", async () => {
    const snapshotAt = new Date("2026-11-14T00:00:00.000Z");
    txMock.duskLedgerSourceEvent.findMany.mockResolvedValue([
      {
        id: "source-1",
        sourceEventType: "rep-work-activity",
        sourceEventId: "event-1",
        beneficiaryMode: "SINGLE_RECIPIENT",
        claims: [],
        _count: { claims: 0 },
      },
    ]);
    txMock.duskLedgerEntry.findMany
      .mockResolvedValueOnce([makeEntry({ idempotencyKey: "dedupe-1" })])
      .mockResolvedValueOnce([]);
    txMock.duskLedgerReversalRequest.findMany.mockResolvedValue([]);

    const result = await new DuskLedgerService().listRewardReconciliationSnapshot({
      sourceEventTypes: ["rep-work-activity", "rep-work"],
      sourceEventIds: ["event-1"],
      idempotencyKeys: ["dedupe-1"],
      walletScopes: [{ guildId: "guild-1", discordUserId: "111111111111111" }],
      snapshotAt,
      limit: 10,
    });

    expect(prismaMock.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    expect(txMock.duskLedgerSourceEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({
        claims: expect.objectContaining({ where: { guildId: { in: ["guild-1"] }, createdAt: { lte: snapshotAt } } }),
        _count: { select: { claims: { where: { guildId: { in: ["guild-1"] }, createdAt: { lte: snapshotAt } } } } },
      }),
    }));
    expect(txMock.duskLedgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          expect.objectContaining({ idempotencyKey: { in: ["dedupe-1"] } }),
          expect.objectContaining({ sourceEventType: { in: ["rep-work-activity", "rep-work"] } }),
        ]),
      }),
    }));
    expect(prismaMock.duskLedgerEntry.findMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ consistency: "REPEATABLE_READ", truncated: false });
  });

  it("creates a zero-balance wallet keyed only by Discord identity", async () => {
    const service = new DuskLedgerService();

    await expect(service.ensureWallet("guild-1", " discord-1 ")).resolves.toEqual({
      walletId: "wallet-1",
      balance: 0,
    });
    expect(prismaMock.duskWallet.create).toHaveBeenCalledWith({
      data: { guildId: "guild-1", identityId: TEST_IDENTITIES["discord-1"] },
    });
    expect(JSON.stringify(prismaMock.duskWallet.create.mock.calls[0])).not.toContain("playerTag");
  });

  it("returns zero lifetime earnings for an uninitialized wallet without creating it", async () => {
    const service = new DuskLedgerService();

    await expect(service.getBalance("guild-1", "discord-uninitialized")).resolves.toBe(0);
    await expect(service.getLifetimeEarned("guild-1", "discord-uninitialized")).resolves.toBe(0);

    expect(prismaMock.duskWallet.create).not.toHaveBeenCalled();
    expect(prismaMock.duskLedgerEntry.aggregate).not.toHaveBeenCalled();
  });

  it("excludes an earning with a pending reversal request from lifetime earned", async () => {
    prismaMock.duskLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    const service = new DuskLedgerService();

    await expect(service.getLifetimeEarned("guild-1", "discord-1")).resolves.toBe(0);
    expect(prismaMock.duskLedgerEntry.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          reversalRequests: {
            none: {
              OR: [
                { resolution: { is: null } },
                { resolution: { is: { resolutionType: DuskReversalResolutionType.APPLIED } } },
              ],
            },
          },
        }),
      }),
    );
  });

  it("keeps a legitimate earning with a declined reversal request in lifetime earned", async () => {
    prismaMock.duskLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 45 } });
    const service = new DuskLedgerService();

    await expect(service.getLifetimeEarned("guild-1", " discord-1 ")).resolves.toBe(45);
    expect(prismaMock.duskLedgerEntry.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          walletId: "wallet-1",
          transactionType: "EARNING",
          reversals: { none: {} },
          reversalRequests: {
            none: {
              OR: [
                { resolution: { is: null } },
                { resolution: { is: { resolutionType: DuskReversalResolutionType.APPLIED } } },
              ],
            },
          },
        }),
      }),
    );
  });

  it("excludes an earning with an applied reversal request from lifetime earned", async () => {
    prismaMock.duskLedgerEntry.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    const service = new DuskLedgerService();

    await expect(service.getLifetimeEarned("guild-1", "discord-1")).resolves.toBe(0);
    expect(prismaMock.duskLedgerEntry.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          reversals: { none: {} },
          reversalRequests: {
            none: {
              OR: [
                { resolution: { is: null } },
                { resolution: { is: { resolutionType: DuskReversalResolutionType.APPLIED } } },
              ],
            },
          },
        }),
      }),
    );
  });

  it("reads a stable bounded history page with a compound cursor", async () => {
    const entries = [
      makeEntry({ id: "entry-2", createdAt: new Date("2026-11-12T21:00:00.000Z") }),
      makeEntry({ id: "entry-1" }),
    ];
    prismaMock.duskLedgerEntry.findMany.mockResolvedValue(entries);
    const service = new DuskLedgerService();

    await expect(
      service.listEntryPage("guild-1", " discord-1 ", {
        id: "entry-3",
        createdAt: new Date("2026-11-12T22:00:00.000Z"),
      }, 1),
    ).resolves.toEqual({
      entries: [entries[0]],
      hasMore: true,
      nextCursor: { id: "entry-2", createdAt: entries[0].createdAt },
    });
    expect(prismaMock.duskLedgerEntry.findMany).toHaveBeenCalledWith({
      where: {
        guildId: "guild-1",
        walletId: "wallet-1",
        OR: [
          { createdAt: { lt: new Date("2026-11-12T22:00:00.000Z") } },
          { createdAt: new Date("2026-11-12T22:00:00.000Z"), id: { lt: "entry-3" } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 2,
    });
  });

  it("recovers a concurrent first-wallet create without surfacing P2002", async () => {
    const wallet = { walletId: "wallet-1", balance: 0 };
    prismaMock.duskWallet.create
      .mockRejectedValueOnce(Object.assign(new Error("wallet unique race"), { code: "P2002" }))
      .mockResolvedValueOnce(wallet);
    prismaMock.duskWallet.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(wallet);
    const service = new DuskLedgerService();

    await expect(Promise.all([service.ensureWallet("guild-1", "discord-race"), service.ensureWallet("guild-1", "discord-race")])).resolves.toEqual([
      wallet,
      wallet,
    ]);
    expect(prismaMock.duskWallet.findUnique).toHaveBeenCalledWith({ where: { guildId_identityId: { guildId: "guild-1", identityId: TEST_IDENTITIES["discord-race"] } } });
  });

  it("reads an existing canonical event after a create race without updating the immutable row", async () => {
    txMock.duskLedgerSourceEvent.create.mockRejectedValue(
      Object.assign(new Error("source event unique race"), { code: "P2002" }),
    );
    txMock.duskLedgerSourceEvent.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "source-race", responsibleGuildId: "guild-1", beneficiaryMode: "MULTI_BENEFICIARY" });
    const service = new DuskLedgerService();

    await expect(
      service.recordEarning({
        ...baseInput,
        beneficiaryMode: "MULTI_BENEFICIARY",
        beneficiaryIdentityId: TEST_IDENTITIES["discord-2"],
        amount: 10,
      }),
    ).resolves.toMatchObject({ outcome: "applied", duplicate: false });
    expect(txMock.duskLedgerSourceEvent.create).toHaveBeenCalledTimes(1);
    expect(txMock.duskLedgerSourceEvent.findUnique).toHaveBeenCalledTimes(2);
  });

  it("rejects a globally deduplicated source event owned by a different guild after a create race", async () => {
    txMock.duskLedgerSourceEvent.create.mockRejectedValue(Object.assign(new Error("source event unique race"), { code: "P2002" }));
    prismaMock.duskLedgerSourceEvent.findUnique.mockResolvedValue({
      id: "source-other-guild",
      responsibleGuildId: "guild-2",
      beneficiaryMode: "MULTI_BENEFICIARY",
    });
    const service = new DuskLedgerService();

    await expect(service.recordEarning({
      ...baseInput,
      beneficiaryMode: "MULTI_BENEFICIARY",
      beneficiaryIdentityId: TEST_IDENTITIES["discord-2"],
      amount: 1,
    })).rejects.toBeInstanceOf(DuskLedgerEventAlreadyClaimedError);
  });

  it("shares one wallet across operations for the same Discord identity", async () => {
    const service = new DuskLedgerService();

    await service.recordEarning({ ...baseInput, amount: 20 });
    await service.spend({
      ...baseInput,
      sourceEventId: "purchase-1",
      idempotencyKey: "purchase-request-1",
      amount: 5,
    });

    expect(txMock.duskWallet.create).not.toHaveBeenCalled();
    expect(prismaMock.duskWallet.create).toHaveBeenCalledTimes(2);
    expect(prismaMock.duskWallet.create.mock.calls.every(([args]) => args.data.guildId === "guild-1" && args.data.identityId === TEST_IDENTITIES["discord-1"])).toBe(true);
    expect(txMock.duskLedgerEntry.create.mock.calls[1][0].data).toEqual(
      expect.objectContaining({ walletId: "wallet-1", guildId: "guild-1", amount: -5, transactionType: "SPEND" }),
    );
  });

  it("keeps balance and ledger creation inside one transaction and propagates failure", async () => {
    txMock.duskLedgerEntry.create.mockRejectedValue(new Error("ledger insert failed"));
    const service = new DuskLedgerService();

    await expect(service.recordEarning({ ...baseInput, amount: 10 })).rejects.toThrow("ledger insert failed");
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(txMock.duskWallet.update).toHaveBeenCalledTimes(1);
  });

  it("marks a correction database timeout as ambiguous without claiming it rolled back", async () => {
    prismaMock.$transaction.mockRejectedValue(Object.assign(new Error("transaction timed out"), { code: "P2028" }));
    const service = new DuskLedgerService();

    await expect(service.recordCorrection({
      ...baseInput,
      amount: -5,
      actorDiscordUserId: "admin-1",
    })).rejects.toMatchObject({
      code: "DUSK_LEDGER_AMBIGUOUS_OUTCOME",
      reference: {
        operation: "correction",
        sourceEventType: "test",
        sourceEventId: "event-1",
        idempotencyKey: "request-1",
      },
    });
    await expect(service.recordCorrection({
      ...baseInput,
      amount: -5,
      actorDiscordUserId: "admin-1",
    })).rejects.toBeInstanceOf(DuskLedgerAmbiguousOutcomeError);
  });

  it("returns an idempotent duplicate without charging twice", async () => {
    const existing = makeEntry();
    txMock.duskLedgerEntry.findUnique.mockResolvedValue(existing);
    txMock.duskWallet.findUnique.mockResolvedValue({ balance: 10 });
    const service = new DuskLedgerService();

    await expect(service.recordEarning({ ...baseInput, amount: 10 })).resolves.toEqual({
      outcome: "applied",
      entry: existing,
      balance: 10,
      duplicate: true,
    });
    expect(txMock.duskWallet.create).not.toHaveBeenCalled();
    expect(txMock.duskWallet.update).not.toHaveBeenCalled();
    expect(txMock.duskLedgerEntry.create).not.toHaveBeenCalled();
  });

  it("rejects reuse of an idempotency key for different accounting data", async () => {
    txMock.duskLedgerEntry.findUnique.mockResolvedValue(makeEntry({ amount: 9 }));
    const service = new DuskLedgerService();

    await expect(service.recordEarning({ ...baseInput, amount: 10 })).rejects.toBeInstanceOf(
      DuskLedgerIdempotencyConflictError,
    );
  });

  it("rejects idempotency-key reuse for a different source event", async () => {
    txMock.duskLedgerEntry.findUnique.mockResolvedValue(makeEntry({ sourceEventId: "different-event" }));
    const service = new DuskLedgerService();

    await expect(service.recordEarning({ ...baseInput, amount: 10 })).rejects.toBeInstanceOf(
      DuskLedgerIdempotencyConflictError,
    );
  });

  it("rejects cross-wallet claims for an authoritative single-recipient event", async () => {
    const existingClaim = { id: "claim-1", walletId: "discord-1" };
    txMock.duskLedgerSourceEventClaim.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingClaim);
    const service = new DuskLedgerService();

    await service.recordEarning({ ...baseInput, amount: 10 });
    await expect(
      service.recordEarning({ ...baseInput, discordUserId: "discord-2", idempotencyKey: "request-2", amount: 10 }),
    ).rejects.toBeInstanceOf(DuskLedgerEventAlreadyClaimedError);
    expect(txMock.duskLedgerEntry.create).toHaveBeenCalledTimes(1);
  });

  it("allows distinct beneficiary claims for a multi-beneficiary event", async () => {
    txMock.duskLedgerSourceEvent.create.mockResolvedValue({
      id: "source-multi",
      responsibleGuildId: "guild-1",
      beneficiaryMode: "MULTI_BENEFICIARY",
    });
    const service = new DuskLedgerService();

    await service.recordEarning({
      ...baseInput,
      discordUserId: "discord-1",
      amount: 10,
      beneficiaryMode: "MULTI_BENEFICIARY",
        beneficiaryIdentityId: TEST_IDENTITIES["discord-2"],
    });
    await expect(
      service.recordEarning({
        ...baseInput,
        discordUserId: "discord-1",
        idempotencyKey: "request-2",
        amount: 10,
        beneficiaryMode: "MULTI_BENEFICIARY",
        beneficiaryIdentityId: TEST_IDENTITIES["admin-2"],
      }),
    ).resolves.toMatchObject({ outcome: "applied", duplicate: false });
    expect(txMock.duskLedgerSourceEventClaim.create).toHaveBeenCalledTimes(2);
  });

  it("rejects policy, actor, and reason conflicts on an idempotent replay", async () => {
    const existing = makeEntry({
      policyVersion: "policy-v1",
      actorIdentityId: TEST_IDENTITIES["actor-1"],
      reason: "original reason",
    });
    txMock.duskLedgerEntry.findUnique.mockResolvedValue(existing);
    const service = new DuskLedgerService();

    for (const change of [
      { policyVersion: "policy-v2" },
      { actorDiscordUserId: "actor-2" },
      { reason: "different reason" },
    ]) {
      await expect(service.recordEarning({ ...baseInput, amount: 10, ...change })).rejects.toBeInstanceOf(
        DuskLedgerIdempotencyConflictError,
      );
    }
  });

  it("retries serialization conflicts and preserves serializable isolation", async () => {
    const firstError = Object.assign(new Error("serialization conflict"), { code: "P2034" });
    prismaMock.$transaction
      .mockRejectedValueOnce(firstError)
      .mockImplementationOnce(async (work: (tx: typeof txMock) => Promise<unknown>) => work(txMock));
    const service = new DuskLedgerService();

    await expect(service.recordEarning({ ...baseInput, amount: 10 })).resolves.toMatchObject({ duplicate: false });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2);
    expect(prismaMock.$transaction.mock.calls[0][1]).toMatchObject({ isolationLevel: "Serializable" });
  });

  it("does not create a spend entry when the conditional debit cannot obtain funds", async () => {
    txMock.duskWallet.updateMany.mockResolvedValue({ count: 0 });
    const service = new DuskLedgerService();

    await expect(service.spend({ ...baseInput, amount: 1 })).rejects.toBeInstanceOf(
      DuskInsufficientBalanceError,
    );
    expect(txMock.duskLedgerEntry.create).not.toHaveBeenCalled();
  });

  it("conditions every debit on the wallet having enough available balance", async () => {
    const service = new DuskLedgerService();

    await service.spend({ ...baseInput, amount: 7 });

    expect(txMock.duskWallet.updateMany).toHaveBeenCalledWith({
      where: { walletId: "wallet-1", guildId: "guild-1", balance: { gte: 7 }, reservedBalance: 0 },
      data: { balance: { decrement: 7 } },
    });
  });

  it("rejects zero, fractional, and sign-invalid amounts", async () => {
    const service = new DuskLedgerService();

    await expect(service.recordEarning({ ...baseInput, amount: 0 })).rejects.toBeInstanceOf(
      DuskLedgerValidationError,
    );
    await expect(service.recordEarning({ ...baseInput, amount: 1.5 })).rejects.toBeInstanceOf(
      DuskLedgerValidationError,
    );
    await expect(service.spend({ ...baseInput, amount: -1 })).rejects.toBeInstanceOf(
      DuskLedgerValidationError,
    );
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("rejects direct personal identifiers from persisted source and reason facts", async () => {
    const service = new DuskLedgerService();
    await expect(service.recordEarning({ ...baseInput, amount: 1, reason: "Contact member@example.com" }))
      .rejects.toBeInstanceOf(DuskLedgerValidationError);
    await expect(service.recordEarning({ ...baseInput, amount: 1, sourceEventId: "123456789012345678" }))
      .rejects.toBeInstanceOf(DuskLedgerValidationError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("makes reversal requests idempotent", async () => {
    const reversal = makeEntry({
      id: "reversal-1",
      amount: -10,
      transactionType: "REVERSAL",
      beneficiaryMode: null,
      actorIdentityId: TEST_IDENTITIES["admin-1"],
      sourceEventId: "reversal-event",
      idempotencyKey: "reversal-request",
      reversalOfId: "entry-1",
    });
    txMock.duskLedgerEntry.findUnique.mockResolvedValue(reversal);
    txMock.duskWallet.findUnique.mockResolvedValue({ balance: 0 });
    const service = new DuskLedgerService();

    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event",
        idempotencyKey: "reversal-request",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-1",
      }),
    ).resolves.toMatchObject({ outcome: "applied", entry: reversal, balance: 0, duplicate: true });
    expect(txMock.duskLedgerEntry.create).not.toHaveBeenCalled();
  });

  it("records a pending auditable reversal when the original balance was spent", async () => {
    const original = makeEntry({ id: "entry-1", amount: 10 });
    txMock.duskLedgerEntry.findUnique.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.id === "entry-1") return original;
      return null;
    });
    txMock.duskWallet.updateMany.mockResolvedValue({ count: 0 });
    txMock.duskWallet.findUnique.mockResolvedValue({ balance: 0 });
    const service = new DuskLedgerService();

    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event",
        idempotencyKey: "reversal-request",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-1",
      }),
    ).resolves.toMatchObject({ outcome: "pending_review", duplicate: false, balance: 0 });
    expect(txMock.duskLedgerReversalRequest.create).toHaveBeenCalledTimes(1);
    expect(txMock.duskLedgerEntry.create).not.toHaveBeenCalled();
  });

  it("returns the same pending reversal for a retry and rejects conflicting replay data", async () => {
    const pending = {
      id: "pending-1",
      guildId: "guild-1",
      walletId: "wallet-1",
      originalEntryId: "entry-1",
      requestedAmount: -10,
      sourceEventType: "test",
      sourceEventId: "reversal-event",
      idempotencyKey: "reversal-request",
      policyVersion: null,
      reason: "focused test",
      actorIdentityId: TEST_IDENTITIES["admin-1"],
      createdAt: new Date(),
    };
    txMock.duskLedgerReversalRequest.findUnique.mockResolvedValue(pending);
    txMock.duskWallet.findUnique.mockResolvedValue({ balance: 0 });
    const service = new DuskLedgerService();

    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event",
        idempotencyKey: "reversal-request",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-1",
      }),
    ).resolves.toMatchObject({ outcome: "pending_review", reversalRequest: pending, duplicate: true });
    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event",
        idempotencyKey: "reversal-request",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-2",
      }),
    ).rejects.toBeInstanceOf(DuskLedgerIdempotencyConflictError);
  });

  it("recovers a concurrent reversal insert deterministically after a unique conflict", async () => {
    const reversal = makeEntry({
      id: "reversal-1",
      amount: -10,
      transactionType: "REVERSAL",
      beneficiaryMode: null,
      sourceEventId: "reversal-event",
      idempotencyKey: "reversal-request",
      actorIdentityId: TEST_IDENTITIES["admin-1"],
      reversalOfId: "entry-1",
    });
    prismaMock.$transaction.mockRejectedValue(Object.assign(new Error("unique conflict"), { code: "P2002" }));
    prismaMock.duskLedgerEntry.findUnique.mockResolvedValue(reversal);
    prismaMock.duskWallet.findUnique.mockResolvedValue({ balance: 0 });
    const service = new DuskLedgerService();

    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event",
        idempotencyKey: "reversal-request",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-1",
      }),
    ).resolves.toMatchObject({ outcome: "applied", entry: reversal, duplicate: true });
  });

  it("rejects ambiguous or already-reversed originals", async () => {
    const service = new DuskLedgerService();
    txMock.duskLedgerEntry.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeEntry({ transactionType: "EARNING" }))
      .mockResolvedValueOnce(makeEntry({ id: "prior-reversal", transactionType: "REVERSAL" }));

    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event",
        idempotencyKey: "reversal-request",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-1",
      }),
    ).rejects.toBeInstanceOf(DuskLedgerAlreadyReversedError);

    txMock.duskLedgerEntry.findUnique.mockReset();
    txMock.duskLedgerEntry.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeEntry({ walletId: "other-discord" }));
    await expect(
      service.reverse({
        ...baseInput,
        sourceEventId: "reversal-event-2",
        idempotencyKey: "reversal-request-2",
        originalEntryId: "entry-1",
        actorDiscordUserId: "admin-1",
      }),
    ).rejects.toBeInstanceOf(DuskLedgerValidationError);
  });

  it("resolves an insufficient-funds review by appending one safe compensating entry", async () => {
    const pending = {
      id: "pending-1",
      guildId: "guild-1",
      walletId: "wallet-1",
      originalEntryId: "entry-1",
      requestedAmount: -10,
      sourceEventType: "incident",
      sourceEventId: "case-1-reversal",
      idempotencyKey: "reversal-request",
      policyVersion: null,
      reason: "failed technical fulfillment",
      actorIdentityId: TEST_IDENTITIES["admin-1"],
      createdAt: new Date(),
      resolution: null,
    };
    const resolution = {
      id: "resolution-1",
      guildId: "guild-1",
      reversalRequestId: "pending-1",
      resolutionEntryId: "reversal-1",
      resolutionType: DuskReversalResolutionType.APPLIED,
      actorIdentityId: TEST_IDENTITIES["admin-2"],
      reason: "funds restored for technical correction",
      createdAt: new Date(),
    };
    txMock.duskLedgerReversalRequest.findUnique.mockResolvedValue(pending);
    txMock.duskLedgerEntry.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    txMock.duskLedgerEntry.create.mockImplementationOnce(async ({ data }: { data: Record<string, unknown> }) =>
      makeEntry({ id: "reversal-1", ...data }),
    );
    txMock.duskLedgerReversalResolution.create.mockResolvedValue(resolution);
    txMock.duskWallet.findUnique.mockResolvedValue({ balance: 0 });
    const service = new DuskLedgerService();

    await expect(
      service.resolvePendingReversal({
        guildId: "guild-1",
        discordUserId: "discord-1",
        reversalRequestId: "pending-1",
        resolutionType: DuskReversalResolutionType.APPLIED,
        reason: resolution.reason,
        actorDiscordUserId: "admin-2",
      }),
    ).resolves.toMatchObject({
      outcome: "resolved",
      duplicate: false,
      resolution,
      entry: expect.objectContaining({ id: "reversal-1", amount: -10, reversalOfId: "entry-1" }),
      balance: 0,
    });
    expect(txMock.duskLedgerEntry.create).toHaveBeenCalledTimes(1);
    expect(txMock.duskLedgerReversalResolution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        reversalRequestId: "pending-1",
        resolutionEntryId: "reversal-1",
        resolutionType: DuskReversalResolutionType.APPLIED,
        actorIdentityId: TEST_IDENTITIES["admin-2"],
      }),
    });
  });

  it("returns the same pending resolution on replay and rejects conflicting review data", async () => {
    const resolution = {
      id: "resolution-1",
      guildId: "guild-1",
      reversalRequestId: "pending-1",
      resolutionEntryId: null,
      resolutionType: DuskReversalResolutionType.DECLINED,
      actorIdentityId: TEST_IDENTITIES["admin-2"],
      reason: "evidence was not sufficient",
      createdAt: new Date(),
    };
    const pending = {
      id: "pending-1",
      guildId: "guild-1",
      walletId: "wallet-1",
      originalEntryId: "entry-1",
      requestedAmount: -10,
      sourceEventType: "incident",
      sourceEventId: "case-1-reversal",
      idempotencyKey: "reversal-request",
      policyVersion: null,
      reason: "failed technical fulfillment",
      actorIdentityId: TEST_IDENTITIES["admin-1"],
      createdAt: new Date(),
      resolution,
    };
    txMock.duskLedgerReversalRequest.findUnique.mockResolvedValue(pending);
    txMock.duskLedgerEntry.findUnique.mockResolvedValue(null);
    txMock.duskWallet.findUnique.mockResolvedValue({ balance: 0 });
    const service = new DuskLedgerService();

    await expect(
      service.resolvePendingReversal({
        guildId: "guild-1",
        discordUserId: "discord-1",
        reversalRequestId: "pending-1",
        resolutionType: DuskReversalResolutionType.DECLINED,
        reason: resolution.reason,
        actorDiscordUserId: "admin-2",
      }),
    ).resolves.toMatchObject({ outcome: "resolved", duplicate: true, resolution });
    expect(txMock.duskLedgerReversalResolution.create).not.toHaveBeenCalled();

    await expect(
      service.resolvePendingReversal({
        guildId: "guild-1",
        discordUserId: "discord-1",
        reversalRequestId: "pending-1",
        resolutionType: DuskReversalResolutionType.APPLIED,
        reason: resolution.reason,
        actorDiscordUserId: "admin-2",
      }),
    ).rejects.toBeInstanceOf(DuskLedgerIdempotencyConflictError);
  });

  it("bounds administrator audit history and reversal reads without writing", async () => {
    const service = new DuskLedgerService();

    await expect(service.listAuditEntryPage("guild-1", "member-1", null, 999)).resolves.toEqual({
      entries: [],
      hasMore: false,
      nextCursor: null,
    });
    await expect(service.listReversalRequests("guild-1", "member-1", 999)).resolves.toEqual([]);

    expect(prismaMock.duskLedgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 51, where: { guildId: "guild-1", walletId: "wallet-1" } }),
    );
    expect(prismaMock.duskLedgerReversalRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100, where: { guildId: "guild-1", walletId: "wallet-1" } }),
    );
    expect(prismaMock.duskWallet.create).not.toHaveBeenCalled();
    expect(prismaMock.duskLedgerEntry.create).not.toHaveBeenCalled();
    expect(prismaMock.duskLedgerReversalRequest.findUnique).not.toHaveBeenCalled();
  });

  it("keeps a source reference UNKNOWN when no canonical event or owner evidence exists", async () => {
    const service = new DuskLedgerService();
    prismaMock.duskLedgerEntry.findFirst.mockResolvedValue({
      id: "entry-1",
      walletId: "member-1",
      sourceEventType: "future-source",
      sourceEventId: "future-event-1",
      attribution: { claimed: true },
      policy: null,
      sourceEventClaim: null,
    });

    const result = await service.getSourceEventAudit("guild-1", "member-1", "entry-1");

    expect(result?.sourceEvent).toBeNull();
    expect(result?.claimRecordedForEntry).toBe(false);
    expect(result?.operationalEvidence).toMatchObject({
      status: "UNKNOWN",
      summary: expect.stringContaining("No supported operational evidence owner"),
    });
    expect(prismaMock.duskWallet.create).not.toHaveBeenCalled();
    expect(prismaMock.duskLedgerEntry.create).not.toHaveBeenCalled();
  });

  it("does not expose guild-A claims when a guild-B correction shares the global source reference", async () => {
    const service = new DuskLedgerService();
    prismaMock.duskLedgerEntry.findFirst.mockResolvedValue({
      id: "correction-b",
      guildId: "guild-b",
      walletId: "wallet-b",
      sourceEventType: "rep-work-activity",
      sourceEventId: "shared-source",
      policy: null,
      sourceEventClaim: null,
    });
    prismaMock.duskLedgerSourceEvent.findFirst.mockResolvedValue({
      id: "source-a",
      sourceEventType: "rep-work-activity",
      sourceEventId: "shared-source",
      beneficiaryMode: "MULTI_BENEFICIARY",
      responsibleGuildId: "guild-a",
      createdAt: new Date("2026-11-12T20:00:00.000Z"),
      claims: [{ id: "claim-a", guildId: "guild-a", walletId: "wallet-a", beneficiaryIdentityId: "identity-a", ledgerEntryId: "entry-a" }],
      _count: { claims: 1 },
    });

    const result = await service.getSourceEventAudit("guild-b", "discord-1", "correction-b");

    expect(prismaMock.duskLedgerSourceEvent.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { sourceEventType: "rep-work-activity", sourceEventId: "shared-source", responsibleGuildId: "guild-b" },
      select: expect.objectContaining({
        claims: expect.objectContaining({ where: { guildId: "guild-b" } }),
        _count: { select: { claims: { where: { guildId: "guild-b" } } } },
      }),
    }));
    expect(result?.sourceEvent).toBeNull();
    expect(result?.claims).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("identity-a");
    expect(JSON.stringify(result)).not.toContain("claim-a");
  });

  it("uses the direct claim relation when a bounded source claim sample overflows", async () => {
    const service = new DuskLedgerService();
    const allClaims = Array.from({ length: 101 }, (_, index) => ({
      id: `claim-${index}`,
      beneficiaryIdentityId: TEST_IDENTITIES["discord-2"],
      guildId: "guild-1",
      walletId: index === 0 ? "wallet-1" : `wallet-${index + 2}`,
      ledgerEntryId: `entry-${index + 2}`,
      createdAt: new Date("2026-11-12T20:00:00.000Z"),
    }));
    const claims = allClaims.slice(0, 100);
    prismaMock.duskLedgerEntry.findFirst.mockResolvedValue({
      id: "entry-1",
      walletId: "member-1",
      sourceEventType: "unknown-source",
      sourceEventId: "source-1",
      attribution: null,
      policy: null,
      sourceEventClaim: {
        ledgerEntryId: "entry-1",
        sourceEvent: {
          id: "source-row-1",
          sourceEventType: "unknown-source",
          sourceEventId: "source-1",
          beneficiaryMode: "MULTI_BENEFICIARY",
          responsibleGuildId: "guild-1",
          createdAt: new Date("2026-11-12T20:00:00.000Z"),
          claims,
          _count: { claims: 101 },
        },
      },
    });

    const result = await service.getSourceEventAudit("guild-1", "member-1", "entry-1");

    expect(result?.claimRecordedForEntry).toBe(true);
    expect(result?.claims).toHaveLength(100);
    expect(result?.claimsTotal).toBe(101);
    expect(result?.claimsSampleTruncated).toBe(true);
  });

  it("marks owner evidence contradicted when the operational row crosses wallet or guild scope", async () => {
    const service = new DuskLedgerService();
    prismaMock.duskLedgerEntry.findFirst.mockResolvedValue({
      id: "entry-1",
      walletId: "member-1",
      sourceEventType: "rep-work-activity",
      sourceEventId: "rep-event-1",
      attribution: null,
      policy: null,
      sourceEventClaim: null,
    });
    prismaMock.duskLedgerSourceEvent.findUnique.mockResolvedValue(null);
    prismaMock.repWorkActivityEvent.findUnique.mockResolvedValue({
      id: "rep-event-1",
      guildId: "guild-1",
      activityType: "BASES_CHECKED",
      discordUserId: "different-member",
      clanTag: "#RD",
      syncMessageId: null,
      sourceMessageId: "message-1",
      sourceTrackedMessageId: null,
      warId: null,
      warStartTime: null,
      opponentTag: null,
      eventAt: new Date("2026-11-12T20:00:00.000Z"),
      createdAt: new Date("2026-11-12T20:00:00.000Z"),
    });

    const result = await service.getSourceEventAudit("guild-1", "member-1", "entry-1");

    expect(result?.operationalEvidence).toMatchObject({
      status: "CONTRADICTED",
      owner: "RepWorkActivityService",
    });
  });

  it("protects the migration with nonnegative, uniqueness, and append-only constraints", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    const migration = readFileSync(
      "prisma/migrations/20261112120000_add_dusk_wallet_ledger_foundation/migration.sql",
      "utf8",
    );

    expect(schema).toContain("model DuskWallet");
    expect(schema).toContain("@@unique([guildId, identityId])");
    expect(schema).toContain("@@unique([walletId, idempotencyKey])");
    expect(migration).toContain('CHECK ("balance" >= 0)');
    expect(migration).toContain('CHECK ("amount" <> 0)');
    expect(migration).toContain('CREATE TRIGGER "DuskLedgerEntry_immutable"');
    expect(migration).toContain('CREATE UNIQUE INDEX "DuskLedgerEntry_wallet_source_single_key"');
    expect(migration).toContain('CREATE UNIQUE INDEX "DuskLedgerEntry_wallet_source_multi_key"');
    expect(migration).toContain('CREATE UNIQUE INDEX "DuskLedgerSourceEventClaim_single_event_key"');
    expect(migration).toContain('CREATE UNIQUE INDEX "DuskLedgerSourceEventClaim_multi_event_beneficiary_key"');
    expect(migration).toContain('CREATE TRIGGER "DuskLedgerReversalRequest_immutable"');
    const tb7Migration = readFileSync("prisma/migrations/20261218210000_tb7_guild_local_wallets/migration.sql", "utf8");
    expect(tb7Migration).toContain("requires empty");
    expect(tb7Migration).toContain('FOREIGN KEY ("walletId", "guildId")');
    expect(tb7Migration).toContain('CREATE TRIGGER "DuskIdentityErasure_immutable"');
  });
});

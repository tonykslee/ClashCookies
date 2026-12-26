import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import {
  commitVerifiedPlayerLinkOwnership,
  createPlayerLink,
  createPlayerLinkFromEmbed,
  deletePlayerLink,
  revokePlayerLinkVerification,
  backfillPlayerLinkNameIfMissing,
} from "../src/services/PlayerLinkService";
import { PlayerLinkVerificationService } from "../src/services/PlayerLinkVerificationService";
import { isTokenOwnershipProof, resolveVerifiedOwner } from "../src/services/PlayerLinkOwnershipService";
import { DuskLedgerService } from "../src/services/DuskLedgerService";
import { assertDisposableDatabaseUrl } from "./helpers/disposableDatabase";

/**
 * Ownership history against the checked-in migration SQL. Skipped unless PLAYER_LINK_OWNERSHIP_PG_TEST_URL
 * is set; run it through scripts/verify-player-link-ownership.sh, which builds the schema and seeds the
 * pre-migration links. History cannot be truncated, so every case uses its own tags and users.
 */
const databaseUrl = process.env.PLAYER_LINK_OWNERSHIP_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "player_link_ownership_test");
  process.env.DATABASE_URL = databaseUrl;
}

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const ALPHABET = "0289PYLQGRJCUV";
let sequence = 100;
/** A fresh valid tag and Discord user id per use. */
const tag = () => {
  let value = (sequence += 1);
  let body = "";
  for (let i = 0; i < 5; i += 1, value = Math.floor(value / ALPHABET.length)) body += ALPHABET[value % ALPHABET.length];
  return `#${body}`;
};
const user = () => `8${String((sequence += 1)).padStart(17, "0")}`;

const pause = () => new Promise((resolve) => setTimeout(resolve, 15));
/** An activity instant strictly between the writes around it. */
async function instant(): Promise<Date> {
  await pause();
  const [row] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS "now"`;
  await pause();
  return row!.now;
}
const ownerAt = (playerTag: string, at: Date) => resolveVerifiedOwner({ playerTag, from: at, to: at });
const events = (playerTag: string) =>
  prisma.playerLinkOwnershipEvent.findMany({ where: { playerTag }, orderBy: { id: "asc" } });
const shape = async (playerTag: string) =>
  (await events(playerTag)).map((e) => `${e.kind}:${e.ownerIdentityId ? "owner" : "none"}:${e.ownerProven}`);
const binding = (discordUserId: string) => prisma.duskIdentityBinding.findUnique({ where: { discordUserId } });
const identityOf = async (discordUserId: string) => (await binding(discordUserId))!.identityId;

async function verify(playerTag: string, discordUserId: string) {
  const coc = { verifyPlayerToken: async () => ({ status: "ok", tag: playerTag }) };
  const result = await new PlayerLinkVerificationService(coc as never).verifyPlayerToken({
    playerTag,
    discordUserId,
    token: "test-token",
  });
  expect(result.outcome).toBe("verified");
}
const unlink = async (playerTag: string, requestingDiscordUserId: string, allowAdminDelete = false) =>
  expect((await deletePlayerLink({ playerTag, requestingDiscordUserId, allowAdminDelete })).outcome).toBe("deleted");

/** Purpose: stand in for the separate erasure procedure: tombstone first, then sever the binding. */
async function erase(discordUserId: string, journalSequence: number): Promise<string> {
  const identityId = await identityOf(discordUserId);
  await prisma.duskIdentityErasure.create({ data: { identityId, journalSequence: BigInt(journalSequence) } });
  return identityId;
}

describe.skipIf(!databaseUrl)("PlayerLink ownership history (PostgreSQL)", () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("baselines existing links now and never backdates them", async () => {
    expect(await shape("#PYLQ0")).toEqual(["BASELINE:owner:true"]);
    expect(await shape("#PYLQ2")).toEqual(["BASELINE:owner:false"]);
    expect(await shape("#PYLQ8")).toEqual(["BASELINE:none:false"]);
    expect(await ownerAt("#PYLQ0", new Date("2026-06-01T00:00:00Z"))).toEqual({
      status: "UNKNOWN",
      reason: "BEFORE_BASELINE",
    });
    expect(await ownerAt("#PYLQ0", await instant())).toEqual({
      status: "KNOWN",
      identityId: await identityOf("900000000000000001"),
    });
    expect(await ownerAt("#PYLQ2", await instant())).toEqual({ status: "UNKNOWN", reason: "NOT_PROVEN" });
    const unverifiedLinkedAt = await instant();
    expect(await resolveVerifiedOwner({ playerTag: "#PYLQ2", from: unverifiedLinkedAt, to: unverifiedLinkedAt, ownershipMode: "linked" })).toEqual({
      status: "KNOWN",
      identityId: await identityOf("900000000000000001"),
    });
  });

  it("attributes by activity time across unlink, relink and transfer, without retroactive credit", async () => {
    const [playerTag, alice, bob] = [tag(), user(), user()];
    await createPlayerLink({ playerTag, targetDiscordUserId: alice, selfService: true });
    const unverified = await instant();
    await verify(playerTag, alice);
    const firstAlice = await instant();
    await unlink(playerTag, alice);
    const unlinked = await instant();
    await createPlayerLink({ playerTag, targetDiscordUserId: alice, selfService: true });
    const relinkedOnly = await instant();
    await verify(playerTag, alice);
    const secondAlice = await instant();
    await verify(playerTag, bob);
    const bobOwns = await instant();

    const a = { status: "KNOWN", identityId: await identityOf(alice) };
    const notProven = { status: "UNKNOWN", reason: "NOT_PROVEN" };
    expect(await ownerAt(playerTag, unverified)).toEqual(notProven);
    expect(await ownerAt(playerTag, firstAlice)).toEqual(a);
    expect(await ownerAt(playerTag, unlinked)).toEqual(notProven);
    expect(await ownerAt(playerTag, relinkedOnly)).toEqual(notProven);
    expect(await ownerAt(playerTag, secondAlice)).toEqual(a);
    expect(await ownerAt(playerTag, bobOwns)).toEqual({ status: "KNOWN", identityId: await identityOf(bob) });
    // A delta observed across a transfer or an unlink belongs to nobody.
    for (const from of [secondAlice, firstAlice]) {
      expect(await resolveVerifiedOwner({ playerTag, from, to: bobOwns })).toEqual({
        status: "UNKNOWN",
        reason: "OWNER_CHANGED",
      });
    }
  });

  it("captures every link writer, admin and raw SQL changes, and ignores name backfills", async () => {
    const [embed, admin, alice, bob] = [tag(), tag(), user(), user()];
    await createPlayerLinkFromEmbed({ playerTag: embed, submittingDiscordUserId: alice, submittingDiscordUsername: "a" });
    await createPlayerLink({ playerTag: admin, targetDiscordUserId: alice, selfService: false });
    await backfillPlayerLinkNameIfMissing({ playerTag: embed, playerName: "Name" });
    expect(await shape(embed)).toEqual(["SET:owner:false"]);

    await unlink(admin, bob, true);
    expect(await shape(admin)).toEqual(["SET:owner:false", "REMOVED:none:false"]);

    await verify(embed, alice);
    await verify(embed, alice);
    await revokePlayerLinkVerification({ playerTag: embed });
    expect(await shape(embed)).toEqual(["SET:owner:false", "SET:owner:true", "SET:owner:false"]);

    // As an older image or a manual statement would: no application code involved.
    await prisma.$executeRaw`UPDATE "PlayerLink" SET "discordUserId" = ${bob} WHERE "playerTag" = ${embed}`;
    expect((await events(embed)).at(-1)!.ownerIdentityId).toBe(await identityOf(bob));
  });

  it("does not let a verifier that differs from the owner authorize value", async () => {
    const [playerTag, alice, bob] = [tag(), user(), user()];
    await verify(playerTag, alice);
    await prisma.playerLink.update({ where: { playerTag }, data: { discordUserId: bob } });

    expect(await ownerAt(playerTag, await instant())).toEqual({ status: "UNKNOWN", reason: "NOT_PROVEN" });
  });

  it("matches the SQL proof to the TypeScript predicate", async () => {
    const [owner, other] = [user(), user()];
    const cases = [
      {},
      { verificationStatus: "UNVERIFIED" as const },
      { verificationStatus: "REVOKED" as const },
      { verificationMethod: "ADMIN_OVERRIDE" as const },
      { verificationMethod: "IMPORT" as const },
      { verificationMethod: "LEGACY" as const },
      { verificationMethod: null },
      { verifiedByDiscordUserId: other },
      { verifiedByDiscordUserId: null },
      { verifiedAt: null },
      { discordUserId: "not-a-discord-id", verifiedByDiscordUserId: "not-a-discord-id" },
    ];
    for (const override of cases) {
      const playerTag = tag();
      const link = await prisma.playerLink.create({
        data: {
          playerTag,
          discordUserId: owner,
          verificationStatus: "VERIFIED",
          verificationMethod: "PLAYER_API_TOKEN",
          verifiedAt: new Date(),
          verifiedByDiscordUserId: owner,
          ...override,
        },
      });
      expect((await events(playerTag))[0]!.ownerProven, JSON.stringify(override)).toBe(isTokenOwnershipProof(link));
    }
  });

  it("rejects changing or removing history, and a disabled guard would have allowed it", async () => {
    const playerTag = tag();
    await verify(playerTag, user());
    const appendOnly = /append-only/;
    await expect(prisma.playerLinkOwnershipEvent.updateMany({ where: { playerTag }, data: { ownerProven: false } })).rejects.toThrow(appendOnly);
    await expect(prisma.playerLinkOwnershipEvent.updateMany({ where: { playerTag }, data: { ownerIdentityId: null } })).rejects.toThrow(appendOnly);
    await expect(prisma.playerLinkOwnershipEvent.deleteMany({ where: { playerTag } })).rejects.toThrow(appendOnly);
    await expect(prisma.$executeRawUnsafe('TRUNCATE "PlayerLinkOwnershipEvent"')).rejects.toThrow(appendOnly);
    await expect(prisma.playerLinkOwnershipEpoch.deleteMany()).rejects.toThrow(appendOnly);

    const rollback = new Error("rollback the control");
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('ALTER TABLE "PlayerLinkOwnershipEvent" DISABLE TRIGGER "PlayerLinkOwnershipEvent_append_only"');
        expect((await tx.playerLinkOwnershipEvent.deleteMany({ where: { playerTag } })).count).toBe(1);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await events(playerTag)).toHaveLength(1);
  });

  it("leaves no event for a rolled-back link write and makes one identity under concurrency", async () => {
    const [rolledBack, alice] = [tag(), user()];
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.playerLink.create({ data: { playerTag: rolledBack, discordUserId: alice } });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await events(rolledBack)).toEqual([]);
    expect(await binding(alice)).toBeNull();

    const before = await prisma.duskIdentity.count();
    const tags = Array.from({ length: 8 }, tag);
    await Promise.all(tags.map((playerTag) => prisma.playerLink.create({ data: { playerTag, discordUserId: alice } })));
    const identityId = await identityOf(alice);
    expect(await prisma.duskIdentity.count()).toBe(before + 1);
    const recorded = await prisma.playerLinkOwnershipEvent.findMany({ where: { playerTag: { in: tags } } });
    expect(recorded.map((event) => event.ownerIdentityId)).toEqual(tags.map(() => identityId));
  });

  it("keeps a guild-local past earn on its original identity after the game account is relinked", async () => {
    const [playerTag, alice, bob] = [tag(), user(), user()];
    const ledger = new DuskLedgerService();
    await verify(playerTag, alice);
    const earnedAt = await instant();
    const earning = await ledger.recordEarning({
      guildId: "guild-a",
      discordUserId: alice,
      sourceEventType: "ownership-test",
      sourceEventId: `relink-${playerTag}`,
      idempotencyKey: `relink-${playerTag}`,
      amount: 7,
      reason: "Synthetic ownership-history test earn.",
    });
    expect(earning.outcome).toBe("applied");
    expect(earning.balance).toBe(7);

    await unlink(playerTag, alice);
    await createPlayerLink({ playerTag, targetDiscordUserId: bob, selfService: true });
    await verify(playerTag, bob);

    expect(await ledger.getBalance("guild-a", alice)).toBe(7);
    expect(await ledger.getBalance("guild-a", bob)).toBe(0);
    expect(await ledger.getBalance("guild-b", alice)).toBe(0);
    expect(await ownerAt(playerTag, earnedAt)).toEqual({ status: "KNOWN", identityId: await identityOf(alice) });
    expect(await ownerAt(playerTag, await instant())).toEqual({ status: "KNOWN", identityId: await identityOf(bob) });
  });

  it("never blocks unlink or recreates a binding around erasure", async () => {
    const [playerTag, second, alice] = [tag(), tag(), user()];
    await verify(playerTag, alice);
    await verify(second, alice);
    const whileOwned = await instant();
    const identityId = await erase(alice, 1);

    // Tombstoned with the binding still present, as in a restore before replay.
    expect(await ownerAt(playerTag, whileOwned)).toEqual({ status: "UNKNOWN", reason: "NOT_PROVEN" });
    await revokePlayerLinkVerification({ playerTag });
    expect((await events(playerTag)).at(-1)!.ownerIdentityId).toBe(identityId);
    await verify(tag(), alice);

    // Binding severed: trust changes and unlinks must not bring one back.
    await prisma.duskIdentityBinding.delete({ where: { discordUserId: alice } });
    const identities = await prisma.duskIdentity.count();
    await verify(second, alice);
    await revokePlayerLinkVerification({ playerTag: second });
    await unlink(playerTag, alice);
    await unlink(second, alice);
    expect(await binding(alice)).toBeNull();
    expect(await prisma.duskIdentity.count()).toBe(identities);

    // Erasure may clear only the owner reference of the tombstoned identity; rows remain.
    const before = (await events(playerTag)).length;
    const cleared = await prisma.playerLinkOwnershipEvent.updateMany({
      where: { ownerIdentityId: identityId },
      data: { ownerIdentityId: null },
    });
    expect(cleared.count).toBeGreaterThan(0);
    expect(await events(playerTag)).toHaveLength(before);
    expect(await ownerAt(playerTag, whileOwned)).toEqual({ status: "UNKNOWN", reason: "NOT_PROVEN" });
  });

  it("records removals for a PlayerLink truncate and reports unrecorded changes as out of sync", async () => {
    const [playerTag, alice, bob] = [tag(), user(), user()];
    await verify(playerTag, alice);
    const owned = await instant();

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('TRUNCATE "PlayerLink"');
        const latest = await tx.playerLinkOwnershipEvent.findFirst({ where: { playerTag }, orderBy: { id: "desc" } });
        expect(latest!.kind).toBe("REMOVED");
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    await prisma.$executeRawUnsafe('ALTER TABLE "PlayerLink" DISABLE TRIGGER "PlayerLink_capture_ownership"');
    try {
      await prisma.playerLink.update({ where: { playerTag }, data: { discordUserId: bob } });
      expect(await ownerAt(playerTag, owned)).toEqual({ status: "UNKNOWN", reason: "HISTORY_OUT_OF_SYNC" });
      await prisma.playerLink.update({ where: { playerTag }, data: { discordUserId: alice } });
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "PlayerLink" ENABLE TRIGGER "PlayerLink_capture_ownership"');
    }
  });

  it("rejects a write through a stale observation, leaving history unchanged", async () => {
    const [playerTag, alice, bob] = [tag(), user(), user()];
    await verify(playerTag, alice);
    const changed = await commitVerifiedPlayerLinkOwnership({
      playerTag,
      expectedLinkExists: true,
      expectedDiscordUserId: alice,
      expectedUpdatedAt: new Date(0),
      discordUserId: bob,
      verifiedAt: new Date(),
    });
    expect(changed).toBe(false);
    expect(await events(playerTag)).toHaveLength(1);
  });

  // Last: it makes the history unconfirmed for every tag, then reopens it.
  it("fails closed after a logical restore until reopened, and keeps the gap unknown", async () => {
    const [kept, lost, alice] = [tag(), tag(), user()];
    await verify(kept, alice);
    await verify(lost, alice);
    const beforeBackup = await instant();
    const backupTime = await instant();
    const inGap = await instant();

    // A dump-and-reload recreates relations; recreate the history table the same way.
    await prisma.$executeRawUnsafe(
      'INSERT INTO "PlayerLinkOwnershipEpoch" ("historyRelationOid", "databaseOid", "validFrom") VALUES (1, 1, player_link_utc_now())',
    );
    expect(await ownerAt(kept, beforeBackup)).toEqual({ status: "UNKNOWN", reason: "RESTORE_UNCONFIRMED" });
    // The restored data may be missing a link that existed at the backup time.
    await prisma.$executeRawUnsafe('ALTER TABLE "PlayerLink" DISABLE TRIGGER "PlayerLink_capture_ownership"');
    await prisma.playerLink.delete({ where: { playerTag: lost } });
    await prisma.$executeRawUnsafe('ALTER TABLE "PlayerLink" ENABLE TRIGGER "PlayerLink_capture_ownership"');

    await expect(prisma.$executeRawUnsafe("SELECT reopen_player_link_ownership_history(NULL)")).rejects.toThrow(/gap_starts_at/);
    await prisma.$executeRaw`SELECT reopen_player_link_ownership_history(${backupTime.toISOString()}::timestamptz)`;

    const known = { status: "KNOWN", identityId: await identityOf(alice) };
    expect(await ownerAt(kept, beforeBackup)).toEqual(known);
    expect(await ownerAt(kept, inGap)).toEqual({ status: "UNKNOWN", reason: "RESTORE_GAP" });
    expect(await ownerAt(kept, await instant())).toEqual(known);
    expect((await events(lost)).at(-1)!.kind).toBe("REMOVED");
    expect(await ownerAt(lost, await instant())).toEqual({ status: "UNKNOWN", reason: "NOT_PROVEN" });
  });
});

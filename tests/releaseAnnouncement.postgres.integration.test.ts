import { PrismaClient } from "@prisma/client";
import { ChannelType } from "discord.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliverReleaseNoteOnce, createReleaseDraft, publishReleaseDraft } from "../src/services/ReleaseAnnouncementService";
import { assertDisposableDatabaseUrl } from "./helpers/disposableDatabase";

const url = process.env.RELEASE_NOTE_PG_TEST_URL;
if (url) {
  assertDisposableDatabaseUrl(url, "release_note_test");
  process.env.DATABASE_URL = url;
}
const suite = url ? describe : describe.skip;
const db = new PrismaClient({ datasources: { db: { url: url ?? "postgresql://unused:unused@127.0.0.1:1/unused" } } });

suite("release announcements on disposable PostgreSQL", () => {
  beforeAll(async () => {
    process.env.DUSK_PLATFORM_OWNER_ID = "release-note-test-owner";
    process.env.DUSK_RELEASE_ANNOUNCEMENTS_ENABLED = "true";
    process.env.DUSK_RELEASE_ANNOUNCEMENT_CHANNEL_ID = "12345678901234567";
    process.env.DUSK_RELEASE_ANNOUNCEMENT_GUILD_ID = "12345678901234568";
    await db.$queryRaw`SELECT 1`;
  });
  afterAll(async () => { await db.$disconnect(); });

  it("enforces immutable public records and serializes duplicate publish and delivery operations", async () => {
    const suffix = Date.now().toString() + "-" + Math.random().toString(16).slice(2);
    const draft = await createReleaseDraft({
      userId: "release-note-test-owner",
      activationId: "integration-" + suffix,
      productionSha: "a".repeat(40),
      verifiedAt: new Date(Date.now() - 60_000),
      verificationEvidence: "isolated integration fixture, not production evidence",
      title: "Synthetic release",
      body: "Synthetic user-facing copy with mentions blocked.",
    });
    const publish = () => publishReleaseDraft({ userId: "release-note-test-owner", draftId: draft.id, expectedRevision: 1, channelId: "12345678901234567" });
    const results = await Promise.allSettled([publish(), publish()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const publicNote = results.find((result) => result.status === "fulfilled")!.status === "fulfilled"
      ? (results.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof publish>>>).value
      : undefined;
    expect(publicNote).toBeDefined();
    expect(await db.publicReleaseNote.count({ where: { draftId: draft.id } })).toBe(1);
    await expect(db.publicReleaseNote.update({ where: { id: publicNote!.id }, data: { body: "mutated" } })).rejects.toThrow(/immutable/);

    let sends = 0;
    let crossposts = 0;
    const message = { id: "98765432101234567", flags: { has: () => false }, crosspost: async () => { crossposts += 1; return message; } };
    const channel = {
      type: ChannelType.GuildAnnouncement,
      guildId: "12345678901234568",
      isTextBased: () => true,
      send: async (payload: { embeds: Array<{ data: { description?: string } }>; allowedMentions: { parse: string[] } }) => {
        sends += 1;
        expect(payload.embeds[0].data.description?.length).toBeLessThanOrEqual(4096);
        expect(payload.allowedMentions.parse).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return message;
      },
      messages: { fetch: async () => message },
    };
    const client = { channels: { fetch: async () => channel } } as never;
    await Promise.all([
      deliverReleaseNoteOnce({ client, publicReleaseNoteId: publicNote!.id, channelId: "12345678901234567" }),
      deliverReleaseNoteOnce({ client, publicReleaseNoteId: publicNote!.id, channelId: "12345678901234567" }),
    ]);
    expect(sends).toBe(1);
    expect(crossposts).toBe(1);
    const persisted = await db.releaseNoteDiscordDelivery.findUniqueOrThrow({ where: { publicReleaseNoteId: publicNote!.id } });
    expect(persisted.status).toBe("SENT");
    expect(persisted.messageId).toBe(message.id);
    expect(persisted.crosspostStatus).toBe("SENT");
  });
});

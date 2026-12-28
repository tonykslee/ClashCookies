import { beforeEach, describe, expect, it, vi } from "vitest";
import { LayoutAlertMode, LayoutRecord } from "@prisma/client";
import {
  buildLayoutInfoDescription,
  buildLayoutPostCustomId,
  buildLayoutPostPayload,
  buildLayoutPostVersionToken,
  isLayoutPostButtonCustomId,
  isLayoutPostCustomId,
  LayoutPostService,
  parseLayoutPostCustomId,
  resolveLayoutPostImageSource,
} from "../src/services/LayoutPostService";

const LAYOUT_LINK =
  "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3APAYLOAD";
const NATIVE_CHANNEL_ID = "123456789012345678";
const NATIVE_ATTACHMENT_URL =
  `https://cdn.discordapp.com/attachments/${NATIVE_CHANNEL_ID}/987654321098765432/native.png?ex=bounded`;

function buildRecord(overrides: Partial<LayoutRecord> = {}): LayoutRecord {
  const createdAt = new Date("2026-08-24T00:00:00.000Z");
  return {
    id: "layout-1",
    layoutLink: LAYOUT_LINK,
    title: "War base",
    description: "CC: 2 Ice Golems + Archers",
    imageUrl: "https://example.com/layout.png",
    postedByDiscordUserId: "poster-1",
    discordGuildId: "guild-1",
    discordChannelId: "channel-1",
    discordMessageId: "message-1",
    submittedAt: new Date("2026-08-20T00:00:00.000Z"),
    lastConfirmedAt: new Date("2026-08-23T00:00:00.000Z"),
    lastConfirmedByDiscordUserId: "confirmer-1",
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function makeInteraction(input: {
  customId: string;
  guildId?: string | null;
  channelId?: string | null;
  messageId?: string;
  attachments?: { first: ReturnType<typeof vi.fn> };
  embeds?: Array<{ image?: { url?: string | null } | null } | null>;
}) {
  const message = {
    id: input.messageId ?? "message-1",
    attachments: input.attachments ?? { first: vi.fn().mockReturnValue(null) },
    embeds: input.embeds ?? [],
    edit: vi.fn().mockResolvedValue(undefined),
  };
  const interaction: any = {
    customId: input.customId,
    guildId: input.guildId === undefined ? "guild-1" : input.guildId,
    channelId: input.channelId === undefined ? "channel-1" : input.channelId,
    user: { id: "clicker-1" },
    message,
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
  };
  return { interaction, message };
}

describe("layout post rendering", () => {
  const record = buildRecord();

  it("renders title and image in the collapsed view only", () => {
    const payload = buildLayoutPostPayload(record);
    const embed = payload.embeds?.[0]?.toJSON();

    expect(embed?.title).toBe("War base");
    expect(embed?.image?.url).toBe(record.imageUrl);
    expect(embed?.description).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain(record.layoutLink);
    expect(JSON.stringify(payload)).not.toContain(record.description);
    expect(payload.components[0]?.toJSON().components.map((button) => button.label)).toEqual([
      "Layout Link",
      "Info",
    ]);
  });

  it("omits a synthetic title and empty embed when title and image are absent", () => {
    const payload = buildLayoutPostPayload(
      buildRecord({ title: null, imageUrl: null }),
    );

    expect(payload.embeds).toEqual([]);
    expect(JSON.stringify(payload)).not.toContain(LAYOUT_LINK);
    expect(payload.components[0]?.toJSON().components.map((button) => button.label)).toEqual([
      "Layout Link",
      "Info",
    ]);
  });

  it("uses a same-message attachment reference without re-uploading it", () => {
    const payload = buildLayoutPostPayload(
      buildRecord({ imageUrl: null }),
      "collapsed",
      { attachmentName: "base.png" },
    );

    expect(payload.embeds?.[0]?.toJSON().image?.url).toBe("attachment://base.png");
  });

  it("keeps a same-message attachment in the public Info view", () => {
    const payload = buildLayoutPostPayload(
      buildRecord({ imageUrl: null }),
      "info",
      { attachmentName: "base.png" },
    );

    expect(payload.embeds?.[0]?.toJSON().image?.url).toBe("attachment://base.png");
  });

  it("recovers an embedded native image when the attachment collection is empty", () => {
    const resolution = resolveLayoutPostImageSource({
      attachments: { first: vi.fn(() => undefined) },
      embeds: [{ image: { url: "attachment://embedded.png" } }],
    });

    expect(resolution).toEqual({
      source: { attachmentName: "embedded.png", attachmentUrl: null },
      kind: "embedded_attachment",
    });
    expect(buildLayoutPostPayload(buildRecord({ imageUrl: null }), "collapsed", resolution.source)
      .embeds?.[0]?.toJSON().image?.url).toBe("attachment://embedded.png");
  });

  it("prefers a standalone native attachment over embedded image metadata", () => {
    const resolution = resolveLayoutPostImageSource({
      attachments: { first: vi.fn(() => ({ name: "standalone.png", url: "https://cdn.example/standalone.png" })) },
      embeds: [{ image: { url: "attachment://embedded.png" } }],
    });

    expect(resolution.kind).toBe("attachment_collection");
    expect(resolution.source.attachmentName).toBe("standalone.png");
  });

  it("recovers a canonical native attachment from its Discord CDN embed URL", () => {
    const resolution = resolveLayoutPostImageSource(
      {
        attachments: { first: vi.fn(() => undefined) },
        embeds: [{ image: { url: NATIVE_ATTACHMENT_URL } }],
      },
      { canonicalChannelId: NATIVE_CHANNEL_ID },
    );

    expect(resolution).toEqual({
      source: { attachmentName: "native.png", attachmentUrl: NATIVE_ATTACHMENT_URL },
      kind: "embedded_discord_attachment",
    });
    expect(
      buildLayoutPostPayload(
        buildRecord({ imageUrl: null }),
        "collapsed",
        resolution.source,
      ).embeds?.[0]?.toJSON().image?.url,
    ).toBe("attachment://native.png");
  });

  it("leaves an unrelated Discord CDN URL as an external presentation URL", () => {
    const resolution = resolveLayoutPostImageSource(
      {
        attachments: { first: vi.fn(() => undefined) },
        embeds: [{ image: { url: NATIVE_ATTACHMENT_URL } }],
      },
      { canonicalChannelId: "999999999999999999" },
    );

    expect(resolution.kind).toBe("embedded_url");
    expect(resolution.source).toEqual({
      attachmentName: null,
      attachmentUrl: NATIVE_ATTACHMENT_URL,
    });
  });

  it("renders the link URL and confirmation question with link controls", () => {
    const payload = buildLayoutPostPayload(record, "link");
    const embed = payload.embeds?.[0]?.toJSON();
    const buttons = payload.components[0]?.toJSON().components;

    expect(payload.embeds).toHaveLength(1);
    expect(embed?.title).toBe(record.title);
    expect(embed?.image?.url).toBe(record.imageUrl);
    expect(embed?.description).toContain(`[Open Layout](<${record.layoutLink}>)`);
    expect(embed?.description).toContain("Did the layout open successfully in Clash of Clans?");
    expect(buttons.map((button) => button.label)).toEqual([
      "Yes, It Opened",
      "Close",
      "Info",
    ]);
  });

  it("links the tracked redirect and drops the confirmation step once configured", () => {
    vi.stubEnv("DUSK_LAYOUT_LINK_ORIGIN", "https://duskhq.xyz");
    const payload = buildLayoutPostPayload(record, "link");
    const description = payload.embeds?.[0]?.toJSON().description;
    expect(description).toContain(`[Open Layout](<https://duskhq.xyz/l/${record.id}?id=`);
    expect(description).not.toContain("Did the layout open");
    expect(payload.components[0]?.toJSON().components.map((button: any) => button.label)).toEqual(["Close", "Info"]);
    vi.unstubAllEnvs();
  });

  it("shows the last open and the estimated expiration in Info", () => {
    const opened = new Date("2026-09-01T00:00:00.000Z");
    const description = buildLayoutPostPayload({ ...record, lastOpenedAt: opened }, "info")
      .embeds?.[0]?.toJSON().description;
    expect(description).toContain(`Last opened: <t:${opened.getTime() / 1000}:R>`);
    expect(description).toContain(`Estimated expiration: <t:${opened.getTime() / 1000 + 28 * 86400}:D> (estimate)`);
  });

  it("renders Info metadata in the public post without exposing the URL", () => {
    const payload = buildLayoutPostPayload(record, "info");
    const embed = payload.embeds?.[0]?.toJSON();
    const serialized = JSON.stringify(payload);
    const description = embed?.description ?? "";

    expect(embed?.title).toBe(record.title);
    expect(embed?.image?.url).toBe(record.imageUrl);
    expect(description).toContain("TH18 • WB");
    expect(description).toContain(record.description as string);
    expect(description).toContain("<@poster-1>");
    expect(description).toContain("Submitted:");
    expect(description).toContain("Last confirmed active:");
    expect(description).toContain("<@confirmer-1>");
    expect(serialized).not.toContain(record.layoutLink);
    expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(payload.components[0]?.toJSON().components.map((button) => button.label)).toEqual([
      "Layout Link",
      "Close",
    ]);
  });

  it("shows unknown freshness for a legacy record without confirmation or submission", () => {
    const description = buildLayoutInfoDescription(
      buildRecord({ submittedAt: null, lastConfirmedAt: null }),
    );

    expect(description).toContain("Freshness: unknown/not yet established");
  });
});

describe("layout post custom IDs", () => {
  it("builds, parses, and recognizes persistent IDs", () => {
    const customId = buildLayoutPostCustomId("confirm", "layout-1");

    expect(customId).toBe("layout:confirm:layout-1");
    expect(parseLayoutPostCustomId(customId)).toEqual({
      action: "confirm",
      layoutId: "layout-1",
    });
    expect(isLayoutPostCustomId(customId)).toBe(true);
    expect(isLayoutPostButtonCustomId(customId)).toBe(true);
    expect(isLayoutPostCustomId("layout:interaction-1:prev")).toBe(false);
  });

  it.each(["layout:bad-action:layout-1", "layout:info", "other:info:layout-1", "layout:info:"])(
    "rejects malformed ID %s",
    (customId) => {
      expect(parseLayoutPostCustomId(customId)).toBeNull();
      expect(isLayoutPostButtonCustomId(customId)).toBe(false);
      expect(isLayoutPostCustomId(customId)).toBe(customId.startsWith("layout:"));
    },
  );
});

describe("layout post persistent interactions", () => {
  const layoutRecordService = {
    findById: vi.fn(),
    confirmSuccessfulOpening: vi.fn(),
  };
  let postService: LayoutPostService;

  beforeEach(() => {
    vi.clearAllMocks();
    postService = new LayoutPostService({ layoutService: layoutRecordService });
  });

  it("reveals the link without writing lifecycle state", async () => {
    const record = buildRecord({ lastConfirmedAt: null });
    layoutRecordService.findById.mockResolvedValue(record);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId("link", record.id),
    });

    await postService.handleButtonInteraction(interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(interaction.update.mock.calls[0]?.[0])).toContain(record.layoutLink);
    expect(interaction.update.mock.calls[0]?.[0]?.embeds?.[0]?.toJSON().image?.url)
      .toBe(record.imageUrl);
  });

  it("shows Info publicly without mutating the post policy or freshness", async () => {
    const record = buildRecord();
    layoutRecordService.findById.mockResolvedValue(record);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId("info", record.id),
    });

    await postService.handleButtonInteraction(interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(interaction.update.mock.calls[0]?.[0])).not.toContain(record.layoutLink);
  });

  it.each(["link", "info", "close", "confirm"] as const)(
    "keeps an embedded native image through the %s action",
    async (action) => {
      const record = buildRecord({ imageUrl: null });
      layoutRecordService.findById.mockResolvedValue(record);
      layoutRecordService.confirmSuccessfulOpening.mockResolvedValue(record);
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100_000,
      });
      const customId = action === "confirm"
        ? buildLayoutPostCustomId(
            action,
            record.id,
            buildLayoutPostVersionToken(record.layoutLink, record.submittedAt),
          )
        : buildLayoutPostCustomId(action, record.id);
      const { interaction, message } = makeInteraction({
        customId,
        attachments: { first: vi.fn(() => undefined) },
        embeds: [{ image: { url: "attachment://embedded.png" } }],
      });

      await postService.handleButtonInteraction(interaction);

      expect(interaction.update.mock.calls[0]?.[0]?.embeds?.[0]?.toJSON().image?.url)
        .toBe("attachment://embedded.png");
      postService.clearAutoCollapse(message.id);
    },
  );

  it.each(["link", "info", "close"] as const)(
    "keeps a CDN-backed native image embedded through the %s action without uploading",
    async (action) => {
      const record = buildRecord({
        imageUrl: null,
        discordChannelId: NATIVE_CHANNEL_ID,
      });
      const originalRecord = { ...record };
      layoutRecordService.findById.mockResolvedValue(record);
      const { interaction, message } = makeInteraction({
        customId: buildLayoutPostCustomId(action, record.id),
        channelId: NATIVE_CHANNEL_ID,
        attachments: { first: vi.fn(() => undefined) },
        embeds: [{ image: { url: NATIVE_ATTACHMENT_URL } }],
      });

      await postService.handleButtonInteraction(interaction);

      const payload = interaction.update.mock.calls[0]?.[0];
      expect(payload.embeds?.[0]?.toJSON().image?.url).toBe("attachment://native.png");
      expect(payload.files).toBeUndefined();
      expect(payload.attachments).toBeUndefined();
      expect(message.id).toBe(originalRecord.discordMessageId);
      expect(record.id).toBe(originalRecord.id);
      expect(record.layoutLink).toBe(originalRecord.layoutLink);
      expect(record.submittedAt).toBe(originalRecord.submittedAt);
      expect(record.lastConfirmedAt).toBe(originalRecord.lastConfirmedAt);
      postService.clearAutoCollapse(message.id);
    },
  );

  it("shows the current durable alert policy and resolves the default channel dynamically", async () => {
    const record = buildRecord();
    layoutRecordService.findById.mockResolvedValue(record);
    const getPolicy = vi.fn().mockResolvedValue({
      layoutId: record.id,
      mode: LayoutAlertMode.DEFAULT_CHANNEL,
      customChannelId: null,
    });
    const getChannelIdForType = vi.fn().mockResolvedValue("alerts-1");
    postService = new LayoutPostService({
      layoutService: layoutRecordService,
      alertConfigService: { getPolicy },
      botLogChannelService: { getChannelIdForType },
    });
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId("info", record.id),
    });

    await postService.handleButtonInteraction(interaction);

    const description = interaction.update.mock.calls[0]?.[0]?.embeds?.[0]
      ?.toJSON().description;
    expect(description).toContain("Expiration alert: <#alerts-1>");
    expect(getPolicy).toHaveBeenCalledWith(record.id);
    expect(getChannelIdForType).toHaveBeenCalledWith("guild-1", "layout-alerts");
  });

  it("switches directly from the link view to Info and resets its collapse timer", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord();
      layoutRecordService.findById.mockResolvedValue(record);
      const link = makeInteraction({
        customId: buildLayoutPostCustomId("link", record.id),
      });
      const info = makeInteraction({
        customId: buildLayoutPostCustomId("info", record.id),
      });
      info.interaction.message = link.interaction.message;
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(link.interaction);
      await vi.advanceTimersByTimeAsync(50);
      await postService.handleButtonInteraction(info.interaction);
      await vi.advanceTimersByTimeAsync(50);
      expect(link.message.edit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(50);
      expect(link.message.edit).toHaveBeenCalledTimes(1);
      expect(link.message.edit.mock.calls[0]?.[0].embeds).toEqual([
        expect.anything(),
      ]);
      expect(JSON.stringify(link.message.edit.mock.calls[0]?.[0])).not.toContain(record.layoutLink);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches directly from Info to the link view", async () => {
    const record = buildRecord();
    layoutRecordService.findById.mockResolvedValue(record);
    const info = makeInteraction({
      customId: buildLayoutPostCustomId("info", record.id),
    });
    const link = makeInteraction({
      customId: buildLayoutPostCustomId("link", record.id),
    });
    link.interaction.message = info.interaction.message;

    await postService.handleButtonInteraction(info.interaction);
    await postService.handleButtonInteraction(link.interaction);

    const payload = link.interaction.update.mock.calls[0]?.[0];
    expect(JSON.stringify(payload)).toContain(record.layoutLink);
    expect(payload.components[0].toJSON().components.map((button: { label: string }) => button.label)).toEqual([
      "Yes, It Opened",
      "Close",
      "Info",
    ]);
  });

  it("closes an Info view with an empty embed list when no title or image exists", async () => {
    const record = buildRecord({ title: null, imageUrl: null });
    layoutRecordService.findById.mockResolvedValue(record);
    const info = makeInteraction({
      customId: buildLayoutPostCustomId("info", record.id),
    });
    const close = makeInteraction({
      customId: buildLayoutPostCustomId("close", record.id),
    });
    close.interaction.message = info.interaction.message;

    await postService.handleButtonInteraction(info.interaction);
    await postService.handleButtonInteraction(close.interaction);

    expect(close.interaction.update.mock.calls[0]?.[0].embeds).toEqual([]);
    expect(JSON.stringify(close.interaction.update.mock.calls[0]?.[0])).not.toContain(record.layoutLink);
  });

  it("closes the link view without writing lifecycle state", async () => {
    const record = buildRecord({ title: null, imageUrl: null });
    layoutRecordService.findById.mockResolvedValue(record);
    const link = makeInteraction({
      customId: buildLayoutPostCustomId("link", record.id),
    });
    const collapsed = makeInteraction({
      customId: buildLayoutPostCustomId("close", record.id),
    });
    collapsed.interaction.message = link.interaction.message;

    await postService.handleButtonInteraction(link.interaction);
    await postService.handleButtonInteraction(collapsed.interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(collapsed.interaction.update).toHaveBeenCalledTimes(1);
    expect(collapsed.interaction.update.mock.calls[0]?.[0].embeds).toEqual([]);
    expect(JSON.stringify(collapsed.interaction.update.mock.calls[0]?.[0])).not.toContain(
      record.layoutLink,
    );
  });

  it("confirms for the clicking user and collapses the public post", async () => {
    const record = buildRecord({ lastConfirmedAt: null, title: null, imageUrl: null });
    const confirmed = buildRecord({
      title: null,
      imageUrl: null,
      lastConfirmedAt: new Date("2026-08-25T00:00:00.000Z"),
      lastConfirmedByDiscordUserId: "clicker-1",
    });
    layoutRecordService.findById.mockResolvedValue(record);
    layoutRecordService.confirmSuccessfulOpening.mockResolvedValue(confirmed);
    const link = makeInteraction({
      customId: buildLayoutPostCustomId("link", record.id),
    });
    const interaction = makeInteraction({
      customId: buildLayoutPostCustomId(
        "confirm",
        record.id,
        buildLayoutPostVersionToken(record.layoutLink, record.submittedAt),
      ),
    });
    interaction.interaction.message = link.interaction.message;

    await postService.handleButtonInteraction(link.interaction);
    await postService.handleButtonInteraction(interaction.interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).toHaveBeenCalledTimes(1);
    expect(layoutRecordService.confirmSuccessfulOpening).toHaveBeenCalledWith({
      id: record.id,
      discordUserId: "clicker-1",
      expectedLayoutLink: record.layoutLink,
      expectedSubmittedAt: record.submittedAt,
    });
    expect(interaction.interaction.update).toHaveBeenCalledTimes(1);
    expect(interaction.interaction.update.mock.calls[0]?.[0].embeds).toEqual([]);
    expect(JSON.stringify(interaction.interaction.update.mock.calls[0]?.[0])).not.toContain(
      record.layoutLink,
    );
  });

  it("rejects a legacy confirmation control without mutating freshness", async () => {
    const record = buildRecord({ lastConfirmedAt: null });
    layoutRecordService.findById.mockResolvedValue(record);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId("confirm", record.id),
    });

    await postService.handleButtonInteraction(interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("older layout link"),
    }));
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it("rejects a confirmation token from a previous link episode", async () => {
    const oldLink = LAYOUT_LINK;
    const currentLink = "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3ACURRENT_EPISODE";
    const current = buildRecord({ layoutLink: currentLink, lastConfirmedAt: null });
    layoutRecordService.findById.mockResolvedValue(current);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId(
        "confirm",
        current.id,
        buildLayoutPostVersionToken(oldLink, current.submittedAt),
      ),
    });

    await postService.handleButtonInteraction(interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("older layout link"),
    }));
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it("rejects the first A episode after an A to B to A replacement sequence", async () => {
    const firstA = buildRecord({
      layoutLink: LAYOUT_LINK,
      submittedAt: new Date("2026-08-20T00:00:00.000Z"),
      lastConfirmedAt: null,
    });
    const secondA = buildRecord({
      layoutLink: LAYOUT_LINK,
      submittedAt: new Date("2026-08-22T00:00:00.000Z"),
      lastConfirmedAt: null,
    });
    layoutRecordService.findById.mockResolvedValue(secondA);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId(
        "confirm",
        secondA.id,
        buildLayoutPostVersionToken(firstA.layoutLink, firstA.submittedAt),
      ),
    });

    await postService.handleButtonInteraction(interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("older layout link"),
    }));
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it.each([
    { guildId: "other-guild", channelId: "channel-1", messageId: "message-1" },
    { guildId: "guild-1", channelId: "other-channel", messageId: "message-1" },
    { guildId: "guild-1", channelId: "channel-1", messageId: "other-message" },
  ])("rejects scope mismatch %# before mutation", async (scope) => {
    const record = buildRecord();
    layoutRecordService.findById.mockResolvedValue(record);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId("link", record.id),
      ...scope,
    });

    await postService.handleButtonInteraction(interaction);

    expect(layoutRecordService.confirmSuccessfulOpening).not.toHaveBeenCalled();
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("rejects a forged or nonexistent layout ID safely", async () => {
    layoutRecordService.findById.mockResolvedValue(null);
    const { interaction } = makeInteraction({
      customId: buildLayoutPostCustomId("link", "missing-layout"),
    });

    await postService.handleButtonInteraction(interaction);

    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true }),
    );
  });

  it("auto-collapses a link post after the presentation timeout", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord({ title: null, imageUrl: null });
      layoutRecordService.findById.mockResolvedValue(record);
      const { interaction, message } = makeInteraction({
        customId: buildLayoutPostCustomId("link", record.id),
      });
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(interaction);
      await vi.advanceTimersByTimeAsync(100);

      expect(message.edit).toHaveBeenCalledTimes(1);
      expect(message.edit.mock.calls[0]?.[0].embeds).toEqual([]);
      expect(JSON.stringify(message.edit.mock.calls[0]?.[0])).not.toContain(record.layoutLink);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a CDN-backed native image embedded during automatic collapse", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord({
        imageUrl: null,
        discordChannelId: NATIVE_CHANNEL_ID,
      });
      layoutRecordService.findById.mockResolvedValue(record);
      const { interaction, message } = makeInteraction({
        customId: buildLayoutPostCustomId("link", record.id),
        channelId: NATIVE_CHANNEL_ID,
        attachments: { first: vi.fn(() => undefined) },
        embeds: [{ image: { url: NATIVE_ATTACHMENT_URL } }],
      });
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(interaction);
      await vi.advanceTimersByTimeAsync(100);

      const payload = message.edit.mock.calls[0]?.[0];
      expect(payload.embeds?.[0]?.toJSON().image?.url).toBe("attachment://native.png");
      expect(payload.files).toBeUndefined();
      expect(payload.attachments).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an embedded native image during automatic collapse", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord({ imageUrl: null });
      layoutRecordService.findById.mockResolvedValue(record);
      const { interaction, message } = makeInteraction({
        customId: buildLayoutPostCustomId("link", record.id),
        attachments: { first: vi.fn(() => undefined) },
        embeds: [{ image: { url: "attachment://embedded.png" } }],
      });
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(interaction);
      await vi.advanceTimersByTimeAsync(100);

      expect(message.edit.mock.calls[0]?.[0]?.embeds?.[0]?.toJSON().image?.url)
        .toBe("attachment://embedded.png");
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-collapses an Info post with an empty embed list after the presentation timeout", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord({ title: null, imageUrl: null });
      layoutRecordService.findById.mockResolvedValue(record);
      const { interaction, message } = makeInteraction({
        customId: buildLayoutPostCustomId("info", record.id),
      });
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(interaction);
      await vi.advanceTimersByTimeAsync(100);

      expect(message.edit).toHaveBeenCalledTimes(1);
      expect(message.edit.mock.calls[0]?.[0].embeds).toEqual([]);
      expect(JSON.stringify(message.edit.mock.calls[0]?.[0])).not.toContain(record.layoutLink);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the delayed edit when Close is clicked", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord();
      layoutRecordService.findById.mockResolvedValue(record);
      const first = makeInteraction({
        customId: buildLayoutPostCustomId("link", record.id),
      });
      const second = makeInteraction({
        customId: buildLayoutPostCustomId("close", record.id),
      });
      second.interaction.message = first.interaction.message;
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(first.interaction);
      await postService.handleButtonInteraction(second.interaction);
      await vi.advanceTimersByTimeAsync(100);

      expect(first.message.edit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the delayed edit when the layout is confirmed", async () => {
    vi.useFakeTimers();
    try {
      const record = buildRecord({ lastConfirmedAt: null });
      const confirmed = buildRecord({
        lastConfirmedAt: new Date("2026-08-25T00:00:00.000Z"),
        lastConfirmedByDiscordUserId: "clicker-1",
      });
      layoutRecordService.findById.mockResolvedValue(record);
      layoutRecordService.confirmSuccessfulOpening.mockResolvedValue(confirmed);
      const first = makeInteraction({
        customId: buildLayoutPostCustomId("link", record.id),
      });
      const second = makeInteraction({
        customId: buildLayoutPostCustomId(
          "confirm",
          record.id,
          buildLayoutPostVersionToken(record.layoutLink, record.submittedAt),
        ),
      });
      second.interaction.message = first.interaction.message;
      postService = new LayoutPostService({
        layoutService: layoutRecordService,
        autoCollapseDelayMs: 100,
      });

      await postService.handleButtonInteraction(first.interaction);
      await postService.handleButtonInteraction(second.interaction);
      await vi.advanceTimersByTimeAsync(100);

      expect(first.message.edit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

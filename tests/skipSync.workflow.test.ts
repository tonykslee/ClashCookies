import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedBuilder } from "discord.js";

// Real handlers, SkipSyncService and view rebuild over an in-memory database.
const store = vi.hoisted(() => ({
  history: [] as any[],
  syncTime: new Date("2026-12-04T14:00:00.000Z"),
}));

const prismaMock = vi.hoisted(() => {
  const matchesSkip = (row: any, where: any) =>
    where.matchType !== "SKIP" ||
    (row.matchType === "SKIP" &&
      row.syncNumber === where.syncNumber &&
      row.warStartTime.getTime() === where.warStartTime.getTime());
  const clan = { tag: "#HOME", name: "Home", shortName: "H", mailChannelId: null, mailConfig: null };
  const currentWar = { guildId: "guild-1", clanTag: "#HOME", state: "notInWar", matchType: null };
  const models: Record<string, Record<string, any>> = {
    scheduledSyncPost: {
      findFirst: async ({ where }: any) =>
        where.status.notIn ? { syncTime: store.syncTime } : null,
    },
    syncCycle: { findUnique: async () => ({ syncNumber: 598 }) },
    clanWarHistory: {
      findMany: async ({ where }: any) => store.history.filter((row) => matchesSkip(row, where)),
      findUnique: async () => null,
      create: async ({ data }: any) => {
        const row = { prepStartTime: null, ...data, warId: data.warId ?? 100 };
        store.history.push(row);
        return { warId: row.warId };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.history.length;
        store.history = store.history.filter((row) => !matchesSkip(row, where));
        return { count: before - store.history.length };
      },
    },
    currentWar: { findMany: async () => [currentWar], findUnique: async () => currentWar },
    trackedClan: {
      findMany: async () => [clan],
      findFirst: async () => clan,
      findUnique: async () => clan,
      update: async ({ data }: any) => Object.assign(clan, data),
    },
  };
  const fallback = (method: string) => async () =>
    method === "findMany" ? [] : method.startsWith("find") ? null : {};
  const client: any = new Proxy(
    {
      $queryRaw: async () => [],
      $executeRaw: async () => 1,
      $transaction: async (run: any) => run(client),
    } as Record<string, any>,
    {
      get(target, name: string) {
        if (name in target) return target[name];
        return new Proxy(models[name] ?? {}, {
          get: (model, method: string) => model[method] ?? fallback(method),
        });
      },
    },
  );
  return client;
});
vi.mock("../src/services/war-events/warIdAllocator", () => ({
  nextWarId: vi.fn(async () => undefined),
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import axios from "axios";
import {
  buildFwaMatchCopyComponentsForTest,
  clearFwaMatchCopyPayloadsForTest,
  handleFwaMatchSkipSyncActionButton,
  handleFwaMatchSkipSyncConfirmButton,
  handleFwaMatchSkipSyncUndoButton,
  setFwaMatchCopyPayloadForTest,
} from "../src/commands/Fwa";
import {
  parseMatchSkipSyncActionCustomId,
  parseMatchSkipSyncConfirmCustomId,
  parseMatchSkipSyncUndoCustomId,
} from "../src/commands/fwa/customIds";
import { CoCService } from "../src/services/CoCService";

const KEY = "flow-key";

type Message = { content?: string | null; embeds: any[]; components: any[] };

const buttonId = (message: Message, parse: (id: string) => unknown): string | undefined =>
  message.components
    .flatMap((row: any) => row.toJSON().components)
    .map((button: any) => button.custom_id as string)
    .find((id) => parse(id));

/** Press a button on an ephemeral message, which only the interaction may edit. */
async function press(handler: (i: any) => Promise<void>, message: Message, customId: string) {
  const replies: any[] = [];
  const edit = vi.fn().mockRejectedValue(new Error("Unknown Message"));
  const interaction = {
    customId,
    user: { id: "owner-1" },
    guildId: "guild-1",
    channelId: "channel-1",
    client: { channels: { fetch: vi.fn().mockResolvedValue(null) } },
    message: { ...message, edit },
    reply: vi.fn(async (sent: any) => void replies.push(sent)),
    followUp: vi.fn(async (sent: any) => {
      replies.push(sent);
      return { id: `notice-${replies.length}` };
    }),
    deferUpdate: vi.fn(async () => undefined),
    deleteReply: vi.fn(async () => undefined),
    // After deferUpdate this edits the pressed message; null content clears it.
    editReply: vi.fn(async (next: any) => void Object.assign(message, next)),
  };
  await handler(interaction as any);
  expect(edit).not.toHaveBeenCalled();
  return { replies, text: replies.map((sent) => sent.content).join(" | ") };
}

describe("SKIP Confirm and Undo on ephemeral messages", () => {
  beforeEach(() => {
    store.history = [];
    vi.stubEnv("COC_API_TOKEN", "test-token");
    vi.spyOn(CoCService.prototype, "getCurrentWar").mockResolvedValue({
      state: "notInWar",
    } as any);
    vi.spyOn(CoCService.prototype, "getClan").mockResolvedValue({ members: 50 } as any);
    vi.spyOn(axios, "get").mockResolvedValue({ status: 200, data: "<html></html>" } as any);
    clearFwaMatchCopyPayloadsForTest();
  });

  it("records, shows Undo, removes and offers SKIP again", async () => {
    const payload = {
      userId: "owner-1",
      guildId: "guild-1",
      includePostButton: false,
      currentScope: "single" as const,
      currentTag: "HOME",
      allianceView: { embed: new EmbedBuilder(), copyText: "" },
      allianceViewIsScoped: true,
      revisionDraftByTag: {},
      singleViews: {
        HOME: { embed: new EmbedBuilder(), copyText: "", skipSyncAction: { tag: "HOME" } },
      },
    };
    setFwaMatchCopyPayloadForTest(KEY, payload as any);
    const view: Message = {
      embeds: [{}],
      components: buildFwaMatchCopyComponentsForTest(payload as any, "owner-1", KEY, "embed"),
    };

    const asked = await press(
      handleFwaMatchSkipSyncActionButton,
      view,
      buttonId(view, parseMatchSkipSyncActionCustomId)!,
    );
    const prompt: Message = { embeds: [], ...asked.replies[0] };
    expect(prompt.content).toContain("Record SKIP for sync #598");

    const confirmed = await press(
      handleFwaMatchSkipSyncConfirmButton,
      prompt,
      buttonId(prompt, parseMatchSkipSyncConfirmCustomId)!,
    );
    expect(confirmed.text).toContain("SKIP confirmed for sync #598");
    expect(store.history).toHaveLength(1);
    // The prompt itself is now the updated clan view.
    expect(prompt.content).toBeNull();
    expect(prompt.embeds).toHaveLength(1);
    expect(buttonId(prompt, parseMatchSkipSyncConfirmCustomId)).toBeUndefined();
    expect(buttonId(prompt, parseMatchSkipSyncActionCustomId)).toBeUndefined();

    const undone = await press(
      handleFwaMatchSkipSyncUndoButton,
      prompt,
      buttonId(prompt, parseMatchSkipSyncUndoCustomId)!,
    );
    expect(undone.text).not.toContain("could not");
    expect(store.history).toEqual([]);
    expect(prompt.embeds).toHaveLength(1);
    expect(buttonId(prompt, parseMatchSkipSyncUndoCustomId)).toBeUndefined();
    expect(buttonId(prompt, parseMatchSkipSyncActionCustomId)).toBeDefined();
  });
});

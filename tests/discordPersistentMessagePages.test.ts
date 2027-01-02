import { describe, expect, it, vi } from "vitest";
import { reconcilePersistentDiscordMessagePages, withPersistentDiscordMessageLock } from "../src/services/DiscordPersistentMessagePages";

function harness(initialIds: string[]) {
  const messages = new Map(initialIds.map((id) => [id, { id }]));
  let nextId = 1;
  const edit = vi.fn(async () => undefined);
  const send = vi.fn(async () => {
    const message = { id: `new-${nextId++}` };
    messages.set(message.id, message);
    return message;
  });
  const remove = vi.fn(async (message: { id: string }) => { messages.delete(message.id); });
  const fetch = vi.fn(async (id: string) => messages.get(id) ?? null);
  return { messages, edit, send, remove, fetch };
}

describe("persistent Discord message page reconciliation", () => {
  it("serializes concurrent refresh and repost operations for one roster", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = withPersistentDiscordMessageLock("roster:r1", async () => {
      events.push("first:start");
      await firstGate;
      events.push("first:end");
    });
    const second = withPersistentDiscordMessageLock("roster:r1", async () => { events.push("second"); });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(["first:start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  it("keeps the primary ID stable and adds continuation messages in order", async () => {
    const h = harness(["primary"]);
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [], pages: [{ embeds: [{ description: "a" }] }, { embeds: [{ description: "b" }] }], ...h,
    });
    expect(result).toEqual({ ok: true, continuationIds: ["new-1"] });
    expect(h.edit.mock.calls.map((call) => call[1]?.embeds[0]?.description)).toEqual(["a"]);
    expect(h.send.mock.calls[0]?.[0]?.embeds[0]?.description).toBe("b");
    expect(h.messages.has("primary")).toBe(true);
  });

  it.each([
    ["one to four total pages", [] as string[], 4],
    ["two to five total pages", ["saved-1"], 5],
  ])("persists the complete ordered ID list for %s", async (_label, continuationIds, totalPages) => {
    const h = harness(["primary", ...continuationIds]);
    const persisted: string[][] = [];
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary",
      continuationIds,
      pages: Array.from({ length: totalPages }, (_, index) => ({ embeds: [{ description: `page-${index}` }] })),
      ...h,
      persistContinuationIds: async (ids) => { persisted.push([...ids]); },
    });
    const expectedIds = [...continuationIds, ...Array.from({ length: totalPages - continuationIds.length - 1 }, (_, index) => `new-${index + 1}`)];
    expect(result).toEqual({ ok: true, continuationIds: expectedIds });
    expect(persisted.at(-1)).toEqual(expectedIds);
    expect(h.messages.size).toBe(totalPages);
  });

  it("recovers after an intermediate ID write fails without leaving orphan pages", async () => {
    const h = harness(["primary"]);
    h.fetch.mockImplementation(async (id: string) => {
      const message = h.messages.get(id);
      if (!message) throw { code: 10008 };
      return message;
    });
    let durableIds: string[] = [];
    let persistCall = 0;
    const pages = Array.from({ length: 4 }, (_, index) => ({ embeds: [{ description: `page-${index}` }] }));
    const first = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [], pages, ...h,
      persistContinuationIds: async (ids) => {
        persistCall += 1;
        if (persistCall === 2) throw new Error("database write failed");
        durableIds = [...ids];
      },
    });
    expect(first).toEqual({ ok: false, reason: "operation_failed" });
    expect(durableIds).toEqual(["new-1"]);
    expect(h.messages.size).toBe(1);

    const retry = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [...durableIds], pages, ...h,
      persistContinuationIds: async (ids) => { durableIds = [...ids]; },
    });
    expect(retry).toEqual({ ok: true, continuationIds: ["new-3", "new-4", "new-5"] });
    expect(durableIds).toEqual(["new-3", "new-4", "new-5"]);
    expect([...h.messages.keys()]).toEqual(["primary", "new-3", "new-4", "new-5"]);
  });

  it("reuses continuation IDs loaded from durable state on a later process run", async () => {
    const h = harness(["primary"]);
    let durableIds: string[] = [];
    const first = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [],
      pages: [{ embeds: [{ description: "primary" }] }, { embeds: [{ description: "continued" }] }],
      ...h,
      persistContinuationIds: async (ids) => { durableIds = ids; },
    });
    expect(first).toEqual({ ok: true, continuationIds: ["new-1"] });
    expect(durableIds).toEqual(["new-1"]);

    const second = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [...durableIds],
      pages: [{ embeds: [{ description: "primary updated" }] }, { embeds: [{ description: "continued updated" }] }],
      ...h,
    });
    expect(second).toEqual({ ok: true, continuationIds: ["new-1"] });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.edit.mock.calls.at(-1)?.[1]?.embeds[0]?.description).toBe("continued updated");
  });

  it("reuses the needed continuation and deletes surplus messages when the roster shrinks", async () => {
    const h = harness(["primary", "extra-1", "extra-2"]);
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: ["extra-1", "extra-2"], pages: [{ embeds: [{ description: "only page" }] }, { embeds: [{ description: "remaining page" }] }], ...h,
    });
    expect(result).toEqual({ ok: true, continuationIds: ["extra-1"] });
    expect(h.remove).toHaveBeenCalledTimes(1);
    expect(h.messages.has("extra-2")).toBe(false);
  });

  it("returns failure and cleans newly created continuation messages when an operation fails", async () => {
    const h = harness(["primary"]);
    h.send.mockImplementationOnce(async () => {
      const message = { id: "created" };
      h.messages.set(message.id, message);
      return message;
    }).mockRejectedValueOnce(new Error("send failed"));
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [], pages: [{ embeds: [] }, { embeds: [] }, { embeds: [] }], ...h,
    });
    expect(result).toEqual({ ok: false, reason: "operation_failed" });
    expect(h.remove).toHaveBeenCalledWith({ id: "created" });
  });

  it.each([
    ["permission denied", { code: 50013 }],
    ["server error", { code: 500, status: 500 }],
    ["network ambiguity", { code: "ECONNRESET" }],
  ])("does not mutate or forget IDs after %s while fetching a continuation", async (_label, error) => {
    const h = harness(["primary", "continuation"]);
    h.fetch.mockImplementation(async (id: string) => {
      if (id === "continuation") throw error;
      return h.messages.get(id) ?? null;
    });
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: ["continuation"], pages: [{ embeds: [] }, { embeds: [] }], ...h,
    });
    expect(result).toEqual({ ok: false, reason: "fetch_ambiguous" });
    expect(h.edit).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("does not replace a missing middle page out of order or touch later pages", async () => {
    const h = harness(["primary", "page-1", "page-3"]);
    h.fetch.mockImplementation(async (id: string) => {
      const message = h.messages.get(id);
      if (!message) throw { code: 10008 };
      return message;
    });
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: ["page-1", "page-2", "page-3"],
      pages: [{ embeds: [] }, { embeds: [] }, { embeds: [] }, { embeds: [] }], ...h,
    });
    expect(result).toEqual({ ok: false, reason: "continuation_missing" });
    expect(h.edit).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("trims only a confirmed missing tail ID and durably saves the recovered order", async () => {
    const h = harness(["primary", "page-1"]);
    h.fetch.mockImplementation(async (id: string) => {
      const message = h.messages.get(id);
      if (!message) throw { code: 10008 };
      return message;
    });
    const persisted: string[][] = [];
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: ["page-1", "deleted-tail"],
      pages: [{ embeds: [] }, { embeds: [] }], ...h,
      persistContinuationIds: async (ids) => { persisted.push(ids); },
    });
    expect(result).toEqual({ ok: true, continuationIds: ["page-1"] });
    expect(persisted).toEqual([["page-1"]]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("persists each tail deletion so a later failure can resume from durable IDs", async () => {
    const h = harness(["primary", "page-1", "page-2", "page-3"]);
    const persisted: string[][] = [];
    h.remove.mockImplementationOnce(async (message: { id: string }) => { h.messages.delete(message.id); })
      .mockRejectedValueOnce(new Error("temporary delete failure"));
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: ["page-1", "page-2", "page-3"],
      pages: [{ embeds: [] }], ...h,
      persistContinuationIds: async (ids) => { persisted.push(ids); },
    });
    expect(result).toEqual({ ok: false, reason: "operation_failed" });
    expect(persisted).toEqual([["page-1", "page-2"]]);
    expect(h.messages.has("page-3")).toBe(false);
    expect(h.messages.has("page-2")).toBe(true);
  });

  it("cleans up a newly sent tail page when its durable ID write fails", async () => {
    const h = harness(["primary"]);
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: [], pages: [{ embeds: [] }, { embeds: [] }], ...h,
      persistContinuationIds: async () => { throw new Error("database write outcome unavailable"); },
    });
    expect(result).toEqual({ ok: false, reason: "operation_failed" });
    expect(h.remove).toHaveBeenCalledWith({ id: "new-1" });
    expect(h.messages.has("new-1")).toBe(false);
  });

  it("treats a fetch returning null as ambiguous, not as permission to replace", async () => {
    const h = harness(["primary"]);
    h.fetch.mockImplementation(async (id: string) => id === "primary" ? h.messages.get(id)! : null);
    const result = await reconcilePersistentDiscordMessagePages({
      primaryId: "primary", continuationIds: ["not-cached"], pages: [{ embeds: [] }, { embeds: [] }], ...h,
    });
    expect(result).toEqual({ ok: false, reason: "fetch_ambiguous" });
    expect(h.send).not.toHaveBeenCalled();
  });
});

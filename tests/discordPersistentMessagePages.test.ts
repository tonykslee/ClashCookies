import { describe, expect, it, vi } from "vitest";
import { reconcilePersistentDiscordMessagePages } from "../src/services/DiscordPersistentMessagePages";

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
});

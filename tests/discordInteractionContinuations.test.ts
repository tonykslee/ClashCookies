import { describe, expect, it, vi } from "vitest";
import { replaceInteractionContinuationMessages } from "../src/helper/discordInteractionContinuations";

describe("interaction continuation lifecycle", () => {
  it("retires old pages and returns only current page IDs", async () => {
    const send = vi.fn().mockResolvedValueOnce({ id: "new-1" }).mockResolvedValueOnce({ id: "new-2" });
    const retire = vi.fn().mockResolvedValue(undefined);
    const result = await replaceInteractionContinuationMessages({
      previousIds: ["old-1", "old-2"],
      pages: ["a", "b"],
      send,
      retire,
    });
    expect(result).toEqual(["new-1", "new-2"]);
    expect(retire.mock.calls).toEqual([["old-1"], ["old-2"]]);
  });

  it("retains a stale page when retirement fails and tracks new sends before a later send can fail", async () => {
    const sent: string[] = [];
    const send = vi.fn().mockResolvedValueOnce({ id: "new-1" }).mockRejectedValueOnce(new Error("followup failed"));
    await expect(replaceInteractionContinuationMessages({
      previousIds: ["old-1"], pages: ["a", "b"], send,
      retire: vi.fn().mockRejectedValue(new Error("webhook temporarily unavailable")),
      onMessageSent: (id) => sent.push(id),
    })).rejects.toThrow("followup failed");
    expect(sent).toEqual(["new-1"]);
  });

  it("retains an old page ID when its webhook edit fails", async () => {
    const result = await replaceInteractionContinuationMessages({
      previousIds: ["old-1", "old-2"], pages: [],
      send: vi.fn(),
      retire: vi.fn().mockRejectedValueOnce(new Error("network error")).mockResolvedValueOnce(undefined),
    });
    expect(result).toEqual(["old-1"]);
  });
});

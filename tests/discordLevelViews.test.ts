import { ComponentType, MessageFlags, type ContainerBuilder } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  buildDiscordLevelCustomId,
  parseDiscordLevelCustomId,
  renderDiscordLevelProgress,
  renderDiscordLevelEarn,
  renderDiscordLevelPresentInventory,
  renderDiscordLevelPresentOpened,
  type DiscordLevelEarnViewModel,
  type DiscordLevelProgressViewModel,
  type DiscordLevelPresentInventoryViewModel,
} from "../src/services/discordLeveling/views";

type Node = { type: number; content?: string; components?: Node[]; accessory?: Node; custom_id?: string; label?: string; disabled?: boolean; items?: Array<{ media?: { url?: string } }> };

function nodes(container: ContainerBuilder): Node[] {
  const walk = (node: Node): Node[] => [node, ...(node.components ?? []).flatMap(walk), ...(node.accessory ? walk(node.accessory) : [])];
  return walk(container.toJSON() as unknown as Node);
}

function textOf(payload: { components: ContainerBuilder[] }): string {
  return payload.components.flatMap((container) => nodes(container)).map((node) => node.content ?? "").join("\n");
}

const context = { guildId: "guild-1", ownerId: "member-1" };
const art = { filename: "duskit-128.png", data: Buffer.from("test image") };

describe("Discord leveling view custom IDs", () => {
  it("binds controls to the owner and rejects malformed or oversized IDs", () => {
    const id = buildDiscordLevelCustomId("open", context, "present-1");
    expect(parseDiscordLevelCustomId(id)).toEqual({ action: "open", guildId: "guild-1", ownerId: "member-1", resourceId: "present-1" });
    expect(parseDiscordLevelCustomId("dlevel:open:guild-1:member-2:present-1")?.ownerId).toBe("member-2");
    expect(parseDiscordLevelCustomId("dlevel:open:guild-1:member-1:bad:segment")).toBeNull();
    expect(() => buildDiscordLevelCustomId("open", { ...context, ownerId: "x".repeat(90) }, "present-1")).toThrow(RangeError);
  });
});

describe("private /level renderer", () => {
  const view: DiscordLevelProgressViewModel = {
    context,
    status: "available",
    level: 8,
    totalXp: 230n,
    progressXp: 10n,
    nextLevelXp: 50n,
    enrollment: "not-enrolled",
    leaderboard: { status: "disabled" },
  };

  it("shows guild-local progress without suggesting enrollment and is ephemeral Components V2", () => {
    const payload = renderDiscordLevelProgress(view);
    const text = textOf(payload);
    expect(payload.flags).toBe(MessageFlags.Ephemeral | MessageFlags.IsComponentsV2);
    expect(text).toContain("Level 8");
    expect(text).toContain("230 XP");
    expect(text).toContain("10 of 50 XP");
    expect(text).toContain("never enrolls you");
    expect(text).not.toContain("Leaderboard");
  });

  it("renders the guild leaderboard only when the enabled policy supplies rows", () => {
    const payload = renderDiscordLevelProgress({
      ...view,
      leaderboard: { status: "available", entries: [{ rank: 1, displayName: "Mooncat", level: 9, totalXp: 260n }] },
    });
    expect(textOf(payload)).toContain("Guild leaderboard");
    expect(textOf(payload)).toContain("Mooncat");
    expect(textOf(renderDiscordLevelProgress({ ...view, leaderboard: { status: "unavailable", reason: "Guild ranking is unavailable." } }))).toContain("Guild ranking is unavailable.");
  });

  it("fails closed when an activity snapshot does not match the frozen XP curve", () => {
    const payload = renderDiscordLevelProgress({ ...view, progressXp: 11n });
    expect(textOf(payload)).toContain("Level progress could not be verified right now.");
    expect(textOf(payload)).not.toContain("Level 8");
  });
});

describe("private /duskit Earn renderer", () => {
  const view: DiscordLevelEarnViewModel = {
    context,
    coinArt: art,
    leveling: { status: "enabled", cooldownSeconds: 120, curveLabel: "Next level: 10 + 5 × current level XP" },
    presents: { status: "enabled", enrolled: true, rewardMin: 1, rewardMax: 10, issuedThisWeek: 1, weeklyCap: 3, weekStart: new Date("2027-01-04T00:00:00Z") },
    earningHold: false,
  };

  it("shows owner-supplied rules, the separate weekly present cap, enrollment and the official coin asset", () => {
    const payload = renderDiscordLevelEarn(view);
    const text = textOf(payload);
    expect(payload.flags).toBe(MessageFlags.Ephemeral | MessageFlags.IsComponentsV2);
    expect(payload.files).toHaveLength(1);
    expect(nodes(payload.components[0]).some((node) => node.items?.some((item) => item.media?.url === "attachment://duskit-128.png"))).toBe(true);
    expect(text).toContain("120 seconds");
    expect(text).toContain("1–10 Duskits");
    expect(text).toContain("1 of 3 presents issued");
    expect(text).toContain("separate from routine earning limits");
    expect(text).toContain("Monday 00:00 UTC");
    expect(text).toContain("enrolled");
    expect(text).not.toContain("30-Duskit routine cap");
  });

  it("states the active earning hold and preserves unopened inventory", () => {
    const held = renderDiscordLevelEarn({ ...view, earningHold: true });
    expect(textOf(held)).toContain("Opening is paused while Dusk earnings are held");
    expect(textOf(held)).toContain("Unopened presents stay in your inventory");
  });

  it("fails closed for disabled or unavailable owners without displaying fabricated rules", () => {
    const disabled: DiscordLevelEarnViewModel = {
      ...view,
      leveling: { status: "disabled", explanation: "Leveling is off in this server." },
      presents: { status: "unavailable", explanation: "Present eligibility cannot be checked right now." },
    };
    const text = textOf(renderDiscordLevelEarn(disabled));
    expect(text).toContain("Leveling is off in this server.");
    expect(text).toContain("Present eligibility cannot be checked right now.");
    expect(text).not.toContain("120 seconds");
    expect(text).not.toContain("1–10 Duskits");
  });
});

describe("private present inventory and settlement views", () => {
  const view: DiscordLevelPresentInventoryViewModel = {
    context,
    coinArt: art,
    earningHold: false,
    issuedThisWeek: 1,
    weeklyCap: 3,
    weekStart: new Date("2027-01-04T00:00:00Z"),
    presents: [
      { id: "present-8", level: 8, state: "unopened", issuedAt: new Date("2027-01-05T12:00:00Z") },
      { id: "present-7", level: 7, state: "opened", issuedAt: new Date("2027-01-04T12:00:00Z"), openedAt: new Date("2027-01-04T12:05:00Z"), reward: 4 },
      { id: "present-6", level: 6, state: "pending" },
    ],
  };

  it("hides unopened rewards, shows approved present action and leaves pending rewards unrevealed", () => {
    const payload = renderDiscordLevelPresentInventory(view);
    const text = textOf(payload);
    const all = payload.components.flatMap((container) => nodes(container));
    expect(text).toContain("Level 8");
    expect(text).toContain("Reward hidden until you open it");
    expect(text).toContain("Level 7 present · opened");
    expect(text).toContain("4 Duskits credited.");
    expect(text).toContain("Its status is still being confirmed. No reward or opening action is available yet.");
    expect(text).toContain("1 of 3 presents issued");
    const open = all.find((node) => node.type === ComponentType.Button && node.label === "Open present");
    expect(open?.custom_id).toBe("dlevel:open:guild-1:member-1:present-8");
    expect(all.find((node) => node.type === ComponentType.Button && node.label === "Open present")?.disabled).toBe(false);
  });

  it("keeps the opening control disabled during a hold and retains the issued present", () => {
    const payload = renderDiscordLevelPresentInventory({ ...view, earningHold: true });
    expect(textOf(payload)).toContain("Opening is paused while Dusk earnings are held");
    expect(textOf(payload)).toContain("Level 8");
    expect(nodes(payload.components[0]).find((node) => node.type === ComponentType.Button && node.label === "Open present")?.disabled).toBe(true);
  });

  it("reveals only a settled reward and the actual before/after wallet values", () => {
    const payload = renderDiscordLevelPresentOpened({
      context,
      coinArt: art,
      level: 8,
      reward: 7,
      balanceBefore: 42,
      balanceAfter: 49,
      backControlId: buildDiscordLevelCustomId("list", context),
    });
    const text = textOf(payload);
    expect(text).toContain("+7 Duskits");
    expect(text).toContain("49 Duskits** (was 42)");
    expect(nodes(payload.components[0]).some((node) => node.type === ComponentType.Button && node.label === "Back to presents")).toBe(true);
  });

  it("does not reveal a reward when the settlement receipt is inconsistent", () => {
    const payload = renderDiscordLevelPresentOpened({
      context,
      coinArt: art,
      level: 8,
      reward: 7,
      balanceBefore: 42,
      balanceAfter: 48,
      backControlId: buildDiscordLevelCustomId("list", context),
    });
    expect(textOf(payload)).toContain("The opening result could not be confirmed");
    expect(textOf(payload)).not.toContain("+7 Duskits");
  });
});

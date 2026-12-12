import { describe, expect, it } from "vitest";
import {
  VIEW_CHARACTER_LIMIT,
  formatPanelList,
  formatPanelView,
  formatSettingsView,
  formatTypeView,
} from "../src/services/tickets/ticketConfigView";

const GUILD = "100000000000000001";
const defaults = {
  transcriptChannelId: "300000000000000001",
  transcriptViewerRoleIds: ["200000000000000001"],
  defaultEmbedColor: "#5865F2",
  nextNumber: 42,
};
const panel: any = {
  id: "p1",
  key: "main",
  channelId: "300000000000000003",
  title: "Support",
  description: "Pick one",
  imageUrl: null,
  messageChannelId: "300000000000000003",
  messageId: "400000000000000001",
};
const type = (extra: Record<string, unknown> = {}): any => ({
  id: "t1",
  key: "support",
  label: "General Support",
  panelId: "p1",
  panel,
  description: null,
  emoji: null,
  sortOrder: 0,
  enabled: true,
  categoryId: "300000000000000002",
  nameTemplate: "{number}-{type}-{username}",
  staffRoleIds: ["200000000000000001"],
  mentionRoleIds: [],
  mentionOpener: true,
  mentionHere: false,
  openingBody: "Hi",
  openingImageUrl: null,
  claimEnabled: true,
  recruitmentEnabled: false,
  transcriptChannelId: null,
  transcriptViewerRoleIds: [],
  ...extra,
});

describe("ticket configuration views", () => {
  it("labels unset values and inherited defaults for a bare type", () => {
    const text = formatTypeView(type(), { defaults, introEmbedCount: 0 });
    expect(text).toContain("Emoji: _unset_");
    expect(text).toContain("Description: _unset_");
    expect(text).toContain("(default)");
    expect(text).toContain("<#300000000000000001> (inherited default)");
    expect(text).toContain("<@&200000000000000001> (inherited default)");
    expect(text).toContain("legacy opening message");
  });

  it("labels explicit overrides and shows every saved field", () => {
    const text = formatTypeView(
      type({
        emoji: "<a:party:123456789012345678>",
        description: "Ask us",
        sortOrder: 7,
        nameTemplate: "t-{number}",
        mentionRoleIds: ["200000000000000002"],
        mentionHere: true,
        claimEnabled: false,
        recruitmentEnabled: true,
        transcriptChannelId: "300000000000000009",
        transcriptViewerRoleIds: ["200000000000000003"],
      }),
      { defaults, introEmbedCount: 2 },
    );
    expect(text).toContain("animated custom `party`");
    expect(text).toContain("order 7");
    expect(text).toContain("`t-{number}` (explicit)");
    expect(text).toContain("<@&200000000000000002>");
    expect(text).toContain("@here yes");
    expect(text).toContain("Claim button: off · recruitment onboarding: on");
    expect(text).toContain("2 embed(s)");
    expect(text).toContain("<#300000000000000009> (explicit override)");
    expect(text).toContain("<@&200000000000000003> (explicit override)");
  });

  it("says when setup is missing instead of inventing a destination", () => {
    expect(formatTypeView(type(), { defaults: null, introEmbedCount: 0 })).toContain("run `/ticket setup`");
    expect(formatSettingsView(null)).toContain("/ticket setup");
  });

  it("shows panel content, link, dropdown order and disabled types", () => {
    const types = [
      type({ id: "a", key: "alpha", sortOrder: 1, emoji: "🎫" }),
      type({ id: "b", key: "beta", sortOrder: 2, enabled: false }),
      type({ id: "c", key: "gamma", sortOrder: 3 }),
      type({ id: "d", key: "other", panelId: "p2" }),
    ];
    const text = formatPanelView(GUILD, panel, types, { menuEnabled: false, defaultEmbedColor: null });
    expect(text).toContain(`https://discord.com/channels/${GUILD}/300000000000000003/400000000000000001`);
    expect(text).toContain("1. `alpha` 🎫");
    expect(text).toContain("– `beta`");
    expect(text).toContain("disabled (not in dropdown)");
    expect(text).toContain("2. `gamma`");
    expect(text).not.toContain("other");
    expect(text).toContain("2 of 3 assigned");
    expect(text).toContain("disabled while ticket opening is unavailable");
    expect(text).toContain("Discord default");
    expect(formatPanelView(GUILD, { ...panel, messageId: null }, [], { menuEnabled: true, defaultEmbedColor: "#fff000" })).toContain(
      "not published yet",
    );
  });

  it("lists panels and the settings", () => {
    expect(formatPanelList(GUILD, [], [])).toContain("No ticket panels");
    const list = formatPanelList(GUILD, [panel, { ...panel, id: "p2", key: "alt", messageId: null }], [type()]);
    expect(list).toContain("`main`");
    expect(list).toContain("1/1 types enabled");
    expect(list).toContain("not published");
    const settings = formatSettingsView(defaults);
    expect(settings).toContain("#5865F2");
    expect(settings).toContain("<#300000000000000001>");
    expect(settings).toContain("Next ticket number: 42");
    expect(formatSettingsView({ ...defaults, defaultEmbedColor: null })).toContain("_unset_");
  });

  it("stays within Discord's message limit however much is configured", () => {
    const roles = Array.from({ length: 200 }, (_, i) => `2000000000000${String(i).padStart(5, "0")}`);
    const huge = type({ staffRoleIds: roles, mentionRoleIds: roles, description: "x".repeat(5000), label: "L".repeat(500) });
    const many = Array.from({ length: 25 }, (_, i) => type({ id: `t${i}`, key: `type${i}`, label: "Long label ".repeat(10) }));
    const outputs = [
      formatTypeView(huge, { defaults: { ...defaults, transcriptViewerRoleIds: roles }, introEmbedCount: 5 }),
      formatPanelView(GUILD, { ...panel, title: "T".repeat(300), description: "D".repeat(4000) }, many, { menuEnabled: true, defaultEmbedColor: null }),
      formatPanelList(GUILD, Array.from({ length: 200 }, (_, i) => ({ ...panel, id: `p${i}`, key: `panel${i}` })), many),
      formatSettingsView({ ...defaults, transcriptViewerRoleIds: roles }),
    ];
    for (const output of outputs) expect(output.length).toBeLessThanOrEqual(VIEW_CHARACTER_LIMIT + 100);
    expect(outputs[3]).toContain("not shown");
  });
});

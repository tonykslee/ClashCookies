import { ApplicationCommandOptionType, PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { autocompleteLayout, Layout, runLayoutBrowser } from "../src/commands/Layout";
import { injectVisibilityOptionsForTest } from "../src/listeners/ready";

const NOW = new Date("2026-12-28T00:00:00Z");
const link = (townHall: number, tag: string) =>
  `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townHall}%3AWB%3A${tag}`;
const entry = (townHall: number, tag: string, variant: string | null = null, extra: object = {}) => ({
  layoutId: tag,
  townHall,
  variant,
  layoutLink: link(townHall, tag),
  imageUrl: null,
  title: null,
  submittedAt: NOW,
  lastConfirmedAt: null,
  brokenAt: null,
  ...extra,
});
const collection = (name: string, layouts: ReturnType<typeof entry>[]) => ({
  id: name.toLowerCase(),
  name,
  category: "CWL" as const,
  fwaType: null,
  shared: false,
  visibleRoleIds: [],
  canEdit: false,
  layoutCount: layouts.length,
  townHalls: [...new Set(layouts.map((layout) => layout.townHall))].sort((a, b) => b - a),
  layouts: [...layouts].sort((a, b) => b.townHall - a.townHall),
});
const war = collection("War", [entry(18, "ring", "Ring"), entry(18, "island", "Island"), entry(16, "low")]);
const cwl = collection("cwl01-27", [entry(17, "cwl17"), entry(16, "cwl16")]);

function setup(options: { type?: string; th?: number; allowed?: boolean; list?: unknown[] } = {}) {
  const collector = { on: vi.fn() };
  const user = { id: "user-1" };
  const member = { roles: ["role-1"] };
  const memberPermissions = { has: (flag: bigint) => flag !== PermissionFlagsBits.Administrator };
  const interaction: any = {
    id: `browse-${++panels}`,
    guildId: "guild-1",
    user,
    member,
    memberPermissions,
    options: {
      getString: () => options.type ?? "war",
      getInteger: () => options.th ?? null,
      getFocused: () => "cwl",
    },
    deferReply: vi.fn(),
    editReply: vi.fn(),
    respond: vi.fn(),
    fetchReply: vi.fn(async () => ({ createMessageComponentCollector: () => collector })),
  };
  const collections = {
    listDetailsForViewer: vi.fn(async () => (options.list ?? [cwl, war]) as any),
    getLayoutPresentation: vi.fn(async () => null),
  };
  const deps = { collections, permissions: { canUseAnyTarget: async () => options.allowed ?? true }, now: () => NOW };
  const rendered = () => JSON.stringify(interaction.editReply.mock.calls.at(-1)![0].components[0].toJSON());
  const press = async (action: string, value: string, extra: object = {}) => {
    const customId = rendered().match(new RegExp(`layout-browse:${interaction.id}:\\d+:${action}(?=")`))?.[0];
    if (!customId) throw new Error(`no ${action} control in ${rendered()}`);
    const component = {
      customId,
      values: [value],
      guildId: "guild-1",
      user,
      member,
      memberPermissions,
      reply: vi.fn(),
      followUp: vi.fn(),
      deferUpdate: vi.fn(),
      ...extra,
    };
    await collector.on.mock.calls.find(([event]) => event === "collect")![1](component);
    return component;
  };
  return {
    interaction,
    collections,
    rendered,
    press,
    run: () => runLayoutBrowser({} as any, interaction, deps),
    deps,
  };
}
let panels = 0;

describe("/layout command shape", () => {
  it("takes a collection and an optional Town Hall, with no subcommands", () => {
    const registered = injectVisibilityOptionsForTest(Layout) as any;
    expect(registered.options.map((option: any) => [option.name, option.type, option.required])).toEqual([
      ["type", ApplicationCommandOptionType.String, true],
      ["th", ApplicationCommandOptionType.Integer, false],
    ]);
    expect(registered.options[0].autocomplete).toBe(true);
    expect(Layout.enforcedAudience).toBeUndefined();
  });
});

describe("/layout browser", () => {
  it("opens the highest Town Hall privately with one link button and reads with the member's roles", async () => {
    const browser = setup();
    await browser.run();

    expect(browser.interaction.deferReply).toHaveBeenCalledWith({ flags: expect.any(Number) });
    expect(browser.collections.listDetailsForViewer).toHaveBeenCalledWith({
      guildId: "guild-1",
      roleIds: ["role-1"],
      isAdmin: false,
    });
    const view = browser.rendered();
    expect(view).toContain("Town Hall 18, Ring");
    expect(view).toContain(link(18, "ring"));
    expect(view.match(/"style":5/g)).toHaveLength(1);
    expect(view).not.toMatch(/It opened|Not working/i);
  });

  it("swaps the base through the collection, Town Hall and variant menus", async () => {
    const browser = setup();
    await browser.run();

    await browser.press("variant", "island");
    expect(browser.rendered()).toContain("Town Hall 18, Island");
    await browser.press("th", "16");
    expect(browser.rendered()).toContain(link(16, "low"));
    expect(browser.rendered()).not.toContain(":variant");
    await browser.press("collection", "cwl01-27");
    expect(browser.rendered()).toContain(link(16, "cwl16"));
  });

  it("says when the asked collection or Town Hall is not there", async () => {
    const missing = setup({ type: "nope" });
    await missing.run();
    expect(missing.rendered()).toContain("That collection was not found.");
    const noTownHall = setup({ th: 12 });
    await noTownHall.run();
    expect(noTownHall.rendered()).toContain("This collection has no TH12 layout.");
    const empty = setup({ list: [] });
    await empty.run();
    expect(empty.rendered()).toContain("no layouts for you");
  });

  it("stops showing a collection the member can no longer see", async () => {
    const browser = setup();
    await browser.run();
    browser.collections.listDetailsForViewer.mockResolvedValue([cwl]);

    await browser.press("th", "16");
    expect(browser.rendered()).toContain("That collection was not found.");
    expect(browser.rendered()).not.toContain(link(16, "low"));
  });

  it("refuses other people and members without the permission", async () => {
    const denied = setup({ allowed: false });
    await denied.run();
    expect(denied.rendered()).toContain("do not have permission");
    expect(denied.collections.listDetailsForViewer).not.toHaveBeenCalled();

    const browser = setup();
    await browser.run();
    const component = await browser.press("th", "16", { user: { id: "someone-else" } });
    expect(component.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(browser.rendered()).toContain("Town Hall 18");
  });

  it("suggests only collections the member can see", async () => {
    const browser = setup();
    await autocompleteLayout(browser.interaction, browser.deps);
    expect(browser.interaction.respond).toHaveBeenCalledWith([
      { name: "cwl01-27 (CWL, TH16 to TH17)", value: "cwl01-27" },
    ]);
  });
});

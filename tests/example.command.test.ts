import { afterEach, describe, expect, it, vi } from "vitest";
import { Example, buildExampleEmbeds } from "../src/commands/Example";
import { LINK_LIST_EXAMPLE_FIXTURES } from "../src/commands/exampleFixtures";
import { injectVisibilityOptionsForTest } from "../src/listeners/ready";

describe("/example link-list previews", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("renders all three stable references through the shared link-list renderer", () => {
    expect(LINK_LIST_EXAMPLE_FIXTURES.map((fixture) => fixture.ref)).toEqual([
      "linklist-01",
      "linklist-02",
      "linklist-03",
    ]);
    const embeds = LINK_LIST_EXAMPLE_FIXTURES.map((fixture) => buildExampleEmbeds(fixture.ref));

    expect(embeds.every((entry) => entry?.[0]?.data.title?.includes("DEMO / SYNTHETIC"))).toBe(true);
    expect(embeds[0]?.[0]?.data.description).toContain("ACTUAL: complete synthetic snapshot");
    expect(embeds[0]?.[0]?.data.description).toMatch(/`\s*=`/);
    expect(embeds[1]?.[0]?.data.description).toContain("`+2`");
    expect(embeds[1]?.[0]?.data.description).toContain("`-2`");
    expect(embeds[2]?.[0]?.data.description).toContain("ACTUAL source unavailable");
    expect(embeds[2]?.[0]?.data.description).toContain("`?`");
    expect(buildExampleEmbeds("linklist-unknown")).toBeNull();
  });

  it("requires guild administrator permission and replies privately", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const denied: any = {
      inGuild: () => true,
      memberPermissions: { has: () => false },
      options: { getString: () => "linklist-01" },
      reply,
    };
    await Example.run({} as any, denied, {} as any);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("Only Discord administrators") }));

    const allowedReply = vi.fn().mockResolvedValue(undefined);
    const allowed: any = {
      inGuild: () => true,
      memberPermissions: { has: () => true },
      options: { getString: () => "linklist-01" },
      reply: allowedReply,
    };
    await Example.run({} as any, allowed, {} as any);
    expect(allowedReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, embeds: expect.any(Array) }));

    const unknownReply = vi.fn().mockResolvedValue(undefined);
    await Example.run({} as any, {
      inGuild: () => true,
      memberPermissions: { has: () => true },
      options: { getString: () => "bad-ref" },
      reply: unknownReply,
    } as any, {} as any);
    expect(unknownReply).toHaveBeenCalledWith(expect.objectContaining({
      ephemeral: true,
      content: expect.stringContaining("linklist-01`, `linklist-02`, `linklist-03"),
    }));
  });

  it("does not reveal autocomplete references to non-administrators", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    const denied: any = {
      inGuild: () => true,
      memberPermissions: { has: () => false },
      options: { getFocused: () => "linklist" },
      respond,
    };
    await Example.autocomplete?.(denied);
    expect(respond).toHaveBeenCalledWith([]);

    const adminRespond = vi.fn().mockResolvedValue(undefined);
    const admin: any = {
      inGuild: () => true,
      memberPermissions: { has: () => true },
      options: { getFocused: () => "linklist-0" },
      respond: adminRespond,
    };
    await Example.autocomplete?.(admin);
    expect(adminRespond).toHaveBeenCalledWith([
      { name: "linklist-01 — Typical Compo indicators", value: "linklist-01" },
      { name: "linklist-02 — Mixed surplus and deficit", value: "linklist-02" },
      { name: "linklist-03 — Missing or partial ACTUAL data", value: "linklist-03" },
    ]);
  });

  it("registers a required reference without visibility or channel-post controls", () => {
    const registered = injectVisibilityOptionsForTest(Example) as any;
    expect(registered.default_member_permissions).toBe("8");
    expect(registered.options.map((option: any) => option.name)).toEqual(["ref"]);
    expect(registered.options[0].autocomplete).toBe(true);
  });

  it("dispatches through the real slash listener without adding Post to Channel", async () => {
    vi.stubEnv("GUILD_ID", "guild-1");
    const { default: registerInteractionCreate } = await import("../src/listeners/interactionCreate");
    let interactionHandler: ((interaction: any) => Promise<void>) | undefined;
    const client: any = {
      on: (event: string, callback: (interaction: any) => Promise<void>) => {
        if (event === "interactionCreate") interactionHandler = callback;
      },
    };
    registerInteractionCreate(client, {} as any);
    const reply = vi.fn().mockResolvedValue(undefined);
    const interaction: any = {
      id: "example-interaction",
      commandName: "example",
      guildId: "guild-1",
      guild: { id: "guild-1", name: "Synthetic Guild" },
      user: { id: "admin-1", tag: "admin#0001" },
      deferred: false,
      replied: false,
      inGuild: () => true,
      memberPermissions: { has: () => true },
      member: { roles: ["admin-role"] },
      isAutocomplete: () => false,
      isButton: () => false,
      isUserSelectMenu: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => true,
      options: {
        data: [],
        getSubcommand: () => null,
        getSubcommandGroup: () => null,
        getString: (name: string) => (name === "ref" ? "linklist-01" : null),
      },
      reply,
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
    };
    expect(interactionHandler).toBeTypeOf("function");
    await interactionHandler!(interaction);

    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, embeds: expect.any(Array) }));
    expect(reply.mock.calls[0]?.[0]?.components).toBeUndefined();
  });
});

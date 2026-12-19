import { ApplicationCommandOptionType, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Ticket,
  handleTicketClaimButton,
  handleTicketCloseInteraction,
  handleTicketClosedControlInteraction,
  handleTicketModalSubmit,
  handleTicketPanelSelect,
  handleTicketTranscriptOpenButton,
  handleTicketUnscheduleButton,
  isTicketTranscriptOpenCustomId,
  isTicketClaimButtonCustomId,
  isTicketCloseCustomId,
  isTicketClosedControlCustomId,
  isTicketModalCustomId,
  isTicketPanelSelectCustomId,
  isTicketUnscheduleCustomId,
} from "../src/commands/Ticket";
import {
  COMMAND_PERMISSION_TARGETS,
  CommandPermissionService,
  getCommandTargetsFromInteraction,
} from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";
import { ticketCommandService } from "../src/services/tickets/TicketCommandService";
import { ticketSearchService } from "../src/services/tickets/TicketSearchService";
import { ticketEmbedService } from "../src/services/tickets/TicketEmbedService";
import { ticketConfigService } from "../src/services/tickets/TicketConfigService";
import { ticketLifecycleService } from "../src/services/tickets/TicketLifecycleService";
import { TicketConfigError } from "../src/services/tickets/ticketValidation";
import { GUILD_ID } from "./helpers/ticketFakes";

/** Purpose: list every `/ticket` subcommand as [group, subcommand]. */
function leafCommands(): Array<[string | null, string]> {
  return (Ticket.options ?? []).flatMap((option: any) =>
    option.type === ApplicationCommandOptionType.SubcommandGroup
      ? option.options.map((sub: any) => [option.name, sub.name] as [string, string])
      : [[null, option.name] as [null, string]],
  );
}

/** Purpose: build a modal submission from an admin or ordinary member. */
function modal(customId: string, isAdmin: boolean) {
  const values: Record<string, string> = {
    title: "T",
    body: "Hello {user}",
    description: "D",
    image: "",
    color: "#ff8800",
    thumbnail: "",
  };
  const interaction: any = {
    customId,
    guildId: GUILD_ID,
    guild: { id: GUILD_ID },
    user: { id: "user-1" },
    member: { roles: [] },
    memberPermissions: new PermissionsBitField(isAdmin ? PermissionsBitField.Flags.Administrator : 0n),
    inGuild: () => true,
    deferred: false,
    replied: false,
    fields: { getTextInputValue: (id: string) => values[id] ?? "" },
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(),
    reply: vi.fn(),
  };
  return interaction;
}

/** Purpose: a panel message whose fresh copy carries one dropdown row, as Discord returns it. */
function componentMessage() {
  const row = { toJSON: () => ({ type: 1, components: [{ type: 3, custom_id: "ticket:open:panel-1", placeholder: "Pick one" }] }) };
  const fresh: any = { id: "message-1", components: [row], edit: vi.fn(async () => undefined) };
  return { id: "message-1", edit: vi.fn(async () => undefined), fetch: vi.fn(async () => fresh), fresh };
}

/** Purpose: build a panel selection or claim click made by a member. */
function component(customId: string) {
  return {
    customId,
    values: ["type-1"],
    guildId: GUILD_ID,
    guild: { id: GUILD_ID },
    channelId: "channel-1",
    channel: { send: vi.fn(async () => undefined) },
    message: componentMessage(),
    user: { id: "user-1", username: "alice", globalName: "Alice", bot: false },
    member: { displayName: "Ally" },
    inGuild: () => true,
    reply: vi.fn(),
    update: vi.fn(),
    deferReply: vi.fn(),
    editReply: vi.fn(async () => undefined),
  } as any;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("/ticket permissions", () => {
  const staffSubcommands = ["ticket:search", "ticket:player:add", "ticket:player:remove", "ticket:add", "ticket:remove"];

  it("registers an administrator-default target for every configuration subcommand", async () => {
    const service = new CommandPermissionService({ get: vi.fn(async () => null) } as any);
    const member = modal("x", false);
    const configuration = leafCommands().filter(
      ([group, sub]) => !staffSubcommands.includes(group ? `ticket:${group}:${sub}` : `ticket:${sub}`),
    );
    expect(configuration).toHaveLength(leafCommands().length - staffSubcommands.length);
    for (const [group, sub] of configuration) {
      const targets = getCommandTargetsFromInteraction({
        commandName: "ticket",
        options: { getSubcommandGroup: () => group, getSubcommand: () => sub },
      } as any);
      const exact = group ? `ticket:${group}:${sub}` : `ticket:${sub}`;
      expect(COMMAND_PERMISSION_TARGETS).toContain(exact);
      expect(targets[0]).toBe(exact);
      await expect(service.canUseAnyTarget(targets, member)).resolves.toBe(false);
      await expect(service.canUseAnyTarget(targets, modal("x", true))).resolves.toBe(true);
    }
  });

  it.each(staffSubcommands)("lets non-administrators reach %s, which checks ticket roles itself", async (target) => {
    const [, first, second] = target.split(":");
    const targets = getCommandTargetsFromInteraction({
      commandName: "ticket",
      options: {
        getSubcommandGroup: () => (second ? first : null),
        getSubcommand: () => second ?? first,
      },
    } as any);
    const service = new CommandPermissionService({ get: vi.fn(async () => null) } as any);

    // The administrator-only `/ticket` target must not be inherited.
    expect(targets).toEqual([target]);
    await expect(service.canUseAnyTarget(targets, modal("x", false))).resolves.toBe(true);
  });
});

describe("/ticket staff commands", () => {
  /** Purpose: build a slash command invocation with the given options. */
  function slash(group: string | null, sub: string, options: Record<string, unknown>) {
    // Like discord.js, a required option that was not supplied is an error, not null.
    const read = (name: string, required?: boolean) => {
      const value = options[name] ?? null;
      if (required && value === null) throw new Error(`Required option "${name}" not found.`);
      return value;
    };
    // Assigned onto the same object, so deferring it is visible to the code under test.
    const interaction: any = Object.assign(modal("x", false), {
      channelId: "channel-1",
      showModal: vi.fn(),
      options: {
        getSubcommandGroup: () => group,
        getSubcommand: () => sub,
        getString: read,
        getInteger: read,
        getBoolean: read,
        getChannel: read,
      },
    });
    return interaction;
  }

  it("answers a search privately, linking saved transcripts without pinging anyone", async () => {
    vi.spyOn(ticketSearchService, "search").mockResolvedValue({
      more: false,
      hits: [
        {
          number: 12,
          typeLabel: "FWA Clan",
          status: "CLOSED",
          createdAt: new Date(0),
          openerUserId: "500000000000000001",
          openerUsername: "al_ice",
          openerDisplayName: "**Alice**",
          transcriptChannelId: "300000000000000001",
          transcriptMessageId: "900000000000000001",
          players: [{ playerTag: "#2QG2C08UP", playerName: "Chief" }],
        } as any,
      ],
    });
    const interaction = slash(null, "search", { query: "alice" });

    await Ticket.run({} as any, interaction, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    const reply = interaction.editReply.mock.calls[0][0];
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(reply.content).toContain("#12");
    expect(reply.content).toContain("#2QG2C08UP");
    expect(reply.content).toContain(`/channels/${GUILD_ID}/300000000000000001/900000000000000001`);
    expect(reply.content).not.toContain("**Alice**");
  });

  it("previews the whole intro privately using the real renderer and the guild default color", async () => {
    vi.spyOn(ticketEmbedService, "list").mockResolvedValue({
      type: { key: "apply", label: "Apply", openingBody: null },
      embeds: [
        { colorHex: null, title: null, description: null, imageUrl: "https://example.com/apply.png", thumbnailUrl: null },
        { colorHex: "#112233", title: "Hi {username}", description: "Read on", imageUrl: null, thumbnailUrl: "https://example.com/t.png" },
      ],
    } as any);
    vi.spyOn(ticketConfigService, "getGuildConfig").mockResolvedValue({ defaultEmbedColor: "#FF8800" } as any);
    const interaction = slash("embed", "preview", { key: "apply" });
    interaction.user = { id: "user-1", username: "user-1" };
    interaction.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.Administrator);

    await Ticket.run({} as any, interaction, {} as any);

    const reply = interaction.editReply.mock.calls[0][0];
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(reply.content).toContain("2 configured embed(s)");
    const json = reply.embeds.map((embed: any) => embed.toJSON());
    expect(json[0]).toMatchObject({ image: { url: "https://example.com/apply.png" }, color: 0xff8800 });
    expect(json[1]).toMatchObject({ title: "Hi user-1", color: 0x112233, footer: { text: "Ticket #1" } });
  });

  it("sets and clears the guild default embed color without any type key", async () => {
    const set = vi.spyOn(ticketConfigService, "setDefaultEmbedColor").mockResolvedValue({ defaultEmbedColor: "#FF8800" } as any);
    const interaction = slash("embed", "default", { color: "#ff8800" });
    interaction.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.Administrator);
    await Ticket.run({} as any, interaction, {} as any);
    expect(set).toHaveBeenCalledWith(GUILD_ID, "#ff8800");

    set.mockResolvedValue({ defaultEmbedColor: null } as any);
    const clear = slash("embed", "default", { color: "None" });
    clear.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.Administrator);
    await Ticket.run({} as any, clear, {} as any);
    expect(set).toHaveBeenLastCalledWith(GUILD_ID, null);
    expect(clear.editReply.mock.calls[0][0].content).toContain("cleared");
  });

  it("opens a prefilled editor for an existing panel, keeping its channel, and explains a missing one", async () => {
    vi.spyOn(ticketConfigService, "findPanel").mockResolvedValue({
      key: "main",
      channelId: "300000000000000003",
      title: "Apply here",
      description: "Pick one",
      imageUrl: null,
    } as any);
    const edit = slash("panel", "edit", { key: "main" });
    edit.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.Administrator);
    await Ticket.run({} as any, edit, {} as any);
    const form = edit.showModal.mock.calls[0][0].toJSON();
    expect(form.custom_id).toBe("ticket:modal:panel:edit:300000000000000003:main");
    expect(form.components[0].components[0].value).toBe("Apply here");

    vi.spyOn(ticketConfigService, "findPanel").mockResolvedValue(null);
    const missing = slash("panel", "edit", { key: "gone" });
    missing.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.Administrator);
    await Ticket.run({} as any, missing, {} as any);
    expect(missing.showModal).not.toHaveBeenCalled();
    expect(JSON.stringify(missing.editReply.mock.calls[0] ?? missing.reply.mock.calls[0])).toContain("No ticket panel");
  });

  it("opens the response editor when only a trigger is given", async () => {
    vi.spyOn(ticketCommandService, "find").mockResolvedValue(null);
    const interaction = slash("command", "set", { trigger: "WelcomeAK" });

    await Ticket.run({} as any, interaction, {} as any);

    expect(interaction.showModal.mock.calls[0][0].toJSON().custom_id).toBe("ticket:modal:command:!welcomeak");
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });

  it("gives private guidance instead of opening a modal for a bare ticket type edit", async () => {
    const requireType = vi.spyOn(ticketConfigService, "requireType").mockResolvedValue({ key: "support" } as any);
    const updateType = vi.spyOn(ticketConfigService, "updateType");
    const interaction = slash("type", "edit", { key: "support" });
    interaction.memberPermissions = new PermissionsBitField(PermissionsBitField.Flags.Administrator);

    await Ticket.run({} as any, interaction, {} as any);

    expect(requireType).toHaveBeenCalledWith(GUILD_ID, "support");
    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(updateType).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        allowedMentions: { parse: [] },
        content: expect.stringContaining("/ticket type view key:support"),
      }),
    );
    expect(interaction.reply.mock.calls[0][0].content).toContain("/ticket embed add key:support");
  });

  it("rechecks permission before saving a submitted command", async () => {
    vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
    const save = vi.spyOn(ticketCommandService, "save");
    const interaction = modal("ticket:modal:command:!welcome", false);

    await handleTicketModalSubmit(interaction);

    expect(save).not.toHaveBeenCalled();
    expect(interaction.editReply.mock.calls[0][0].content).toContain("do not have permission");
  });

  it("cancels a scheduled closure and removes the button", async () => {
    const cancel = vi.spyOn(ticketLifecycleService, "cancelScheduledClose").mockResolvedValue(true);
    const interaction = component("ticket:unschedule:ticket-1:1800000000000");

    expect(isTicketUnscheduleCustomId(interaction.customId)).toBe(true);
    expect(isTicketCloseCustomId(interaction.customId)).toBe(false);
    await handleTicketUnscheduleButton(interaction);

    expect(cancel.mock.calls[0]![0]).toMatchObject({
      ticketId: "ticket-1",
      userId: "user-1",
      channelId: "channel-1",
      closeAt: new Date(1800000000000),
    });
    expect(interaction.message.edit).toHaveBeenCalledWith({ components: [] });
    expect(interaction.channel.send).toHaveBeenCalledTimes(1);
  });

  it("leaves the button for others when someone may not cancel", async () => {
    vi.spyOn(ticketLifecycleService, "cancelScheduledClose").mockRejectedValue(new TicketConfigError("Only staff."));
    const interaction = component("ticket:unschedule:ticket-1:1800000000000");

    await handleTicketUnscheduleButton(interaction);

    expect(interaction.message.edit).not.toHaveBeenCalled();
    expect(interaction.editReply.mock.calls[0][0].content).toBe("Only staff.");
  });
});

describe("/ticket modal submissions", () => {
  it.each(["ticket:modal:message:type-1", "ticket:modal:panel:300000000000000003:main", "ticket:modal:embed:embed-1:5"])(
    "rechecks permission before saving %s",
    async (customId) => {
      vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
      const saveEmbedForm = vi.spyOn(ticketEmbedService, "saveForm");
      const setMessage = vi.spyOn(ticketConfigService, "setOpeningMessage");
      const savePanel = vi.spyOn(ticketConfigService, "savePanel");
      const interaction = modal(customId, false);

      await handleTicketModalSubmit(interaction);

      expect(setMessage).not.toHaveBeenCalled();
      expect(savePanel).not.toHaveBeenCalled();
      expect(saveEmbedForm).not.toHaveBeenCalled();
      expect(interaction.editReply.mock.calls[0][0].content).toContain("do not have permission");
    },
  );

  it("saves an administrator's panel using the channel and key in the form id", async () => {
    const savePanel = vi
      .spyOn(ticketConfigService, "savePanel")
      .mockResolvedValue({ key: "main", channelId: "300000000000000003", imageUrl: null } as any);
    const interaction = modal("ticket:modal:panel:300000000000000003:main", true);

    await handleTicketModalSubmit(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(savePanel.mock.calls[0][1]).toMatchObject({ key: "main", channelId: "300000000000000003" });
  });

  it("saves an administrator's whole intro embed form using the embed id and version in the form id", async () => {
    const save = vi
      .spyOn(ticketEmbedService, "saveForm")
      .mockResolvedValue({ type: { key: "support" }, embed: { position: 2 } } as any);
    const interaction = modal("ticket:modal:embed:embed-1:1700", true);

    await handleTicketModalSubmit(interaction);

    expect(save).toHaveBeenCalledWith(GUILD_ID, "embed-1", 1700, {
      title: "T",
      description: "D",
      colorHex: "#ff8800",
      imageUrl: "",
      thumbnailUrl: "",
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain("Saved intro embed 2");
  });

  it("passes the opening-message form version so a stale form is refused", async () => {
    const save = vi.spyOn(ticketConfigService, "setOpeningMessage").mockResolvedValue({ key: "support" } as any);
    await handleTicketModalSubmit(modal("ticket:modal:message:type-1:55", true));
    expect(save).toHaveBeenCalledWith(GUILD_ID, "type-1", { title: "T", body: "Hello {user}" }, 55);
  });

  it("shows an admin why an intro embed was rejected", async () => {
    vi.spyOn(ticketEmbedService, "saveForm").mockRejectedValue(new TicketConfigError("An embed needs a title."));
    const interaction = modal("ticket:modal:embed:embed-1", true);

    await handleTicketModalSubmit(interaction);

    expect(interaction.editReply.mock.calls[0][0].content).toBe("An embed needs a title.");
  });

  describe("panel forms are bound to the action that opened them", () => {
    const saved = { key: "main", channelId: "300000000000000003", imageUrl: null } as any;

    it.each([
      ["ticket:modal:panel:edit:300000000000000003:main", "ticket:panel:edit"],
      ["ticket:modal:panel:create:300000000000000003:main", "ticket:panel:create"],
      ["ticket:modal:panel:300000000000000003:main", "ticket:panel:create"],
    ])("checks %s against %s", async (customId, expected) => {
      const check = vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(false);
      const save = vi.spyOn(ticketConfigService, "savePanel").mockResolvedValue(saved);

      const interaction = modal(customId, true);
      await handleTicketModalSubmit(interaction);

      expect(check).toHaveBeenCalledWith([expected, "ticket"], interaction);
      expect(save).not.toHaveBeenCalled();
      expect(interaction.editReply.mock.calls[0][0].content).toContain("do not have permission");
    });

    it("saves an edit form only for a panel that exists", async () => {
      vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
      const save = vi.spyOn(ticketConfigService, "savePanel").mockResolvedValue(saved);
      vi.spyOn(ticketConfigService, "findPanel").mockResolvedValue(null);

      const missing = modal("ticket:modal:panel:edit:300000000000000003:main", true);
      await handleTicketModalSubmit(missing);
      expect(save).not.toHaveBeenCalled();
      expect(missing.editReply.mock.calls[0][0].content).toContain("No ticket panel");

      vi.spyOn(ticketConfigService, "findPanel").mockResolvedValue({ key: "main" } as any);
      await handleTicketModalSubmit(modal("ticket:modal:panel:edit:300000000000000003:main", true));
      expect(save).toHaveBeenCalledTimes(1);
    });
  });

  it("hides internal failure details", async () => {
    vi.spyOn(ticketConfigService, "setOpeningMessage").mockRejectedValue(new Error("connection string leaked"));
    const interaction = modal("ticket:modal:message:type-1", true);

    await handleTicketModalSubmit(interaction);

    const content = interaction.editReply.mock.calls[0][0].content;
    expect(content).toContain("Something went wrong");
    expect(content).not.toContain("connection string");
  });
});

describe("/ticket interactions", () => {
  it("routes its own custom ids", () => {
    expect(isTicketModalCustomId("ticket:modal:message:abc")).toBe(true);
    expect(isTicketPanelSelectCustomId("ticket:open:abc")).toBe(true);
    expect(isTicketPanelSelectCustomId("ticket:modal:message:abc")).toBe(false);
    expect(isTicketClaimButtonCustomId("ticket:claim:abc")).toBe(true);
    expect(isTicketClaimButtonCustomId("ticket:open:abc")).toBe(false);
    for (const id of ["ticket:close:abc", "ticket:close-confirm:abc", "ticket:close-cancel:abc"]) {
      expect(isTicketCloseCustomId(id)).toBe(true);
      expect(isTicketClaimButtonCustomId(id)).toBe(false);
    }
    expect(isTicketCloseCustomId("ticket:claim:abc")).toBe(false);
  });

  it("replies privately that opening is unavailable outside development", async () => {
    vi.stubEnv("POLLING_ENV", "prod");
    const open = vi.spyOn(ticketLifecycleService, "open");
    const interaction = component("ticket:open:panel-1");

    await handleTicketPanelSelect(interaction);

    expect(open).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ ephemeral: true, content: expect.stringContaining("No ticket was created") }),
    );
  });

  it("passes the clicked panel message to the lifecycle service and links the ticket privately", async () => {
    vi.stubEnv("POLLING_ENV", "dev");
    const open = vi
      .spyOn(ticketLifecycleService, "open")
      .mockResolvedValue({ outcome: "existing", number: 4, channelId: "channel-9" });
    const interaction = component("ticket:open:panel-1");

    await handleTicketPanelSelect(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(open.mock.calls[0]![0]).toMatchObject({
      panelId: "panel-1",
      typeId: "type-1",
      messageId: "message-1",
      channelId: "channel-1",
      opener: { id: "user-1", username: "alice", displayName: "Ally", bot: false },
    });
    expect(interaction.editReply.mock.calls[0][0].content).toContain("already have an open ticket");
    expect(interaction.editReply.mock.calls[0][0].content).toContain("<#channel-9>");
  });

  describe("dropdown reset", () => {
    const resets = (interaction: any) => interaction.message.fresh.edit.mock.calls;

    it.each([
      ["a created ticket", { outcome: "opened", number: 5, channelId: "channel-9" }, "Your ticket is ready"],
      ["an existing ticket", { outcome: "existing", number: 4, channelId: "channel-9" }, "already have an open ticket"],
      ["a ticket still provisioning", { outcome: "pending", number: 6, channelId: null }, "still being set up"],
    ])("resets the dropdown after %s", async (_name, result, text) => {
      vi.stubEnv("POLLING_ENV", "dev");
      vi.spyOn(ticketLifecycleService, "open").mockResolvedValue(result as any);
      const interaction = component("ticket:open:panel-1");
      await handleTicketPanelSelect(interaction);
      expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
      expect(interaction.editReply.mock.calls[0][0].content).toContain(text);
      // The same panel message, its own components only: nothing is recreated or republished.
      expect(interaction.message.fetch).toHaveBeenCalledTimes(1);
      expect(resets(interaction)).toHaveLength(1);
      expect(Object.keys(resets(interaction)[0][0])).toEqual(["components"]);
      expect(resets(interaction)[0][0].components[0].components[0]).toMatchObject({ custom_id: "ticket:open:panel-1" });
      expect(interaction.message.edit).not.toHaveBeenCalled();
      expect(interaction.channel.send).not.toHaveBeenCalled();
    });

    it("resets after a handled failure and still answers privately", async () => {
      vi.stubEnv("POLLING_ENV", "dev");
      vi.spyOn(ticketLifecycleService, "open").mockRejectedValue(new TicketConfigError("This ticket type is not available."));
      const interaction = component("ticket:open:panel-1");
      await handleTicketPanelSelect(interaction);
      expect(interaction.editReply.mock.calls[0][0].content).toContain("not available");
      expect(resets(interaction)).toHaveLength(1);
    });

    it("resets after an unexpected failure without leaking details", async () => {
      vi.stubEnv("POLLING_ENV", "dev");
      vi.spyOn(ticketLifecycleService, "open").mockRejectedValue(new Error("db password leaked"));
      const interaction = component("ticket:open:panel-1");
      await handleTicketPanelSelect(interaction);
      expect(interaction.editReply.mock.calls[0][0].content).not.toContain("leaked");
      expect(resets(interaction)).toHaveLength(1);
    });

    it("resets when opening is unavailable", async () => {
      vi.stubEnv("POLLING_ENV", "prod");
      const interaction = component("ticket:open:panel-1");
      await handleTicketPanelSelect(interaction);
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      expect(resets(interaction)).toHaveLength(1);
    });

    it("lets the same type be chosen again, once per selection, with duplicate protection left to the service", async () => {
      vi.stubEnv("POLLING_ENV", "dev");
      const open = vi
        .spyOn(ticketLifecycleService, "open")
        .mockResolvedValueOnce({ outcome: "opened", number: 5, channelId: "channel-9" })
        .mockResolvedValueOnce({ outcome: "existing", number: 5, channelId: "channel-9" });
      const first = component("ticket:open:panel-1");
      const second = component("ticket:open:panel-1");
      await handleTicketPanelSelect(first);
      await handleTicketPanelSelect(second);
      expect(open).toHaveBeenCalledTimes(2);
      expect(second.editReply.mock.calls[0][0].content).toContain("already have an open ticket");
      expect(resets(first)).toHaveLength(1);
      expect(resets(second)).toHaveLength(1);
    });

    it("does not let a failed reset change the member's reply", async () => {
      vi.stubEnv("POLLING_ENV", "dev");
      vi.spyOn(ticketLifecycleService, "open").mockResolvedValue({ outcome: "opened", number: 5, channelId: "channel-9" });
      const interaction = component("ticket:open:panel-1");
      interaction.message.fetch.mockRejectedValue(new Error("Missing Access"));
      await expect(handleTicketPanelSelect(interaction)).resolves.toBeUndefined();
      expect(interaction.editReply.mock.calls[0][0].content).toContain("Your ticket is ready");
    });

    it("re-reads the message so a concurrently republished panel is not overwritten with a stale copy", async () => {
      vi.stubEnv("POLLING_ENV", "dev");
      vi.spyOn(ticketLifecycleService, "open").mockResolvedValue({ outcome: "opened", number: 5, channelId: "channel-9" });
      const interaction = component("ticket:open:panel-1");
      const republished = { toJSON: () => ({ type: 1, components: [{ type: 3, custom_id: "ticket:open:panel-1", placeholder: "New menu" }] }) };
      interaction.message.fresh.components = [republished];
      await handleTicketPanelSelect(interaction);
      expect(resets(interaction)[0][0].components[0].components[0].placeholder).toBe("New menu");
    });
  });

  it("disables the button and announces a successful claim without pinging", async () => {
    vi.spyOn(ticketLifecycleService, "claim").mockResolvedValue({
      outcome: "claimed",
      ticket: { id: "ticket-1", number: 4, claimedByUserId: "user-1" } as any,
    });
    const interaction = component("ticket:claim:ticket-1");

    await handleTicketClaimButton(interaction);

    const [claim, close] = interaction.message.edit.mock.calls[0][0].components[0].toJSON().components;
    expect(claim).toMatchObject({ disabled: true, label: "Claimed" });
    expect(close).toMatchObject({ custom_id: "ticket:close:ticket-1", label: "Close" });
    expect(interaction.channel.send).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [] } }));
    expect(interaction.editReply.mock.calls[0][0].content).toContain("You claimed ticket #4");
  });

  it("keeps the recruitment buttons when the claim updates the controls", async () => {
    vi.spyOn(ticketLifecycleService, "claim").mockResolvedValue({
      outcome: "claimed",
      ticket: { id: "ticket-1", number: 4, claimedByUserId: "user-1" } as any,
    });
    const interaction = component("ticket:claim:ticket-1");
    const recruitmentRow = { toJSON: () => ({ type: 1, components: [{ custom_id: "ticket:rec:done:ticket-1" }] }) };
    interaction.message.components = [{ toJSON: () => ({ type: 1, components: [] }) }, recruitmentRow];

    await handleTicketClaimButton(interaction);

    const components = interaction.message.edit.mock.calls[0][0].components;
    expect(components).toHaveLength(2);
    expect(components[1]).toEqual({ type: 1, components: [{ custom_id: "ticket:rec:done:ticket-1" }] });
  });

  it("changes nothing visible when a claim is rejected", async () => {
    vi.spyOn(ticketLifecycleService, "claim").mockRejectedValue(
      new TicketConfigError("Only this ticket's staff can claim it."),
    );
    const interaction = component("ticket:claim:ticket-1");

    await handleTicketClaimButton(interaction);

    expect(interaction.message.edit).not.toHaveBeenCalled();
    expect(interaction.channel.send).not.toHaveBeenCalled();
    expect(interaction.editReply.mock.calls[0][0].content).toContain("Only this ticket's staff");
  });

  it("asks for confirmation privately before closing anything", async () => {
    const authorize = vi
      .spyOn(ticketLifecycleService, "authorizeSoftClose")
      .mockResolvedValue({ id: "ticket-1", number: 4 } as any);
    const close = vi.spyOn(ticketLifecycleService, "softClose");
    const terminal = vi.spyOn(ticketLifecycleService, "close");
    const interaction = component("ticket:close:ticket-1");

    await handleTicketCloseInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(authorize.mock.calls[0]![0]).toMatchObject({ ticketId: "ticket-1", messageId: "message-1" });
    expect(close).not.toHaveBeenCalled();
    expect(terminal).not.toHaveBeenCalled();
    expect(interaction.editReply.mock.calls[0][0].content).toMatch(/nothing is deleted/);
    const ids = interaction.editReply.mock.calls[0][0].components[0].toJSON().components.map((c: any) => c.custom_id);
    expect(ids).toEqual(["ticket:close-confirm:ticket-1", "ticket:close-cancel:ticket-1"]);
  });

  it("offers no confirmation to someone who may not close", async () => {
    vi.spyOn(ticketLifecycleService, "authorizeSoftClose").mockRejectedValue(new TicketConfigError("Only staff."));
    const interaction = component("ticket:close:ticket-1");

    await handleTicketCloseInteraction(interaction);

    expect(interaction.editReply.mock.calls[0][0]).toMatchObject({ content: "Only staff.", components: [] });
  });

  it("closes on confirmation, even though the reply disappears with the channel", async () => {
    const close = vi.spyOn(ticketLifecycleService, "softClose").mockResolvedValue({ outcome: "closed", number: 4 });
    const terminal = vi.spyOn(ticketLifecycleService, "close");
    const interaction = component("ticket:close-confirm:ticket-1");
    interaction.editReply = vi.fn(async () => {
      throw new Error("Unknown Channel");
    });

    await expect(handleTicketCloseInteraction(interaction)).resolves.toBeUndefined();

    expect(close.mock.calls[0]![0]).toMatchObject({ ticketId: "ticket-1", userId: "user-1", channelId: "channel-1" });
    expect(terminal).not.toHaveBeenCalled();
  });

  it("routes the closed-state buttons, not the opening Close button, to their own handler", () => {
    for (const id of ["ticket:reopen:t:1", "ticket:delete:t:1", "ticket:delete-confirm:t:1", "ticket:delete-cancel:t:1"]) {
      expect(isTicketClosedControlCustomId(id)).toBe(true);
      expect(isTicketCloseCustomId(id)).toBe(false);
    }
    expect(isTicketClosedControlCustomId("ticket:close:t")).toBe(false);
  });

  it("reopens from the closed-state message with the stamp it carries", async () => {
    const reopen = vi.spyOn(ticketLifecycleService, "reopen").mockResolvedValue({ outcome: "reopened", number: 4, controlsRestored: true });
    const interaction = component("ticket:reopen:ticket-1:1700000000000");

    await handleTicketClosedControlInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(reopen.mock.calls[0]![0]).toMatchObject({ ticketId: "ticket-1", stamp: 1700000000000, userId: "user-1", channelId: "channel-1" });
    expect(interaction.editReply.mock.calls[0][0].content).toBe("Ticket #4 is open again.");
  });

  it("tells staff when the original buttons could not be restored, and a stale or unauthorized press why", async () => {
    vi.spyOn(ticketLifecycleService, "reopen").mockResolvedValueOnce({ outcome: "reopened", number: 4, controlsRestored: false });
    const first = component("ticket:reopen:ticket-1:1");
    await handleTicketClosedControlInteraction(first);
    expect(first.editReply.mock.calls[0][0].content).toContain("could not be restored");

    vi.spyOn(ticketLifecycleService, "reopen").mockRejectedValueOnce(new TicketConfigError("Only this ticket's staff can reopen it."));
    const denied = component("ticket:reopen:ticket-1:1");
    await handleTicketClosedControlInteraction(denied);
    expect(denied.editReply.mock.calls[0][0].content).toBe("Only this ticket's staff can reopen it.");
  });

  it("asks staff to confirm Delete Ticket before deleting, and offers nothing to anyone else", async () => {
    const authorize = vi.spyOn(ticketLifecycleService, "authorizeClosedControl").mockResolvedValue({ id: "ticket-1", number: 4 } as any);
    const remove = vi.spyOn(ticketLifecycleService, "deleteClosed");
    const interaction = component("ticket:delete:ticket-1:1700000000000");

    await handleTicketClosedControlInteraction(interaction);

    expect(authorize).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    const ids = interaction.editReply.mock.calls[0][0].components[0].toJSON().components.map((c: any) => c.custom_id);
    expect(ids).toEqual(["ticket:delete-confirm:ticket-1:1700000000000", "ticket:delete-cancel:ticket-1:1700000000000"]);

    authorize.mockRejectedValueOnce(new TicketConfigError("Only this ticket's staff can delete it."));
    const outsider = component("ticket:delete:ticket-1:1700000000000");
    await handleTicketClosedControlInteraction(outsider);
    expect(outsider.editReply.mock.calls[0][0]).toMatchObject({ content: "Only this ticket's staff can delete it.", components: [] });
  });

  it("deletes only on confirmation, and deletes nothing on cancel", async () => {
    const remove = vi.spyOn(ticketLifecycleService, "deleteClosed").mockResolvedValue({ outcome: "closed", number: 4 });
    const confirm = component("ticket:delete-confirm:ticket-1:1700000000000");
    confirm.editReply = vi.fn(async () => {
      throw new Error("Unknown Channel"); // the channel, and this reply, are gone
    });
    await expect(handleTicketClosedControlInteraction(confirm)).resolves.toBeUndefined();
    expect(remove.mock.calls[0]![0]).toMatchObject({ ticketId: "ticket-1", stamp: 1700000000000 });

    remove.mockClear();
    const cancel = component("ticket:delete-cancel:ticket-1:1700000000000");
    await handleTicketClosedControlInteraction(cancel);
    expect(remove).not.toHaveBeenCalled();
    expect(cancel.update).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
  });

  it("closes nothing on cancel", async () => {
    const close = vi.spyOn(ticketLifecycleService, "close");
    const interaction = component("ticket:close-cancel:ticket-1");

    await handleTicketCloseInteraction(interaction);

    expect(close).not.toHaveBeenCalled();
    expect(interaction.update).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
  });

  it("declares options within Discord's limits with required options first", () => {
    const walk = (options: any[]) => {
      expect(options.length).toBeLessThanOrEqual(25);
      for (const option of options) {
        expect(option.name).toMatch(/^[a-z0-9-]{1,32}$/);
        expect(option.description.length).toBeGreaterThan(0);
        expect(option.description.length).toBeLessThanOrEqual(100);
        if (option.options) walk(option.options);
      }
      const required = options.map((option) => Boolean(option.required));
      expect(required).toEqual([...required].sort((a, b) => Number(b) - Number(a)));
    };
    walk(Ticket.options ?? []);
  });
});

describe("Download Transcript button", () => {
  /** Purpose: a button press on an archive message. */
  function press(customId = "ticket:transcript-open:row1") {
    return {
      customId,
      guild: { id: GUILD_ID },
      user: { id: "500" },
      inGuild: () => true,
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
    } as any;
  }

  it("recognizes only its own buttons", () => {
    expect(isTicketTranscriptOpenCustomId("ticket:transcript-open:x")).toBe(true);
    expect(isTicketTranscriptOpenCustomId("ticket:claim:x")).toBe(false);
  });

  it("replies privately with a fresh link button after re-checking access", async () => {
    const resolve = vi.spyOn(ticketSearchService, "resolveTranscriptLink").mockResolvedValue({
      number: 7,
      url: "https://cdn.discordapp.com/attachments/1/2/t.html?ex=1",
      name: "t.html",
    });
    const interaction = press();

    await handleTicketTranscriptOpenButton(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(resolve).toHaveBeenCalledWith(interaction.guild, "500", "row1");
    const reply = interaction.editReply.mock.calls[0][0];
    expect(reply.components[0].toJSON().components[0]).toMatchObject({ style: 5, url: expect.stringContaining("t.html") });
  });

  it("shows only the refusal, with no link, when access is denied", async () => {
    vi.spyOn(ticketSearchService, "resolveTranscriptLink").mockRejectedValue(new TicketConfigError("That transcript is not available to you, or no longer exists."));
    const interaction = press();

    await handleTicketTranscriptOpenButton(interaction);

    const reply = interaction.editReply.mock.calls[0][0];
    expect(reply.content).toContain("not available");
    expect(reply.components).toBeUndefined();
  });
});

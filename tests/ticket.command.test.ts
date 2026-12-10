import { ApplicationCommandOptionType, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Ticket,
  handleTicketClaimButton,
  handleTicketCloseInteraction,
  handleTicketModalSubmit,
  handleTicketPanelSelect,
  isTicketClaimButtonCustomId,
  isTicketCloseCustomId,
  isTicketModalCustomId,
  isTicketPanelSelectCustomId,
} from "../src/commands/Ticket";
import {
  COMMAND_PERMISSION_TARGETS,
  CommandPermissionService,
  getCommandTargetsFromInteraction,
} from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";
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
  const values: Record<string, string> = { title: "T", body: "Hello {user}", description: "D", image: "" };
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

/** Purpose: build a panel selection or claim click made by a member. */
function component(customId: string) {
  return {
    customId,
    values: ["type-1"],
    guildId: GUILD_ID,
    guild: { id: GUILD_ID },
    channelId: "channel-1",
    channel: { send: vi.fn(async () => undefined) },
    message: { id: "message-1", edit: vi.fn(async () => undefined) },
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
  it("registers an administrator-default target for every subcommand", async () => {
    const service = new CommandPermissionService({ get: vi.fn(async () => null) } as any);
    const member = modal("x", false);
    for (const [group, sub] of leafCommands()) {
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
});

describe("/ticket modal submissions", () => {
  it.each(["ticket:modal:message:type-1", "ticket:modal:panel:300000000000000003:main"])(
    "rechecks permission before saving %s",
    async (customId) => {
      vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
      const setMessage = vi.spyOn(ticketConfigService, "setOpeningMessage");
      const savePanel = vi.spyOn(ticketConfigService, "savePanel");
      const interaction = modal(customId, false);

      await handleTicketModalSubmit(interaction);

      expect(setMessage).not.toHaveBeenCalled();
      expect(savePanel).not.toHaveBeenCalled();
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
      .spyOn(ticketLifecycleService, "authorizeClose")
      .mockResolvedValue({ id: "ticket-1", number: 4 } as any);
    const close = vi.spyOn(ticketLifecycleService, "close");
    const interaction = component("ticket:close:ticket-1");

    await handleTicketCloseInteraction(interaction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(authorize.mock.calls[0]![0]).toMatchObject({ ticketId: "ticket-1", messageId: "message-1" });
    expect(close).not.toHaveBeenCalled();
    const ids = interaction.editReply.mock.calls[0][0].components[0].toJSON().components.map((c: any) => c.custom_id);
    expect(ids).toEqual(["ticket:close-confirm:ticket-1", "ticket:close-cancel:ticket-1"]);
  });

  it("offers no confirmation to someone who may not close", async () => {
    vi.spyOn(ticketLifecycleService, "authorizeClose").mockRejectedValue(new TicketConfigError("Only staff."));
    const interaction = component("ticket:close:ticket-1");

    await handleTicketCloseInteraction(interaction);

    expect(interaction.editReply.mock.calls[0][0]).toMatchObject({ content: "Only staff.", components: [] });
  });

  it("closes on confirmation, even though the reply disappears with the channel", async () => {
    const close = vi.spyOn(ticketLifecycleService, "close").mockResolvedValue({ outcome: "closed", number: 4 });
    const interaction = component("ticket:close-confirm:ticket-1");
    interaction.editReply = vi.fn(async () => {
      throw new Error("Unknown Channel");
    });

    await expect(handleTicketCloseInteraction(interaction)).resolves.toBeUndefined();

    expect(close.mock.calls[0]![0]).toMatchObject({ ticketId: "ticket-1", userId: "user-1", channelId: "channel-1" });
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

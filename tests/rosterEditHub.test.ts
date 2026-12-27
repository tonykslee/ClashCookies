import { ApplicationCommandOptionType, type Client, ComponentType, MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** One stored roster, updated the way Prisma does: a `where` that no longer matches raises P2025. */
const store = vi.hoisted(() => ({ roster: {} as Record<string, any> }));
const prismaMock = vi.hoisted(() => {
  const equal = (a: any, b: any) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
  return {
    $queryRaw: vi.fn(),
    cwlTrackedClan: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    trackedClan: { findMany: vi.fn().mockResolvedValue([]) },
    raidTrackedClan: { findMany: vi.fn().mockResolvedValue([]) },
    fwaClanMemberCurrent: { findFirst: vi.fn() },
    roster: {
      findFirst: vi.fn(async ({ where }: any) =>
        where.id === store.roster.id && where.guildId === store.roster.guildId ? { ...store.roster } : null,
      ),
      findUnique: vi.fn(async () => ({ ...store.roster })),
      update: vi.fn(async ({ where, data }: any) => {
        for (const [key, value] of Object.entries(where)) {
          if (!equal(store.roster[key], value)) throw Object.assign(new Error("not found"), { code: "P2025" });
        }
        Object.assign(store.roster, data);
        return { ...store.roster };
      }),
    },
  };
});

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { handleRosterEditHubInteraction, Roster } from "../src/commands/Roster";
import {
  HUB_FIELDS,
  HUB_TABS,
  isRosterEditHubPayload,
} from "../src/commands/RosterEditHubView";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { rosterService } from "../src/services/RosterService";
import * as rosterRoleSyncService from "../src/services/RosterRoleSyncService";

const USER = "111111111111111111";
const GUILD = "222222222222222222";
const ROSTER_ID = "cm1234567890abcdefghijklm";
const ROLE = "333333333333333333";

function baseRoster(overrides: Record<string, unknown> = {}) {
  return {
    id: ROSTER_ID,
    guildId: GUILD,
    rosterType: "CWL",
    rosterCategory: null,
    title: "Dusk Vanguard",
    clanTag: "#2QPLY8GV",
    startsAt: null,
    endsAt: new Date("2027-01-01T08:00:00Z"),
    visitorSignupOpensAt: null,
    timezone: "UTC",
    displayTimezone: "UTC",
    maxMembers: 30,
    maxAccountsPerUser: 2,
    minTownhall: 15,
    maxTownhall: 18,
    minimumWeight: null,
    maximumWeight: 175000,
    requiredSignupRoleId: null,
    noRoleSignupLimit: 3,
    rosterRoleId: ROLE,
    allowMultiSignup: true,
    sortBy: null,
    displayColumns: null,
    importMembers: false,
    postButtonMode: "standard",
    lifecycleState: "OPEN",
    postedChannelId: "444444444444444444",
    postedMessageId: "555555555555555555",
    postedMessageUrl: null,
    postedAt: null,
    createdByDiscordUserId: null,
    updatedByDiscordUserId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

const message = { edit: vi.fn().mockResolvedValue(undefined) };
const client = { channels: { fetch: vi.fn() } } as unknown as Client;

let allowed: (target: string) => boolean;
let signups: number;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("GUILD_ID", GUILD);
  prismaMock.roster.update.mockClear();
  for (const table of [prismaMock.cwlTrackedClan, prismaMock.trackedClan, prismaMock.raidTrackedClan]) {
    table.findMany.mockResolvedValue([]);
  }
  vi.mocked(client.channels.fetch).mockResolvedValue({
    isTextBased: () => true,
    messages: { fetch: async () => message },
  } as any);
  message.edit.mockReset().mockResolvedValue(undefined);
  store.roster = baseRoster();
  allowed = () => true;
  signups = 22;
  vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockImplementation(async (targets) =>
    targets.every((target) => allowed(target)),
  );
  vi.spyOn(rosterService, "getRosterView").mockImplementation(
    async () => ({ roster: { ...store.roster }, clanDisplayName: "Vanguard", totalSignupCount: signups }) as any,
  );
  const embed = { embed: {}, components: [] } as any;
  vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue(embed);
  vi.spyOn(rosterService, "refreshRosterSignupPayload").mockResolvedValue(embed);
  vi.spyOn(rosterRoleSyncService, "syncRosterRoleAssignments").mockResolvedValue(undefined);
});

function component(customId: string, extra: Record<string, unknown> = {}) {
  const interaction: any = {
    customId,
    client,
    guildId: GUILD,
    guild: null,
    user: { id: USER },
    deferred: false,
    replied: false,
    deferUpdate: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    showModal: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
  return interaction;
}

const press = async (customId: string, extra: Record<string, unknown> = {}) => {
  const interaction = component(customId, extra);
  await handleRosterEditHubInteraction(interaction, {} as any);
  return interaction;
};

const id = (action: string, ...rest: string[]) => ["roster-hub", action, USER, ROSTER_ID, ...rest].join(":");

/** Opens one row's modal through its button and returns the modal as Discord would receive it. */
async function openModal(field: string) {
  const interaction = await press(id("edit", field));
  expect(interaction.deferUpdate).not.toHaveBeenCalled();
  return interaction.showModal.mock.calls[0][0].toJSON();
}

type Entry = { text?: string; select?: string; role?: string | null };

async function submit(customId: string, entries: Record<string, Entry>) {
  const fields = {
    fields: new Map(
      Object.entries(entries).map(([key, entry]) => [
        key,
        entry.select === undefined ? { value: entry.text } : { values: [entry.select] },
      ]),
    ),
    getTextInputValue: (key: string) => entries[key].text ?? "",
    getStringSelectValues: (key: string) => [entries[key].select ?? ""],
    getSelectedRoles: (key: string) =>
      entries[key].role ? { first: () => ({ id: entries[key].role }) } : null,
  };
  return press(customId, { fields });
}

async function edit(field: string, entries: Record<string, Entry>) {
  const modal = await openModal(field);
  return submit(modal.custom_id, entries);
}

const shown = (interaction: any) => JSON.stringify(interaction.editReply.mock.calls.at(-1)?.[0]);

function count(component: any): number {
  return 1 + (component.components ?? []).reduce((sum: number, c: any) => sum + count(c), 0) + (component.accessory ? 1 : 0);
}

describe("/roster edit settings panel", () => {
  it("opens from the command when only the roster is given, without writing", async () => {
    const editReply = vi.fn().mockResolvedValue(undefined);
    await Roster.run(client, {
      guildId: GUILD,
      user: { id: USER },
      inGuild: () => true,
      deferReply: vi.fn(),
      editReply,
      options: {
        getSubcommand: () => "edit",
        getSubcommandGroup: () => null,
        getString: (name: string) => (name === "roster" ? ROSTER_ID : null),
        getInteger: () => null,
        getBoolean: () => null,
        getRole: () => null,
      },
    } as any, {} as any);

    const payload = editReply.mock.calls.at(-1)?.[0];
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(isRosterEditHubPayload(payload)).toBe(true);
    expect(isRosterEditHubPayload({ components: [] })).toBe(false);
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("adds no command options", () => {
    const editCommand = Roster.options?.find((option) => option.name === "edit") as any;
    expect(editCommand.type).toBe(ApplicationCommandOptionType.Subcommand);
    expect(editCommand.options.length).toBeLessThanOrEqual(25);
  });

  it("renders every tab and modal within Discord's limits", async () => {
    store.roster = baseRoster({ title: "T".repeat(100), requiredSignupRoleId: ROLE, lifecycleState: "ARCHIVED" });
    for (const tab of HUB_TABS) {
      const interaction = await press(id("tab", tab));
      const payload = interaction.editReply.mock.calls[0][0];
      const json = payload.components.map((c: any) => c.toJSON());
      expect(json.reduce((sum: number, c: any) => sum + count(c), 0)).toBeLessThanOrEqual(40);
      for (const match of JSON.stringify(json).matchAll(/"custom_id":"([^"]+)"/g)) {
        expect(match[1].length).toBeLessThanOrEqual(100);
      }
    }
    for (const field of Object.keys(HUB_FIELDS)) {
      const modal = await openModal(field);
      expect(modal.custom_id.length).toBeLessThanOrEqual(100);
      expect(modal.components.length).toBeLessThanOrEqual(5);
      expect(modal.components.every((c: any) => c.type === ComponentType.Label)).toBe(true);
    }
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it.each(["CWL", "FWA"])("sets and clears each weight bound on submit (%s)", async (rosterType) => {
    store.roster = baseRoster({ rosterType });

    const set = await edit("minweight", { value: { text: "135k" } });
    expect(store.roster).toMatchObject({ minimumWeight: 135000, maximumWeight: 175000, updatedByDiscordUserId: USER });
    expect(shown(set)).toContain("Saved");
    expect(shown(set)).toContain("Posted roster refreshed.");
    expect(message.edit).toHaveBeenCalled();
    expect(rosterRoleSyncService.syncRosterRoleAssignments).toHaveBeenCalledWith(client, ROSTER_ID);

    await edit("maxweight", { value: { text: "" } });
    expect(store.roster).toMatchObject({ minimumWeight: 135000, maximumWeight: null });
    await edit("maxweight", { value: { text: "180,000" } });
    await edit("minweight", { value: { text: "" } });
    expect(store.roster).toMatchObject({ minimumWeight: null, maximumWeight: 180000 });
  });

  it.each([
    ["minweight", { value: { text: "180k" } }, "above the maximum"],
    ["minweight", { value: { text: "heavy" } }, "whole number"],
    ["townhall", { min: { text: "18" }, max: { text: "15" } }, "above the maximum"],
    ["start", { value: { text: "2027-02-01 00:00" } }, "cannot be before the start"],
    ["end", { value: { text: "tomorrow" } }, "YYYY-MM-DD HH:mm"],
    ["timezone", { value: { text: "Mars/Olympus" } }, "Unknown timezone"],
    ["name", { value: { text: "   " } }, "cannot be empty"],
  ] as Array<[string, Record<string, Entry>, string]>)("refuses an invalid %s and writes nothing", async (field, entries, reason) => {
    const interaction = await edit(field, entries);
    expect(shown(interaction)).toContain("Not saved");
    expect(shown(interaction)).toContain(reason);
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("clears limits, town hall bounds and dates with empty fields", async () => {
    await edit("capacity", { maxMembers: { text: "" }, maxAccounts: { text: "" }, value: { select: "no" } });
    await edit("townhall", { min: { text: "" }, max: { text: "" } });
    await edit("end", { value: { text: "" } });
    expect(store.roster).toMatchObject({
      maxMembers: null,
      maxAccountsPerUser: null,
      allowMultiSignup: false,
      minTownhall: null,
      maxTownhall: null,
      endsAt: null,
    });
  });

  it("does not write when a form is submitted unchanged, including a date with seconds", async () => {
    store.roster = baseRoster({ endsAt: new Date("2027-01-01T08:00:30Z") });
    const interaction = await edit("end", { value: { text: "2027-01-01 08:00" } });
    expect(shown(interaction)).toContain("Nothing changed.");
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("writes once when the same modal is submitted twice", async () => {
    const modal = await openModal("minweight");
    await submit(modal.custom_id, { value: { text: "135k" } });
    const again = await submit(modal.custom_id, { value: { text: "135k" } });
    expect(shown(again)).toContain("Nothing changed.");
    expect(prismaMock.roster.update).toHaveBeenCalledTimes(1);
  });

  it("refuses to overwrite a value changed while the modal was open", async () => {
    const modal = await openModal("minweight");
    store.roster.maximumWeight = 160000;
    const interaction = await submit(modal.custom_id, { value: { text: "135k" } });
    expect(shown(interaction)).toContain("changed while your form was open");
    expect(store.roster.minimumWeight).toBeNull();
  });

  it("refuses a change that lands between the check and the write", async () => {
    const modal = await openModal("minweight");
    prismaMock.roster.findUnique.mockImplementationOnce(async () => {
      const before = { ...store.roster };
      store.roster.minimumWeight = 120000;
      return before;
    });
    const interaction = await submit(modal.custom_id, { value: { text: "135k" } });
    expect(shown(interaction)).toContain("changed while your form was open");
    expect(store.roster.minimumWeight).toBe(120000);
  });

  it("resets the no-role limit for a new required role and detaches the roster role", async () => {
    await edit("reqrole", { value: { role: ROLE } });
    expect(store.roster).toMatchObject({ requiredSignupRoleId: ROLE, noRoleSignupLimit: 0 });
    await edit("limit", { value: { text: "4" } });
    await edit("reqrole", { value: { role: null } });
    expect(store.roster).toMatchObject({ requiredSignupRoleId: null, noRoleSignupLimit: 4 });
    await edit("rosterrole", { value: { role: null } });
    expect(store.roster.rosterRoleId).toBeNull();
  });

  it("sets both timezones for a new roster timezone and only the display one on its own", async () => {
    await edit("timezone", { value: { text: "America/New_York" } });
    expect(store.roster).toMatchObject({ timezone: "America/New_York", displayTimezone: "America/New_York" });
    await edit("displaytz", { value: { text: "" } });
    expect(store.roster).toMatchObject({ timezone: "America/New_York", displayTimezone: null });
  });

  it("applies the same category checks as the slash options", async () => {
    prismaMock.fwaClanMemberCurrent.findFirst.mockResolvedValue(null);
    const refused = await edit("category", { value: { select: "FWA" } });
    expect(shown(refused)).toContain("No current FWA clan data");
    expect(store.roster.rosterType).toBe("CWL");

    prismaMock.fwaClanMemberCurrent.findFirst.mockResolvedValue({ clanTag: "#2QPLY8GV" });
    await edit("category", { value: { select: "FWA" } });
    expect(store.roster.rosterType).toBe("FWA");
  });

  it("keeps non-home servers to CWL and offers no import", async () => {
    vi.stubEnv("GUILD_ID", "999999999999999999");
    const modal = await openModal("category");
    expect(modal.components[0].component.options.map((o: any) => o.value)).toEqual(["CWL"]);
    const display = await press(id("tab", "display"));
    expect(shown(display)).not.toContain("Import…");
    const imported = vi.spyOn(rosterService, "importRosterMembers");
    await press(id("importok"));
    expect(imported).not.toHaveBeenCalled();
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("imports members only after confirmation", async () => {
    const imported = vi.spyOn(rosterService, "importRosterMembers").mockImplementation(async () => {
      signups = 25;
      return { importedCount: 3, skippedCount: 0 };
    });
    const asked = await press(id("import"));
    expect(shown(asked)).toContain("Import current clan members?");
    expect(imported).not.toHaveBeenCalled();

    const done = await press(id("importok"));
    expect(imported).toHaveBeenCalledWith({ rosterId: ROSTER_ID });
    expect(shown(done)).toContain("Imported 3 account(s).");
  });

  it("says when the change saved but the post did not refresh", async () => {
    vi.spyOn(rosterService, "refreshRosterSignupPayload").mockResolvedValue(null);
    const interaction = await edit("minweight", { value: { text: "135k" } });
    expect(store.roster.minimumWeight).toBe(135000);
    expect(shown(interaction)).toContain("did not refresh");
  });

  it("re-checks permission at open and at save, and needs roster:refresh to refresh", async () => {
    const modal = await openModal("minweight");
    allowed = () => false;
    const denied = await submit(modal.custom_id, { value: { text: "135k" } });
    expect(shown(denied)).toContain("do not have permission to use /roster edit");
    const button = await press(id("edit", "name"));
    expect(button.showModal).not.toHaveBeenCalled();
    expect(button.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    allowed = (target) => target !== "roster:refresh";
    const refresh = await press(id("refresh"));
    expect(shown(refresh)).toContain("/roster refresh");
    expect(message.edit).not.toHaveBeenCalled();
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("rejects another user and another server's roster", async () => {
    const other = await press(id("tab", "signups"), { user: { id: "666666666666666666" } });
    expect(other.editReply).not.toHaveBeenCalled();
    expect(other.followUp).toHaveBeenCalled();
    const elsewhere = await press(id("tab", "signups"), { guildId: "777777777777777777" });
    expect(shown(elsewhere)).toContain("no longer available");
  });
});

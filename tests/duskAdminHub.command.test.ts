import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Dusk } from "../src/commands/Dusk";
import { isDeadDuskHubControl } from "../src/commands/DuskAdminHub";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import * as settings from "../src/services/DuskGuildEconomySettings";
import * as eligibility from "../src/services/DuskMarketEligibilityService";
import * as exceptions from "../src/services/DuskEligibilityExceptionService";
import * as duskAdmin from "../src/commands/DuskAdmin";

const member = (id: string, administrator: boolean) => ({
  id,
  displayName: `Name ${id}`,
  user: { username: id },
  permissions: { has: () => administrator },
});

function review(overrides: Record<string, unknown> = {}) {
  const blocker = { ruleIds: ["fwa-attacks"], status: "unavailable", reason: "A required attack cannot be confirmed." };
  return {
    verdict: { status: "unavailable", reason: blocker.reason },
    actual: [blocker],
    remaining: [blocker],
    exceptions: new Map(),
    audiences: { fwa: true, other: false },
    ...overrides,
  } as any;
}

async function openHub(fetch = vi.fn(async ({ user }: { user: string }) => member(user, user === "admin-1"))) {
  const collector = { on: vi.fn() };
  const guild = { name: "Example Guild", members: { fetch }, emojis: { cache: new Map() } };
  const interaction = {
    id: "900",
    commandName: "dusk",
    guildId: "guild-1",
    guild,
    user: { id: "admin-1" },
    reply: vi.fn(),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply: vi.fn().mockResolvedValue({ createMessageComponentCollector: () => collector }),
    options: { getSubcommand: vi.fn(() => "admin") },
  };
  await Dusk.run({} as any, interaction as any, {} as any);
  const collect = () => collector.on.mock.calls.find(([event]) => event === "collect")![1];
  const view = () => interaction.editReply.mock.calls.at(-1)![0];
  const rendered = () => JSON.stringify(view().components[0].toJSON());
  const control = (action: string) => {
    const id = rendered().match(new RegExp(`dusk-hub:900:\\d+:${action}(?=")`))?.[0];
    if (!id) throw new Error(`no ${action} control in ${rendered()}`);
    return id;
  };
  const component = (customId: string, values: string[] = [], userId = "admin-1") => ({
    id: `component-${customId}`,
    customId,
    values,
    guildId: "guild-1",
    guild,
    user: { id: userId },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    deferUpdate: vi.fn(async function (this: { deferred: boolean }) { this.deferred = true; }),
  });
  const press = async (action: string, values: string[] = []) => {
    const pressed = component(control(action), values);
    await collect()(pressed);
    return pressed;
  };
  const submitForm = async (action: string, fields: Record<string, string>) => {
    const answer = vi.fn().mockResolvedValue(undefined);
    const button: any = component(control(action));
    let customId = "";
    button.showModal = vi.fn(async (modal: any) => { customId = modal.toJSON().custom_id; });
    button.awaitModalSubmit = vi.fn(async () => ({
      customId,
      guildId: "guild-1",
      guild,
      user: { id: "admin-1" },
      fields: { getTextInputValue: (name: string) => fields[name] ?? "" },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: answer,
    }));
    await collect()(button);
    return { button, answer };
  };
  return { interaction, guild, fetch, collector, collect, view, rendered, control, component, press, submitForm };
}

beforeEach(() => {
  vi.spyOn(settings, "getDuskGuildEconomyAuthority").mockResolvedValue({ source: "database", config: settings.defaultDuskGuildEconomyConfig("guild-1") } as any);
  vi.spyOn(eligibility, "reviewDuskMemberEligibility").mockResolvedValue(review());
  vi.spyOn(duskLedgerService, "getBalanceSummary").mockResolvedValue({ balance: 120, reserved: 0, available: 120 });
  vi.spyOn(duskLedgerService, "getLifetimeEarned").mockResolvedValue(200);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const allowWalletChanges = () => {
  vi.stubEnv("POLLING_MODE", "active");
  vi.stubEnv("POLLING_ENV", "prod");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DUSK_WALLET_MUTATIONS_ENABLED", "true");
};

describe("/dusk admin", () => {
  it("acknowledges the command before the administrator lookup", async () => {
    const interaction = {
      commandName: "dusk",
      guildId: "guild-1",
      guild: { members: { fetch: vi.fn(() => new Promise(() => undefined)) } },
      user: { id: "admin-1" },
      deferReply: vi.fn().mockResolvedValue(undefined),
      options: { getSubcommand: () => "admin" },
    };
    void Dusk.run({} as any, interaction as any, {} as any);
    await Promise.resolve();
    expect(interaction.deferReply).toHaveBeenCalledOnce();
  });

  it("reads nothing about members for a non-administrator", async () => {
    const hub = await openHub(vi.fn(async ({ user }: { user: string }) => member(user, false)));
    expect(hub.rendered()).toContain("Administrator");
    expect(hub.collector.on).not.toHaveBeenCalled();
    expect(eligibility.reviewDuskMemberEligibility).not.toHaveBeenCalled();
  });

  it("acknowledges a member selection before any lookup, then shows result and actual compliance", async () => {
    const hub = await openHub();
    const pressed = await hub.press("member", ["member-2"]);
    expect(pressed.deferUpdate.mock.invocationCallOrder[0]).toBeLessThan(hub.fetch.mock.invocationCallOrder[1]!);
    expect(hub.fetch).toHaveBeenCalledWith({ user: "member-2", force: true });
    expect(eligibility.reviewDuskMemberEligibility).toHaveBeenCalledWith({ guildId: "guild-1", discordUserId: "member-2" });
    expect(hub.rendered()).toContain("Actual compliance (ignoring exceptions)");
    expect(hub.rendered()).toContain("FWA: required attacks:** Not proven");
    expect(hub.rendered()).toContain("Other clans: required attacks:** Not applicable");
  });

  it("refuses another user and a superseded control without reading member data", async () => {
    const hub = await openHub();
    const stale = hub.control("member");
    const other = hub.component(stale, ["member-2"], "intruder");
    await hub.collect()(other);
    expect(other.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(eligibility.reviewDuskMemberEligibility).not.toHaveBeenCalled();
    await hub.press("member", ["member-2"]);
    const replayed = hub.component(stale, ["member-3"]);
    await hub.collect()(replayed);
    expect(replayed.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("out of date") }));
    expect(eligibility.reviewDuskMemberEligibility).toHaveBeenCalledOnce();
  });

  it("shows a sanitized notice when member evidence cannot be read", async () => {
    vi.spyOn(eligibility, "reviewDuskMemberEligibility").mockRejectedValue(new Error("secret database detail"));
    const hub = await openHub();
    await hub.press("member", ["member-2"]);
    expect(hub.rendered()).toContain("temporarily unavailable");
    expect(hub.rendered()).not.toContain("secret database detail");
  });

  it("records an exception only after its reason is entered and Save is pressed", async () => {
    const save = vi.spyOn(exceptions, "setDuskEligibilityException").mockResolvedValue("saved");
    const hub = await openHub();
    await hub.press("member", ["member-2"]);
    await hub.press("rule", ["fwa-attacks"]);
    await hub.submitForm("add-exception", { reason: "Excused by leadership" });
    expect(save).not.toHaveBeenCalled();
    expect(hub.rendered()).toContain("Selected, not saved:** Add exception for FWA: required attacks");
    await hub.press("save");
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      guildId: "guild-1",
      discordUserId: "member-2",
      ruleId: "fwa-attacks",
      action: "GRANT",
      reason: "Excused by leadership",
      actorDiscordUserId: "admin-1",
    }));
  });

  it("subtracts Duskits from member, amount and reason alone, with its own idempotency key", async () => {
    allowWalletChanges();
    const record = vi.spyOn(duskLedgerService, "recordCorrection").mockResolvedValue({ balance: 70, entry: { id: "entry-9" } } as any);
    const hub = await openHub();
    await hub.press("member", ["member-2"]);
    await hub.press("section", ["wallet"]);
    const invalid = await hub.submitForm("adjust", { amount: "5.5", reason: "typo" });
    expect(invalid.answer).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("whole number") }));
    const { button } = await hub.submitForm("adjust", { amount: "-50", reason: "Duplicate grant" });
    expect(record).not.toHaveBeenCalled();
    await hub.press("save");
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith({
      guildId: "guild-1",
      discordUserId: "member-2",
      amount: -50,
      reason: "Duplicate grant",
      sourceEventType: "admin-adjust",
      sourceEventId: button.id,
      idempotencyKey: `admin-adjust:${button.id}`,
      actorDiscordUserId: "admin-1",
    });
    expect(hub.rendered()).toContain("Saved. New balance");
  });

  it("disables wallet changes where the runtime does not allow them", async () => {
    const hub = await openHub();
    await hub.press("member", ["member-2"]);
    await hub.press("section", ["wallet"]);
    expect(hub.rendered()).toContain("switched off on this runtime");
    expect(hub.rendered()).toMatch(/"disabled":true[^}]*dusk-hub:900:\d+:adjust|dusk-hub:900:\d+:adjust[^}]*"disabled":true/);
  });

  it("stops showing a member who has left the server", async () => {
    let present = true;
    const hub = await openHub(vi.fn(async ({ user }: { user: string }) => {
      if (user !== "admin-1" && !present) throw new Error("unknown member");
      return member(user, user === "admin-1");
    }));
    await hub.press("member", ["member-2"]);
    present = false;
    await hub.press("section", ["wallet"]);
    expect(hub.rendered()).toContain("no longer in this server");
    expect(duskLedgerService.getBalanceSummary).not.toHaveBeenCalled();
  });

  it("attaches a transaction record too long for the panel instead of failing to open it", async () => {
    vi.spyOn(exceptions, "listDuskEligibilityExceptionEvents").mockResolvedValue([] as any);
    vi.spyOn(duskLedgerService, "listAuditEntryPage").mockResolvedValue({
      entries: [{ id: "entry-1", amount: 5, transactionType: "EARNING", reason: "reward", createdAt: new Date("2026-11-01T00:00:00.000Z") }],
      nextCursor: null,
    } as any);
    vi.spyOn(duskLedgerService, "getSourceEventAudit").mockResolvedValue({} as any);
    const fields = Array.from({ length: 5 }, (_, index) => ({ name: `Part ${index}`, value: `${index}`.repeat(1000) }));
    vi.spyOn(duskAdmin, "buildSourceEmbed").mockReturnValue({ toJSON: () => ({ fields }) } as any);
    const hub = await openHub();
    await hub.press("member", ["member-2"]);
    await hub.press("section", ["audit"]);
    await hub.press("entry", ["entry-1"]);

    const view = hub.view();
    const shown = JSON.stringify(view.components[0].toJSON());
    const textLength = (node: any): number =>
      (node.type === 10 ? node.content.length : 0) + (node.components ?? []).reduce((sum: number, child: any) => sum + textLength(child), 0);
    expect(textLength(view.components[0].toJSON())).toBeLessThanOrEqual(4000);
    expect(shown).toContain("attachment://transaction-detail.txt");
    expect(view.files).toHaveLength(1);
    expect(String(view.files[0].attachment)).toContain(fields[4]!.value);
  });

  it("answers controls from an expired panel as expired", async () => {
    const hub = await openHub();
    const id = hub.control("member");
    expect(isDeadDuskHubControl(id)).toBe(false);
    const end = hub.collector.on.mock.calls.find(([event]) => event === "end")![1];
    await end();
    expect(isDeadDuskHubControl(id)).toBe(true);
    expect(hub.rendered()).toContain("expired");
  });
});

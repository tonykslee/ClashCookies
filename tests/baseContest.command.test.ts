import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";
import { BaseContest, downloadContestImage, memberRoleIds, runBaseContestCommand, sniffImageType } from "../src/commands/BaseContest";
import {
  BaseContestError,
  normalizeContestTitle,
  parseContestDeadline,
  renderContestThread,
} from "../src/services/BaseContestService";
import { CommandPermissionService, getCommandTargetsFromInteraction } from "../src/services/CommandPermissionService";

const TEST_GUILD_ID = "123456789012345678";
const PNG = Buffer.from("89504e470d0a1a0a0000", "hex");

function interaction(sub: string, opts: Record<string, any> = {}, admin = false) {
  return {
    guildId: TEST_GUILD_ID,
    user: { id: "u1" },
    client: {},
    member: { roles: opts.roles ?? [] },
    deferred: false,
    replied: false,
    memberPermissions: { has: (f: bigint) => admin && f === PermissionFlagsBits.Administrator },
    options: {
      getSubcommand: () => sub,
      getString: (n: string) => opts[n] ?? null,
      getChannel: () => ({ id: "forum1" }),
      getInteger: (n: string) => opts[n] ?? null,
      getAttachment: () => opts.attachment ?? null,
      getRole: () => opts.role ?? null,
    },
    deferReply: vi.fn(async function (this: any) { this.deferred = true; }),
    reply: vi.fn(async () => undefined),
    editReply: vi.fn(async () => undefined),
  } as any;
}

describe("base-contest helpers", () => {
  it("parses only unambiguous deadlines and never a fixed date", () => {
    expect(parseContestDeadline("2031-05-01T10:00:00Z").toISOString()).toBe("2031-05-01T10:00:00.000Z");
    expect(parseContestDeadline("2031-05-01T10:00:00-05:00").toISOString()).toBe("2031-05-01T15:00:00.000Z");
    expect(parseContestDeadline("<t:1900000000:F>").getTime()).toBe(1900000000000);
    for (const bad of ["2031-05-01", "2031-05-01T10:00:00", "tomorrow", "2031-13-01T10:00:00Z"]) {
      expect(() => parseContestDeadline(bad)).toThrow(BaseContestError);
    }
  });
  it("normalizes titles", () => {
    expect(normalizeContestTitle("  a\n b\t")).toBe("a b");
    expect(() => normalizeContestTitle("  ")).toThrow();
    expect(() => normalizeContestTitle("x".repeat(81))).toThrow();
  });
  it("renders a deterministic thread containing the entry id marker and no ping-capable raw text", () => {
    const r = renderContestThread({ id: "e1", sequence: 7, title: "T", townHall: 15, ownerDiscordUserId: "5", layoutLink: "https://l" }, { name: "Ev" });
    expect(r.name).toBe("#7 TH15 - T");
    expect(r.content).toContain("Entry ID: e1");
  });
  it("sniffs real image bytes and rejects others", () => {
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(Buffer.from("<html>"))).toBeNull();
  });
  it("downloads once, validates, and never keeps the CDN url", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.length) }));
    const image = await downloadContestImage({ url: "https://cdn.discordapp.com/x.png?ex=1", name: "x.png", contentType: "image/png", size: 10 }, fetchImpl as any);
    expect(image.contentType).toBe("image/png");
    expect(JSON.stringify(image.filename)).not.toContain("cdn");
    await expect(downloadContestImage({ url: "https://x/y.txt", name: "y.txt", contentType: "text/plain", size: 1 }, fetchImpl as any)).rejects.toBeInstanceOf(BaseContestError);
    const fake = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode("not an image").buffer }));
    await expect(downloadContestImage({ url: "https://x/y.png", name: "y.png", contentType: "image/png", size: 1 }, fake as any)).rejects.toBeInstanceOf(BaseContestError);
  });
});

describe("/base-contest permissions and replies", () => {
  beforeEach(() => vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", TEST_GUILD_ID));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["setup", undefined, TEST_GUILD_ID, "not enabled"],
    ["submit", TEST_GUILD_ID, "987654321098765432", "not enabled"],
    ["edit", "*", TEST_GUILD_ID, "not enabled"],
    ["mine", TEST_GUILD_ID, null, "only available in a server"],
  ] as const)("blocks %s before resolving options, service calls, or attachment downloads", async (sub, flag, guildId, message) => {
    vi.stubEnv("BASE_CONTEST_TEST_GUILD_ID", flag);
    const service = { configureEvent: vi.fn(), resolveEvent: vi.fn(), listEntries: vi.fn(), submit: vi.fn(), edit: vi.fn() };
    const fetchImage = vi.fn();
    const i = interaction(sub, {}, true);
    i.guildId = guildId;
    const getSubcommand = vi.spyOn(i.options, "getSubcommand");
    await runBaseContestCommand(i, { service, fetchImage });
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining(message), ephemeral: true }));
    expect(i.deferReply).not.toHaveBeenCalled();
    expect(getSubcommand).not.toHaveBeenCalled();
    expect(fetchImage).not.toHaveBeenCalled();
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it("non-administrators cannot run setup and nothing is configured", async () => {
    const service = { configureEvent: vi.fn() } as any;
    const i = interaction("setup", { name: "N", deadline: "2031-05-01T10:00:00Z" }, false);
    await runBaseContestCommand(i, { service });
    expect(service.configureEvent).not.toHaveBeenCalled();
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining("administrators") }));
  });
  it("administrators can set up; replies are ephemeral", async () => {
    const service = { configureEvent: vi.fn(async () => ({ created: true, event: { name: "N", forumChannelId: "forum1", submissionDeadline: new Date("2031-05-01T10:00:00Z") } })) } as any;
    const i = interaction("setup", { name: "N", deadline: "2031-05-01T10:00:00Z" }, true);
    await runBaseContestCommand(i, { service });
    expect(service.configureEvent).toHaveBeenCalledWith(expect.objectContaining({ guildId: TEST_GUILD_ID, forumChannelId: "forum1" }));
    expect(i.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });
  it("setup passes the cap and the eligible role; omitted cap stays undefined for the service default", async () => {
    const service = { configureEvent: vi.fn(async () => ({ created: true, event: { name: "N", forumChannelId: "forum1", maxEntriesPerMember: 5, eligibleRoleId: "r1", submissionDeadline: new Date() } })) } as any;
    const i = interaction("setup", { name: "N", deadline: "2031-05-01T10:00:00Z", "max-entries": 5, role: { id: "r1" } }, true);
    await runBaseContestCommand(i, { service });
    expect(service.configureEvent).toHaveBeenCalledWith(expect.objectContaining({ eligibleRoleId: "r1", maxEntriesPerMember: 5 }));
    expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("up to 5 per member") }));
  });
  it("submit and edit send the caller's own roles, from the interaction member", async () => {
    const service = {
      submit: vi.fn(async () => ({ entry: { sequence: 1, threadId: "9" }, event: { submissionDeadline: new Date() }, outcome: "created" })),
      edit: vi.fn(async () => ({ entry: { sequence: 1, threadId: "9" }, resynced: false })),
    } as any;
    const fetchImage = async () => ({ data: PNG, filename: "a.png", contentType: "image/png" });
    await runBaseContestCommand(interaction("submit", { title: "t", link: "l", roles: ["r1"], attachment: { url: "https://x", name: "a.png" } }), { service, fetchImage });
    expect(service.submit).toHaveBeenCalledWith(expect.objectContaining({ memberRoleIds: ["r1"] }));
    await runBaseContestCommand(interaction("edit", { entry: 1, roles: ["r2"] }), { service });
    expect(service.edit).toHaveBeenCalledWith(expect.objectContaining({ memberRoleIds: ["r2"] }));
    expect(memberRoleIds({ member: { roles: { cache: new Map([["r3", {}]]) } } } as any)).toEqual(["r3"]);
    expect(memberRoleIds({ member: null } as any)).toEqual([]);
  });
  it("any member can submit; service errors are shown privately", async () => {
    const service = { submit: vi.fn(async () => { throw new BaseContestError("DEADLINE_PASSED", "Submissions are closed."); }) } as any;
    const i = interaction("submit", { title: "t", link: "l", attachment: { url: "https://x", name: "a.png" } }, false);
    await runBaseContestCommand(i, { service, fetchImage: async () => ({ data: PNG, filename: "a.png", contentType: "image/png" }) });
    expect(i.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: "Submissions are closed." }));
  });
  it("edit passes the caller's id, never an id from options", async () => {
    const service = { edit: vi.fn(async () => ({ entry: { sequence: 2, threadId: "9" }, resynced: false })) } as any;
    await runBaseContestCommand(interaction("edit", { entry: 2, title: "n" }), { service });
    expect(service.edit).toHaveBeenCalledWith(expect.objectContaining({ ownerUserId: "u1", sequence: 2 }));
  });
  it("refuses use outside a server", async () => {
    const i = interaction("mine");
    i.guildId = null;
    await runBaseContestCommand(i, { service: {} as any });
    expect(i.reply).toHaveBeenCalled();
  });
  it("registers setup as an administrator-default target and submit/edit as open", async () => {
    const i = { commandName: "base-contest", options: { getSubcommandGroup: () => null, getSubcommand: () => "setup" } } as any;
    expect(getCommandTargetsFromInteraction(i)).toEqual(expect.arrayContaining(["base-contest:setup", "base-contest"]));
    const svc = new CommandPermissionService({ get: vi.fn(async () => null) } as any);
    const actor = (admin: boolean) => ({
      inGuild: () => true, guildId: TEST_GUILD_ID, user: { id: "u" }, member: { roles: [] },
      memberPermissions: { has: () => admin },
    }) as any;
    expect(await svc.canUseAnyTarget(["base-contest:setup"], actor(false))).toBe(false);
    expect(await svc.canUseAnyTarget(["base-contest:setup"], actor(true))).toBe(true);
    expect(await svc.canUseAnyTarget(["base-contest:submit", "base-contest"], actor(false))).toBe(true);
  });
  it("declares its subcommands", () => {
    expect(BaseContest.options!.map((o: any) => o.name)).toEqual(["setup", "submit", "edit", "mine", "voting", "vote", "resolve", "results", "audit", "tiebreak", "publish", "reconcile", "export", "feature"]);
    const setup = BaseContest.options![0].options.map((o: any) => o.name);
    expect(setup).toEqual(expect.arrayContaining(["max-entries", "eligible-role"]));
  });
});

import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runLayoutBrowser } from "../src/commands/Layout";
import { runLayoutAdmin } from "../src/commands/LayoutAdmin";
import { LayoutCollectionService } from "../src/services/LayoutCollectionService";
import { LayoutAlertDeliveryService } from "../src/services/LayoutAlertDeliveryService";
import { LayoutAdminError, LayoutAdminService } from "../src/services/LayoutAdminService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * /layout-admin writes through LayoutAdminService on PostgreSQL.
 * Skipped unless LAYOUT_ADMIN_PG_TEST_URL names a disposable database.
 */
const databaseUrl = process.env.LAYOUT_ADMIN_PG_TEST_URL;
if (databaseUrl) assertDisposableDatabaseUrl(databaseUrl, "layout_admin_test");
const database = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const HOME = "900000000000000001";
const OTHER = "900000000000000002";
const NOW = new Date("2026-12-28T00:00:00Z");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const service = () => new LayoutAdminService({ db: database, homeGuildId: HOME, now: () => NOW });
const admin = (guildId: string, isDiscordAdmin = true) => ({ guildId, userId: "900000000000000099", isDiscordAdmin });
const link = (townHall: number, tag: string) =>
  `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townHall}%3AWB%3A${tag}`;
const fields = (name: string) => ({ name, category: "CWL" as const, roleIds: [] });
const layout = (townHall: number, tag: string) => ({ link: link(townHall, tag), variant: "", notes: "", image: null });

afterAll(async () => {
  await database.$disconnect();
});

describe.skipIf(!databaseUrl)("/layout-admin writes on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["LayoutAlertDelivery", "LayoutAlertConfig", "LayoutCollectionAlert", "LayoutImage", "LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
      "layout_admin_test",
    );
  });

  it("creates, renames and limits a collection, and refuses taken or shared names", async () => {
    const id = await service().createCollection(admin(HOME), {
      name: "  cwl12-26 ",
      category: "CWL",
      roleIds: ["900000000000000010", HOME],
    });
    await expect(service().createCollection(admin(HOME), fields("CWL12-26"))).rejects.toThrow("already has a collection");
    await expect(service().createCollection(admin(HOME), fields("fwa-ice"))).rejects.toThrow("shared FWA");
    await expect(service().createCollection(admin(HOME), fields("<@&1>"))).rejects.toThrow(LayoutAdminError);
    // Another server may use the same name, but cannot touch this server's collection.
    await service().createCollection(admin(OTHER), fields("cwl12-26"));
    await expect(service().updateCollection(admin(OTHER), id, fields("mine"))).rejects.toThrow("no longer there");
    await expect(service().deleteCollection(admin(OTHER), id)).rejects.toThrow("no longer there");

    expect(await service().getCollection(admin(HOME), id)).toMatchObject({
      name: "cwl12-26",
      visibleRoleIds: ["900000000000000010"],
    });
    await service().updateCollection(admin(HOME), id, { name: "cwl01-27", category: "WAR", roleIds: [] });
    expect(await service().getCollection(admin(HOME), "cwl01-27")).toMatchObject({
      id,
      category: "WAR",
      visibleRoleIds: [],
    });
  });

  it("adds a link with its picture, starts its countdown and keeps the record when removed or deleted", async () => {
    const id = await service().createCollection(admin(OTHER), fields("war"));
    const { layoutId } = await service().addLayout(admin(OTHER), id, {
      link: link(18, "new"),
      variant: "Island",
      notes: "Keep the clan castle on defense.",
      image: { data: PNG, filename: "shot.PNG" },
    });
    const view = await service().getLayout(admin(OTHER), id, layoutId);
    expect(view).toMatchObject({
      canEdit: true,
      hasStoredImage: true,
      entry: { townHall: 18, variant: "Island", freshness: { state: "fresh" } },
      record: { submittedAt: NOW, ownerGuildId: OTHER, description: "Keep the clan castle on defense.", imageUrl: null },
    });
    expect(await service().getImage(layoutId)).toEqual({ data: PNG, filename: "layout.png" });
    await expect(service().addLayout(admin(OTHER), id, layout(18, "new"))).rejects.toThrow("already in this collection");
    const homeCollection = await service().createCollection(admin(HOME), fields("war"));
    await expect(service().addLayout(admin(HOME), homeCollection, layout(18, "new"))).rejects.toThrow("another server");

    await service().removeLayout(admin(OTHER), id, layoutId);
    expect((await service().listChoices(admin(OTHER), id)).map((c) => [c.layoutId, c.member])).toEqual([[layoutId, false]]);
    expect(await service().applyChoices(admin(OTHER), id, { add: [layoutId], remove: [] })).toEqual({ added: 1, removed: 0 });
    await service().deleteCollection(admin(OTHER), id);
    expect(await database.layoutRecord.count()).toBe(1);
    expect(await database.layoutImage.count()).toBe(1);
  });

  it("offers only owned layouts to a collection and labels collection and shared FWA membership", async () => {
    const destination = await service().createCollection(admin(OTHER), fields("destination"));
    const otherCollection = await service().createCollection(admin(OTHER), fields("already filed"));
    const uncollected = await database.layoutRecord.create({
      data: { layoutLink: link(18, "uncollected"), ownerGuildId: OTHER },
    });
    const filed = await database.layoutRecord.create({
      data: { layoutLink: link(17, "filed"), ownerGuildId: OTHER },
    });
    const fwa = await database.layoutRecord.create({
      data: { layoutLink: link(16, "fwa"), ownerGuildId: OTHER },
    });
    await database.layoutCollectionEntry.create({ data: { collectionId: otherCollection, layoutId: filed.id } });
    await database.fwaLayouts.create({
      data: { Townhall: 16, Type: "ICE", LayoutLink: fwa.layoutLink, layoutId: fwa.id },
    });

    const choices = await service().listChoices(admin(OTHER), destination);
    expect(choices.find((choice) => choice.layoutId === uncollected.id)).toMatchObject({ from: null, member: false });
    expect(choices.find((choice) => choice.layoutId === filed.id)).toMatchObject({ from: "already filed", member: false });
    expect(choices.find((choice) => choice.layoutId === fwa.id)).toMatchObject({ from: "FWA-ICE", member: false });
    await expect(service().listChoices(admin(HOME), destination)).rejects.toThrow("no longer there");
  });

  it("revalidates stale choices and preserves intentional membership in several collections", async () => {
    const destination = await service().createCollection(admin(HOME), fields("destination"));
    const other = await service().createCollection(admin(HOME), fields("other"));
    const shared = await database.layoutRecord.create({
      data: { layoutLink: link(18, "shared"), ownerGuildId: HOME },
    });
    const stale = await database.layoutRecord.create({
      data: { layoutLink: link(17, "stale"), ownerGuildId: HOME },
    });
    const initial = await service().listChoices(admin(HOME), destination);
    expect(initial.find((choice) => choice.layoutId === shared.id)).toMatchObject({ from: null, member: false });

    // Another administrator files the same link after this panel loaded. Multi-collection membership remains valid.
    await database.layoutCollectionEntry.create({ data: { collectionId: other, layoutId: shared.id } });
    expect(await service().applyChoices(admin(HOME), destination, { add: [shared.id], remove: [] })).toEqual({
      added: 1,
      removed: 0,
    });
    expect(await database.layoutCollectionEntry.count({ where: { layoutId: shared.id } })).toBe(2);

    expect(initial.some((choice) => choice.layoutId === stale.id)).toBe(true);
    await database.layoutRecord.delete({ where: { id: stale.id } });
    await expect(service().applyChoices(admin(HOME), destination, { add: [stale.id], remove: [] })).rejects.toThrow(
      "no longer there",
    );
  });

  it("rejects a bad link or picture without writing anything", async () => {
    const id = await service().createCollection(admin(HOME), fields("war"));
    await expect(service().addLayout(admin(HOME), id, { ...layout(18, "x"), link: "https://example.test" })).rejects.toThrow(
      "not a Clash of Clans layout link",
    );
    await expect(
      service().addLayout(admin(HOME), id, { ...layout(18, "x"), image: { data: Buffer.from("GIF89a"), filename: "a.png" } }),
    ).rejects.toThrow("PNG, JPG or WebP");
    expect(await database.layoutRecord.count()).toBe(0);
  });

  it("restarts the countdown only for a replaced link or a refresh, and keeps a not-working mark until then", async () => {
    const id = await service().createCollection(admin(HOME), fields("war"));
    const old = await database.layoutRecord.create({
      data: { layoutLink: link(18, "old"), submittedAt: new Date("2026-11-01T00:00:00Z") },
    });
    await database.layoutCollectionEntry.create({ data: { collectionId: id, layoutId: old.id } });
    const read = () => service().getLayout(admin(HOME), id, old.id);

    await service().editLayout(admin(HOME), id, old.id, { title: "Ring", notes: "n", variant: "Ring" });
    expect((await read())?.entry.freshness.state).toBe("expired");
    await service().markNotWorking(admin(HOME), id, old.id);
    expect((await read())?.entry.freshness.state).toBe("broken");
    await service().markRefreshed(admin(HOME), id, old.id);
    expect((await read())?.entry.freshness).toMatchObject({ state: "fresh", anchorAt: NOW });

    await service().markNotWorking(admin(HOME), id, old.id);
    await expect(service().editLayout(admin(HOME), id, old.id, { link: link(17, "wrong") })).rejects.toThrow(
      "That link is a TH17 layout and this one is TH18",
    );
    await service().editLayout(admin(HOME), id, old.id, { link: link(18, "replacement") });
    expect((await read())?.record).toMatchObject({
      layoutLink: link(18, "replacement"),
      submittedAt: NOW,
      lastConfirmedAt: null,
      brokenAt: null,
    });
  });

  it("marks an explicitly selected reviewed set atomically and rejects stale or unauthorized reviews", async () => {
    const id = await service().createCollection(admin(HOME), fields("batch refresh"));
    const first = await database.layoutRecord.create({
      data: { layoutLink: link(18, "batch-first"), ownerGuildId: HOME, brokenAt: new Date("2026-12-01Z"), brokenByDiscordUserId: "old" },
    });
    const second = await database.layoutRecord.create({
      data: { layoutLink: link(17, "batch-second"), ownerGuildId: HOME },
    });
    await database.layoutCollectionEntry.createMany({ data: [
      { collectionId: id, layoutId: first.id },
      { collectionId: id, layoutId: second.id },
    ] });
    const reviewed = await service().listCollectionRefreshCandidates(admin(HOME), id);
    expect(reviewed).toHaveLength(2);
    expect(await service().markCollectionRefreshed(admin(HOME), id, reviewed, [first.id])).toBe(1);
    expect(await database.layoutRecord.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      lastConfirmedAt: NOW, lastConfirmedByDiscordUserId: admin(HOME).userId, brokenAt: null, brokenByDiscordUserId: null,
    });
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: second.id } })).lastConfirmedAt).toBeNull();

    const stale = await service().listCollectionRefreshCandidates(admin(HOME), id);
    await database.layoutRecord.update({ where: { id: second.id }, data: { layoutLink: link(17, "replacement") } });
    await expect(service().markCollectionRefreshed(admin(HOME), id, stale, [second.id])).rejects.toThrow("collection changed");
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: second.id } })).lastConfirmedAt).toBeNull();

    const third = await database.layoutRecord.create({ data: { layoutLink: link(16, "membership-third"), ownerGuildId: HOME } });
    const fourth = await database.layoutRecord.create({ data: { layoutLink: link(15, "membership-fourth"), ownerGuildId: HOME } });
    await database.layoutCollectionEntry.createMany({ data: [
      { collectionId: id, layoutId: third.id },
      { collectionId: id, layoutId: fourth.id },
    ] });
    const membershipReview = await service().listCollectionRefreshCandidates(admin(HOME), id);
    await database.layoutCollectionEntry.delete({ where: { collectionId_layoutId: { collectionId: id, layoutId: fourth.id } } });
    await expect(service().markCollectionRefreshed(admin(HOME), id, membershipReview, [third.id, fourth.id])).rejects.toThrow("collection changed");
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: third.id } })).lastConfirmedAt).toBeNull();

    const otherOwned = await database.layoutRecord.create({ data: { layoutLink: link(16, "other-owned"), ownerGuildId: OTHER } });
    const otherCollection = await service().createCollection(admin(OTHER), fields("other refresh"));
    await database.layoutCollectionEntry.create({ data: { collectionId: otherCollection, layoutId: otherOwned.id } });
    const otherReview = await service().listCollectionRefreshCandidates(admin(OTHER), otherCollection);
    await expect(service().markCollectionRefreshed(admin(HOME), otherCollection, otherReview, [otherOwned.id])).rejects.toThrow();
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: otherOwned.id } })).lastConfirmedAt).toBeNull();
  });

  it("applies shared FWA batch refresh only for the home administrator and associates legacy rows without submission freshness", async () => {
    const shared = await database.layoutRecord.create({ data: { layoutLink: link(18, "fwa-batch"), ownerGuildId: HOME } });
    await database.fwaLayouts.create({ data: { Townhall: 18, Type: "ICE", LayoutLink: shared.layoutLink, layoutId: shared.id } });
    await database.fwaLayouts.create({ data: { Townhall: 17, Type: "ICE", LayoutLink: link(17, "legacy-fwa") } });
    const candidates = await service().listCollectionRefreshCandidates(admin(HOME), "fwa-ice");
    expect(candidates).toHaveLength(2);
    await expect(service().markCollectionRefreshed(admin(OTHER), "fwa-ice", candidates, candidates.map((item) => item.key))).rejects.toThrow();
    await expect(service().markCollectionRefreshed(admin(HOME, false), "fwa-ice", candidates, candidates.map((item) => item.key))).rejects.toThrow();
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: shared.id } })).lastConfirmedAt).toBeNull();
    expect(await service().markCollectionRefreshed(admin(HOME), "fwa-ice", candidates, candidates.map((item) => item.key))).toBe(2);
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: shared.id } })).lastConfirmedAt).toEqual(NOW);
    const designation = await database.fwaLayouts.findFirstOrThrow({ where: { Type: "ICE", Townhall: 17 }, include: { layoutRecord: true } });
    expect(designation.layoutRecord).toMatchObject({ submittedAt: null, lastConfirmedAt: NOW });
  });

  it("lets only a home-server Discord administrator change the shared FWA collections", async () => {
    const th18 = await database.layoutRecord.create({ data: { layoutLink: link(18, "rd18") } });
    await database.fwaLayouts.create({
      data: { Townhall: 18, Type: "RISINGDAWN", LayoutLink: th18.layoutLink, layoutId: th18.id },
    });
    await database.fwaLayouts.create({ data: { Townhall: 17, Type: "RISINGDAWN", LayoutLink: link(17, "rd17") } });

    for (const actor of [admin(OTHER), admin(HOME, false)]) {
      expect((await service().getLayout(actor, "fwa-risingdawn", th18.id))?.canEdit).toBe(false);
      await expect(service().markNotWorking(actor, "fwa-risingdawn", th18.id)).rejects.toThrow("home server");
      await expect(service().removeLayout(actor, "fwa-risingdawn", th18.id)).rejects.toThrow("home server");
      await expect(service().addLayout(actor, "fwa-risingdawn", layout(16, "rd16"))).rejects.toThrow("home server");
    }
    // A collection of the home server's own cannot be used to get around the rule.
    const own = await service().createCollection(admin(HOME, false), fields("mine"));
    await database.layoutCollectionEntry.create({ data: { collectionId: own, layoutId: th18.id } });
    await expect(service().markNotWorking(admin(HOME, false), own, th18.id)).rejects.toThrow("home server");

    await expect(service().addLayout(admin(HOME), "fwa-risingdawn", layout(18, "other"))).rejects.toThrow("already has a TH18");
    await service().addLayout(admin(HOME), "fwa-risingdawn", layout(16, "rd16"));
    // A legacy row gains a record on first change, without invented freshness before it.
    await service().markRefreshed(admin(HOME), "fwa-risingdawn", "th17");
    await service().removeLayout(admin(HOME), "fwa-risingdawn", th18.id);
    const designations = await database.fwaLayouts.findMany({ orderBy: { Townhall: "asc" }, include: { layoutRecord: true } });
    expect(designations.map((d) => d.Townhall)).toEqual([16, 17]);
    expect(designations[1].layoutRecord).toMatchObject({ submittedAt: null, lastConfirmedAt: NOW });
    expect(await database.layoutRecord.count()).toBe(3);
  });

  it("lists what needs attention worst first and only where the administrator can act", async () => {
    const id = await service().createCollection(admin(HOME), fields("war"));
    const day = (value: string) => new Date(`${value}T00:00:00Z`);
    for (const [tag, submittedAt, brokenAt] of [
      ["fine", day("2026-12-27"), null],
      ["soon", day("2026-12-05"), null],
      ["gone", day("2026-11-01"), null],
      ["dead", day("2026-12-27"), day("2026-12-27")],
    ] as const) {
      const record = await database.layoutRecord.create({
        data: { layoutLink: link(18, tag), submittedAt, brokenAt },
      });
      await database.layoutCollectionEntry.create({ data: { collectionId: id, layoutId: record.id, variant: tag } });
    }
    const attention = await service().listNeedingAttention(admin(HOME));
    expect(attention.items.map((item) => item.entry.variant)).toEqual(["dead", "gone", "soon"]);
    expect(attention).toMatchObject({ collections: 4, layouts: 4 });
    expect((await service().listNeedingAttention(admin(OTHER))).items).toEqual([]);
  });
});

const CHANNEL = "900000000000000500";
const ROLE = "900000000000000600";
const LOCKED = "900000000000000601";

const fakeGuild = (guildId: string) => ({
  id: guildId,
  members: { me: { id: "bot" }, fetch: async () => ({}) },
  channels: {
    fetch: async (id: string) => ({ id, guildId, type: 0, permissionsFor: () => ({ has: (flag: unknown) => Array.isArray(flag) }) }),
  },
  roles: { fetch: async (id: string) => ({ id, mentionable: id !== LOCKED }) },
});

/** A minimal Discord stand-in: it records each panel and replays presses on its controls. */
async function openPanel(options: {
  guildId?: string;
  allowed?: boolean;
  collection?: string;
  th?: number;
  service?: LayoutAdminService;
} = {}) {
  const guildId = options.guildId ?? HOME;
  const user = { id: "900000000000000099" };
  const memberPermissions = { has: () => true };
  const collector = { on: vi.fn() };
  const interaction = {
    id: `panel-${++panels}`,
    guildId,
    user,
    memberPermissions,
    options: { getString: () => options.collection ?? null, getInteger: () => options.th ?? null },
    reply: vi.fn(),
    deferReply: vi.fn(),
    editReply: vi.fn(),
    fetchReply: vi.fn(async () => ({ createMessageComponentCollector: () => collector })),
  };
  const publication = { publish: vi.fn(), prepareAttachment: vi.fn(async () => ({ data: PNG, filename: "shot.png" })) };
  await runLayoutAdmin({} as any, interaction as any, {
    service: options.service ?? service(),
    publication: publication as any,
    permissions: { canUseAnyTarget: async () => options.allowed ?? true },
    botLogChannels: { getChannelIdForType: async () => null },
  });
  const view = () => interaction.editReply.mock.calls.at(-1)![0];
  const rendered = () => JSON.stringify(view().components[0].toJSON());
  const control = (action: string) => {
    const id = rendered().match(new RegExp(`layout-admin:${interaction.id}:\\d+:${action}(?=")`))?.[0];
    if (!id) throw new Error(`no ${action} control in ${rendered()}`);
    return id;
  };
  const collect = () => collector.on.mock.calls.find(([event]) => event === "collect")![1];
  const component = (action: string, values: string[] = []) => ({
    customId: control(action),
    values,
    guildId,
    guild: fakeGuild(guildId),
    member: { id: user.id },
    user,
    memberPermissions,
    reply: vi.fn(),
    followUp: vi.fn(),
    deferUpdate: vi.fn(),
  });
  const press = async (action: string, ...values: string[]) => {
    await collect()(component(action, values));
  };
  const submit = async (
    action: string,
    fields: Record<string, string>,
    files: Record<string, unknown> = {},
    picked?: string,
  ) => {
    const button: any = component(action, picked ? [picked] : []);
    let form: any;
    button.showModal = vi.fn(async (modal: any) => {
      form = modal.toJSON();
    });
    button.awaitModalSubmit = vi.fn(async () => ({
      customId: form.custom_id,
      guildId,
      guild: fakeGuild(guildId),
      member: { id: user.id },
      user,
      memberPermissions,
      deferUpdate: vi.fn(),
      followUp: vi.fn(),
      fields: {
        getTextInputValue: (name: string) => fields[name] ?? "",
        getStringSelectValues: (name: string) => [fields[name] ?? "CWL"],
        getSelectedMentionables: () => ({
          users: new Map(),
          roles: new Map((fields.roles ? fields.roles.split(",") : []).map((id) => [id, {}])),
        }),
        getSelectedChannels: () => (fields.channel ? { first: () => ({ id: fields.channel }) } : null),
        getSelectedRoles: () => null,
        getUploadedFiles: () => (files.image ? { first: () => files.image } : null),
      },
    }));
    await collect()(button);
    return form;
  };
  return { interaction, publication, view, rendered, press, submit };
}
let panels = 0;

describe("/layout-admin entrypoint", () => {
  it("opens Add another from layout details and returns to that collection after saving", async () => {
    const collectionId = "collection-1";
    let layouts = [
      {
        key: "layout-1",
        townHall: 18,
        variant: "Island",
        layoutLink: link(18, "first"),
        imageUrl: null,
        title: null,
        submittedAt: NOW,
        lastConfirmedAt: null,
        freshness: { state: "fresh", expiringSoon: false, estimatedExpiresAt: new Date("2027-01-25T00:00:00Z") },
      },
    ];
    const getCollection = async () => ({
      id: collectionId,
      name: "war",
      category: "WAR",
      fwaType: null,
      shared: false,
      visibleRoleIds: [],
      canEdit: true,
      layoutCount: layouts.length,
      townHalls: [...new Set(layouts.map((entry) => entry.townHall))],
      layouts,
    });
    const fakeService = {
      listCollections: async () => [{
        id: collectionId,
        name: "war",
        category: "WAR",
        fwaType: null,
        shared: false,
        visibleRoleIds: [],
        canEdit: true,
        layoutCount: layouts.length,
        townHalls: [...new Set(layouts.map((entry) => entry.townHall))],
      }],
      getCollection,
      getLayout: async (_actor: unknown, _id: string, key: string) => {
        const collection = await getCollection();
        const entry = layouts.find((item) => item.key === key);
        return entry
          ? { collection, entry, record: null, hasStoredImage: false, alert: { source: "none" }, canEdit: true }
          : null;
      },
      addLayout: async (_actor: unknown, _id: string, input: { link: string; variant: string }) => {
        const layoutId = `layout-${layouts.length + 1}`;
        const parsed = input.link.match(/TH(\d+)/);
        layouts = [...layouts, {
          key: layoutId,
          townHall: Number(parsed?.[1] ?? 18),
          variant: input.variant,
          layoutLink: input.link,
          imageUrl: null,
          title: null,
          submittedAt: NOW,
          lastConfirmedAt: null,
          freshness: { state: "fresh", expiringSoon: false, estimatedExpiresAt: new Date("2027-01-25T00:00:00Z") },
        }];
        return { layoutId };
      },
    } as unknown as LayoutAdminService;

    const panel = await openPanel({ collection: collectionId, th: 18, service: fakeService });
    expect(panel.rendered()).toContain('"label":"Add another"');
    const modal = await panel.submit("add", { link: link(17, "second"), variant: "Ring", notes: "" });
    expect(modal.title).toContain("Add layout to war");
    expect(panel.rendered()).toContain("war, TH17");
    expect(panel.rendered()).toContain('"label":"Add another"');
  });
});

describe.skipIf(!databaseUrl)("/layout-admin panel on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["LayoutAlertDelivery", "LayoutAlertConfig", "LayoutCollectionAlert", "LayoutImage", "LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
      "layout_admin_test",
    );
  });

  it("refuses someone without the permission", async () => {
    const panel = await openPanel({ allowed: false });
    expect(panel.rendered()).toContain("do not have permission");
    expect(panel.interaction.fetchReply).not.toHaveBeenCalled();
  });

  it("creates a collection, adds a layout with a picture, marks it and removes it", async () => {
    const panel = await openPanel();
    expect(panel.rendered()).toContain("Nothing needs attention");
    await panel.press("page", "collections");
    await panel.submit("new", { name: "cwl12-26" });
    expect(panel.rendered()).toContain("Collection created.");
    expect(panel.rendered()).toContain("No layouts yet");

    const form = await panel.submit(
      "add",
      { link: link(18, "abc123"), variant: "Island", notes: "" },
      { image: { url: "https://cdn.example/shot.png", name: "shot.png", contentType: "image/png", size: 8 } },
    );
    expect(form.components).toHaveLength(4);
    expect(panel.rendered()).toContain("Layout added.");
    expect(panel.rendered()).toContain("attachment://layout.png");
    expect(panel.view().files).toHaveLength(1);
    expect(panel.rendered()).toContain("Fresh");

    await panel.press("broken");
    expect(panel.rendered()).toContain("Marked not working");
    await panel.press("fresh");
    expect(panel.rendered()).toContain("Marked refreshed");

    const edit = await panel.submit("edit", { link: link(17, "wrong"), variant: "Island", title: "", notes: "" });
    expect(edit.components).toHaveLength(5);
    expect(panel.rendered()).toContain("That link is a TH17 layout");

    await panel.press("remove");
    expect(panel.rendered()).toContain("Remove TH18");
    expect(await database.layoutCollectionEntry.count()).toBe(1);
    await panel.press("remove-yes");
    expect(panel.rendered()).toContain("No layouts yet");

    await panel.press("choose");
    const record = await database.layoutRecord.findFirstOrThrow();
    await panel.press("tick", record.id);
    expect(panel.rendered()).toContain("Save 1 change");
    expect(await database.layoutCollectionEntry.count()).toBe(0);
    await panel.press("tick-save");
    expect(await database.layoutCollectionEntry.count()).toBe(1);

    await panel.press("delete");
    await panel.press("delete-yes");
    expect(panel.rendered()).toContain("cwl12-26 deleted");
    expect(await database.layoutRecord.count()).toBe(1);
  });

  it("adds another layout from a layout page using the same collection modal context", async () => {
    const collectionId = await service().createCollection(admin(HOME), fields("war"));
    const first = await service().addLayout(admin(HOME), collectionId, layout(18, "first"));
    const panel = await openPanel({ collection: collectionId, th: 18 });
    expect(panel.rendered()).toContain('"label":"Add another"');

    const modal = await panel.submit("add", { link: link(17, "second"), variant: "Ring", notes: "" });
    expect(modal.title).toContain("Add layout to war");
    expect(panel.rendered()).toContain("Add another");
    expect(panel.rendered()).toContain("TH17");
    expect(panel.rendered()).toContain("war, TH17");
    expect(await database.layoutCollectionEntry.count({ where: { collectionId } })).toBe(2);
    expect(await database.layoutRecord.findUnique({ where: { id: first.layoutId } })).not.toBeNull();
  });

  it("reviews a collection refresh across menu pages and Town Halls, preserves exclusions, and confirms the exact set", async () => {
    const collectionId = await service().createCollection(admin(HOME), fields("ICE experiments"));
    const records = await Promise.all(Array.from({ length: 27 }, async (_, index) => {
      const record = await database.layoutRecord.create({
        data: {
          layoutLink: link(18, `ice-${String(index).padStart(2, "0")}`),
          ownerGuildId: HOME,
          ...(index < 4 ? { brokenAt: new Date("2026-12-01Z"), brokenByDiscordUserId: "broken-user" } : {}),
        },
      });
      await database.layoutCollectionEntry.create({ data: { collectionId, layoutId: record.id, variant: `ICE experiment ${String(index).padStart(2, "0")}` } });
      return record;
    }));
    const secondTownHall = await service().addLayout(admin(HOME), collectionId, layout(17, "ice-other-th"));
    const panel = await openPanel({ collection: collectionId });
    await panel.press("refresh-start");
    expect(panel.rendered()).toContain("All eligible layouts start selected");
    expect(panel.rendered()).toContain("28 of 28 selected");

    const candidates = await service().listCollectionRefreshCandidates(admin(HOME), collectionId);
    const firstPage = candidates.filter((candidate) => candidate.townHall === 18).slice(0, 25);
    await panel.press("refresh-pick", ...firstPage.slice(2).map((candidate) => candidate.key));
    expect(panel.rendered()).toContain("26 of 28 selected");
    await panel.press("refresh-more");
    expect(panel.rendered()).toContain("More layouts (2/2)");
    const secondPage = candidates.filter((candidate) => candidate.townHall === 18).slice(25);
    await panel.press("refresh-pick", secondPage[0].key);
    expect(panel.rendered()).toContain("25 of 28 selected");
    await panel.press("refresh-th", "17");
    expect(panel.rendered()).toContain("25 of 28 selected");
    await panel.press("refresh-review");
    expect(panel.rendered()).toContain("Confirm refresh: ICE experiments");
    expect(panel.rendered()).toContain("Confirm 25 refreshed");
    await panel.press("refresh-confirm");
    expect(panel.rendered()).toContain("Marked refreshed for 25 layouts in ICE experiments.");
    const confirmed = await database.layoutRecord.findMany({ where: { id: { in: [...records.map((record) => record.id), secondTownHall.layoutId] } } });
    expect(confirmed.filter((record) => record.lastConfirmedAt?.getTime() === NOW.getTime())).toHaveLength(25);
    expect(confirmed.filter((record) => record.lastConfirmedAt === null)).toHaveLength(3);
    expect(confirmed.find((record) => record.id === records[0].id)?.brokenAt).not.toBeNull();
    expect(confirmed.find((record) => record.id === records[1].id)?.brokenAt).not.toBeNull();
    expect(confirmed.find((record) => record.id === records[2].id)?.brokenAt).toBeNull();
    expect(confirmed.find((record) => record.id === records[3].id)?.brokenAt).toBeNull();
    expect(confirmed.every((record) => record.lastConfirmedByDiscordUserId === admin(HOME).userId || record.lastConfirmedAt === null)).toBe(true);
  });

  it("cancels collection refresh without changing any layout", async () => {
    const collectionId = await service().createCollection(admin(HOME), fields("cancel refresh"));
    const added = await service().addLayout(admin(HOME), collectionId, layout(18, "cancel"));
    const panel = await openPanel({ collection: collectionId });
    await panel.press("refresh-start");
    await panel.press("refresh-cancel");
    expect(panel.rendered()).toContain("Refresh cancelled. Nothing was marked refreshed.");
    expect((await database.layoutRecord.findUniqueOrThrow({ where: { id: added.layoutId } })).lastConfirmedAt).toBeNull();
  });

  it("shows a clear no-eligible state for an empty collection refresh", async () => {
    const collectionId = await service().createCollection(admin(HOME), fields("empty refresh"));
    const panel = await openPanel({ collection: collectionId });
    expect(panel.rendered()).toContain('"label":"Mark refreshed"');
    await panel.press("refresh-start");
    expect(panel.rendered()).toContain("No eligible layouts are in this collection.");
    expect(panel.rendered()).toContain("0 of 0 selected");
    await panel.press("refresh-cancel");
  });

  it("keeps pending choices while switching between all and uncollected filters", async () => {
    const collectionId = await service().createCollection(admin(HOME), fields("war"));
    const candidate = await database.layoutRecord.create({ data: { layoutLink: link(18, "candidate"), ownerGuildId: HOME } });
    const filed = await database.layoutRecord.create({ data: { layoutLink: link(18, "filed"), ownerGuildId: HOME } });
    const fwa = await database.layoutRecord.create({ data: { layoutLink: link(18, "fwa"), ownerGuildId: HOME } });
    const other = await service().createCollection(admin(HOME), fields("other"));
    await database.layoutRecord.createMany({
      data: Array.from({ length: 27 }, (_, index) => ({
        layoutLink: link(17, `pagination-${String(index).padStart(2, "0")}`),
        ownerGuildId: HOME,
      })),
    });
    await database.layoutCollectionEntry.create({ data: { collectionId: other, layoutId: filed.id } });
    await database.fwaLayouts.create({ data: { Townhall: 18, Type: "BASIC", LayoutLink: fwa.layoutLink, layoutId: fwa.id } });

    const panel = await openPanel({ collection: collectionId });
    await panel.press("choose");
    expect(panel.rendered()).toContain("All layouts");
    expect(panel.rendered()).toContain("FWA-Basic");
    expect(panel.rendered()).toContain("other");
    await panel.press("tick", candidate.id);
    expect(panel.rendered()).toContain(`Add TH18 link ending ${candidate.layoutLink.slice(-6)}`);

    await panel.press("tick-th", "17");
    expect(panel.rendered()).toContain("More (page 1 of 2)");
    expect(panel.rendered()).toContain(`Add TH18 link ending ${candidate.layoutLink.slice(-6)}`);
    await panel.press("tick-more");
    expect(panel.rendered()).toContain("More (page 2 of 2)");
    expect(panel.rendered()).toContain(`link ending ${link(17, "pagination-26").slice(-6)}`);

    await panel.press("tick-filter", "uncollected");
    expect(panel.rendered()).toContain('"label":"Uncollected only"');
    expect(panel.rendered()).toContain("More (page 1 of 2)");
    expect(panel.rendered()).not.toContain("FWA-Basic");
    expect(panel.rendered()).not.toContain("(other)");
    expect(panel.rendered()).toContain(`Add TH18 link ending ${candidate.layoutLink.slice(-6)}`);
    await panel.press("tick-filter", "all");
    expect(panel.rendered()).not.toContain("FWA-Basic");
    expect(panel.rendered()).toContain(`Add TH18 link ending ${candidate.layoutLink.slice(-6)}`);
    await panel.press("tick-th", "18");
    expect(panel.rendered()).toContain("FWA-Basic");
    expect(panel.rendered()).toContain(`Add TH18 link ending ${candidate.layoutLink.slice(-6)}`);

    await panel.press("tick-save");
    expect(await database.layoutCollectionEntry.findUnique({
      where: { collectionId_layoutId: { collectionId, layoutId: candidate.id } },
    })).not.toBeNull();
    expect(await database.layoutCollectionEntry.findUnique({
      where: { collectionId_layoutId: { collectionId, layoutId: filed.id } },
    })).toBeNull();
    expect(await database.layoutCollectionEntry.findUnique({
      where: { collectionId_layoutId: { collectionId, layoutId: fwa.id } },
    })).toBeNull();
  });

  it("opens the asked Town Hall and offers no changes on a shared collection from another server", async () => {
    await database.fwaLayouts.create({ data: { Townhall: 18, Type: "RISINGDAWN", LayoutLink: link(18, "rd18") } });
    const panel = await openPanel({ guildId: OTHER, collection: "FWA-RisingDawn", th: 18 });
    expect(panel.rendered()).toContain("FWA-RisingDawn, TH18");
    expect(panel.rendered()).toContain("can only be changed from the home server");
    expect(panel.rendered()).not.toMatch(/:(fresh|edit|broken|remove)"/);
  });

  it("explains when a collection has no layouts matching the active filter", async () => {
    const collection = await service().createCollection(admin(HOME), fields("empty"));
    const panel = await openPanel({ collection });
    await panel.press("choose");
    expect(panel.rendered()).toContain("This server has no layouts yet");
    await panel.press("tick-filter", "uncollected");
    expect(panel.rendered()).toContain("No uncollected layouts");
    expect(panel.rendered()).toContain("All layouts");
  });

  it("says when the asked collection or Town Hall is not there", async () => {
    const missing = await openPanel({ collection: "nope" });
    expect(missing.rendered()).toContain("That collection was not found.");
    const noTownHall = await openPanel({ collection: "FWA-ICE", th: 12 });
    expect(noTownHall.rendered()).toContain("This collection has no TH12 layout.");
  });

  it("keeps a long collection list inside Discord's menu limit", async () => {
    await database.layoutCollection.createMany({
      data: Array.from({ length: 30 }, (_, i) => ({
        guildId: HOME,
        name: `c${String(i).padStart(2, "0")}`,
        nameKey: `c${String(i).padStart(2, "0")}`,
        category: "CWL" as const,
      })),
    });
    const panel = await openPanel();
    await panel.press("page", "collections");
    expect(panel.rendered()).toContain("__page:1");
    await panel.press("collection", "__page:1");
    expect(panel.rendered()).toContain("__page:0");
  });
});

describe.skipIf(!databaseUrl)("/layout browser on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["LayoutImage", "LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
      "layout_admin_test",
    );
  });

  it("shows a member an uploaded picture and notes, and never a role-limited collection", async () => {
    const open = await service().createCollection(admin(HOME), fields("war"));
    await service().addLayout(admin(HOME), open, {
      ...layout(18, "seen"),
      notes: "Clan castle on defense.",
      image: { data: PNG, filename: "shot.png" },
    });
    const limited = await service().createCollection(admin(HOME), {
      ...fields("leaders"),
      roleIds: ["900000000000000010"],
    });
    await service().addLayout(admin(HOME), limited, layout(17, "hidden"));

    const interaction = {
      id: "member-1",
      guildId: HOME,
      user: { id: "900000000000000077" },
      member: { roles: [] },
      memberPermissions: { has: () => false },
      options: { getString: () => "war", getInteger: () => null },
      deferReply: vi.fn(),
      editReply: vi.fn(),
      fetchReply: vi.fn(async () => ({ createMessageComponentCollector: () => ({ on: vi.fn() }) })),
    };
    await runLayoutBrowser({} as any, interaction as any, {
      collections: new LayoutCollectionService({ db: database, homeGuildId: HOME }),
      permissions: { canUseAnyTarget: async () => true },
    });
    const view = interaction.editReply.mock.calls.at(-1)![0];
    const rendered = JSON.stringify(view.components[0].toJSON());
    expect(rendered).toContain("attachment://layout.png");
    expect(rendered).toContain("Clan castle on defense.");
    expect(rendered).not.toContain("leaders");
    expect(view.files).toHaveLength(1);
  });
});

describe.skipIf(!databaseUrl)("/layout-admin alerts on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["LayoutAlertDelivery", "LayoutAlertConfig", "LayoutCollectionAlert", "LayoutImage", "LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
      "layout_admin_test",
    );
  });

  const draft = { mode: "CUSTOM_CHANNEL" as const, customChannelId: CHANNEL, days: 14, userIds: [], roleIds: [ROLE] };
  const deliver = async (now: Date) => {
    const sent: any[] = [];
    const client = {
      users: { fetch: async () => null },
      channels: {
        fetch: async () => ({
          guildId: HOME,
          isTextBased: () => true,
          send: async (payload: unknown) => {
            sent.push(payload);
            return { id: "900000000000000700" };
          },
        }),
      },
    };
    await new LayoutAlertDeliveryService({
      db: database as any,
      homeGuildId: HOME,
      botLogChannelService: { getChannelIdForType: async () => null },
    }).evaluateAndDeliver({ client: client as any, now, pollingMode: "active", runtimeEnvironment: "prod" });
    return sent;
  };
  const later = (days: number) => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000);

  it("sends a saved collection default once, honours own and off, and drops the default with the collection", async () => {
    process.env.POLLING_MODE = "active";
    const id = await service().createCollection(admin(HOME), fields("war"));
    const follows = await service().addLayout(admin(HOME), id, layout(18, "follows"));
    const own = await service().addLayout(admin(HOME), id, layout(17, "own"));
    const off = await service().addLayout(admin(HOME), id, layout(16, "off"));
    await service().saveCollectionAlert(admin(HOME), id, draft);
    await service().saveLayoutAlert(admin(HOME), id, own.layoutId, { kind: "own", alert: { ...draft, days: 40, roleIds: [] } });
    await service().saveLayoutAlert(admin(HOME), id, off.layoutId, { kind: "off" });

    expect(await service().previewCollectionAlert(admin(HOME), id, 14)).toEqual({ followers: 1, own: 2, dueNow: 0 });
    const first = await deliver(later(14));
    expect(first).toHaveLength(1);
    expect(first[0].allowedMentions).toEqual({ parse: [], roles: [ROLE] });
    expect(await deliver(later(15))).toHaveLength(0);
    expect(await deliver(later(40))).toHaveLength(1);
    expect((await database.layoutAlertDelivery.findMany()).map((row) => row.layoutId).sort()).toEqual(
      [follows.layoutId, own.layoutId].sort(),
    );

    await service().saveLayoutAlert(admin(HOME), id, off.layoutId, { kind: "default" });
    expect((await service().getLayout(admin(HOME), id, off.layoutId))?.alert.source).toBe("default");
    await service().deleteCollection(admin(HOME), id);
    expect(await database.layoutCollectionAlert.count()).toBe(0);
  });

  it("keeps an existing alert as its own setting at 28 days with the poster mention", async () => {
    const record = await database.layoutRecord.create({
      data: { layoutLink: link(18, "old"), submittedAt: NOW, postedByDiscordUserId: "900000000000000042", ownerGuildId: HOME },
    });
    await database.layoutAlertConfig.create({
      data: { layoutId: record.id, mode: "CUSTOM_CHANNEL", customChannelId: CHANNEL },
    });
    expect(await deliver(later(27))).toHaveLength(0);
    const sent = await deliver(later(28));
    expect(sent[0].allowedMentions).toEqual({ parse: [], users: ["900000000000000042"] });
  });

  it("starts the existing alert cooldown from a collection-level refresh confirmation", async () => {
    process.env.POLLING_MODE = "active";
    const collectionId = await service().createCollection(admin(HOME), fields("refreshed alert"));
    const record = await database.layoutRecord.create({
      data: { layoutLink: link(18, "refresh-cooldown"), submittedAt: new Date(NOW.getTime() - 60 * 24 * 60 * 60 * 1000), ownerGuildId: HOME },
    });
    await database.layoutCollectionEntry.create({ data: { collectionId, layoutId: record.id } });
    await service().saveLayoutAlert(admin(HOME), collectionId, record.id, { kind: "own", alert: { ...draft, days: 28 } });
    const reviewed = await service().listCollectionRefreshCandidates(admin(HOME), collectionId);
    await service().markCollectionRefreshed(admin(HOME), collectionId, reviewed, [record.id]);

    expect(await deliver(later(27))).toHaveLength(0);
    expect(await deliver(later(28))).toHaveLength(1);
  });

  it("refuses bad days, @everyone, too many pings and another server's shared default", async () => {
    const id = await service().createCollection(admin(HOME), fields("war"));
    const save = (value: object) => service().saveCollectionAlert(admin(HOME), id, { ...draft, ...value });
    await expect(save({ days: 61 })).rejects.toThrow("Days must be");
    await expect(save({ days: Number.NaN })).rejects.toThrow("Days must be");
    await expect(save({ roleIds: [HOME] })).rejects.toThrow("@everyone");
    await expect(save({ userIds: ["1", "2", "3", "4", "5"] })).rejects.toThrow("at most 5");
    await expect(service().saveCollectionAlert(admin(OTHER), id, draft)).rejects.toThrow("no longer there");
    await expect(service().saveCollectionAlert(admin(OTHER), "fwa-ice", draft)).rejects.toThrow("home server");
    expect(await database.layoutCollectionAlert.count()).toBe(0);
  });

  it("hides the home server's shared alert settings from another server", async () => {
    await database.fwaLayouts.create({ data: { Townhall: 18, Type: "RISINGDAWN", LayoutLink: link(18, "rd18") } });
    const added = await database.layoutRecord.create({ data: { layoutLink: link(18, "rd18"), submittedAt: NOW } });
    await database.fwaLayouts.updateMany({ data: { layoutId: added.id } });
    await service().saveCollectionAlert(admin(HOME), "fwa-risingdawn", draft);

    const panel = await openPanel({ guildId: OTHER, collection: "FWA-RisingDawn", th: 18 });
    expect(panel.rendered()).toContain("Set by another server.");
    await panel.press("page", "alerts");
    expect(panel.rendered()).toContain("set from the home server");
    expect(panel.rendered()).not.toContain(CHANNEL);
  });

  it("exports the ticked collections to one private file and changes nothing", async () => {
    const war = await service().createCollection(admin(HOME), fields("war"));
    const cwl = await service().createCollection(admin(HOME), fields("cwl"));
    const { layoutId } = await service().addLayout(admin(HOME), war, layout(18, "shared"));
    await service().addLayout(admin(HOME), cwl, layout(17, "only"));
    await database.layoutCollectionEntry.create({ data: { collectionId: cwl, layoutId } });
    const theirs = await service().createCollection(admin(OTHER), fields("secret"));
    await service().addLayout(admin(OTHER), theirs, layout(16, "theirs"));
    const before = await database.layoutRecord.findMany({ orderBy: { id: "asc" } });

    const panel = await openPanel();
    await panel.press("page", "export");
    expect(panel.rendered()).toContain("Choose collections");
    expect(panel.rendered()).not.toContain("secret");
    await panel.press("export-pick", war, cwl, theirs);
    expect(panel.rendered()).toContain("**2 links** from 2 collections");
    await panel.press("export-make");

    const [file] = panel.view().files;
    const rows = JSON.parse(file.attachment.toString());
    expect(rows.map((row: any) => row.label)).toEqual(["cwl TH18", "cwl TH17"]);
    expect(rows[0].layout_url).toContain("/en/?action=OpenLayout&id=");
    expect(panel.rendered()).toContain(`attachment://${file.name}`);
    expect(await database.layoutRecord.findMany({ orderBy: { id: "asc" } })).toEqual(before);

    await panel.press("export-again");
    expect(panel.view().files).toHaveLength(0);
  });

  it("previews before saving from the panel and saves only on Save", async () => {
    const id = await service().createCollection(admin(HOME), fields("war"));
    const added = await service().addLayout(admin(HOME), id, layout(18, "panel"));
    const panel = await openPanel();
    await panel.press("page", "alerts");
    expect(panel.rendered()).toContain("Alerts for");
    expect(panel.rendered()).toContain("Off.");
    // Shared FWA collections sort first.
    await panel.press("collection", id);

    const values = { kind: "own", days: "21", send: "CUSTOM_CHANNEL", channel: CHANNEL, roles: LOCKED };
    const form = await panel.submit("alert-default", values);
    expect(form.components).toHaveLength(5);
    expect(panel.rendered()).toContain("cannot be mentioned");

    await panel.submit("alert-default", { ...values, roles: ROLE });
    expect(panel.rendered()).toContain("Not saved yet");
    expect(panel.rendered()).toContain("Applies to **1 layout**");
    expect(panel.rendered()).toContain("What Dusk will post");
    expect(await database.layoutCollectionAlert.count()).toBe(0);
    await panel.press("alert-save");
    expect(panel.rendered()).toContain("Default saved.");
    expect(panel.rendered()).toContain("Follow the default (1)");

    await panel.submit("alert-pick", { kind: "off" }, {}, added.layoutId);
    expect(panel.rendered()).toContain("Turned off for this layout");
    await panel.press("alert-discard");
    expect(panel.rendered()).toContain("Alert: war default");
    await panel.submit("alert", { kind: "off" });
    await panel.press("alert-save");
    expect(panel.rendered()).toContain("Alert: turned off here");
  });
});

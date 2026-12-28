import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runLayoutAdmin } from "../src/commands/LayoutAdmin";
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
      ["LayoutImage", "LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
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

/** A minimal Discord stand-in: it records each panel and replays presses on its controls. */
async function openPanel(options: { guildId?: string; allowed?: boolean; collection?: string; th?: number } = {}) {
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
    service: service(),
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
    user,
    memberPermissions,
    reply: vi.fn(),
    followUp: vi.fn(),
    deferUpdate: vi.fn(),
  });
  const press = async (action: string, ...values: string[]) => {
    await collect()(component(action, values));
  };
  const submit = async (action: string, fields: Record<string, string>, files: Record<string, unknown> = {}) => {
    const button: any = component(action);
    let form: any;
    button.showModal = vi.fn(async (modal: any) => {
      form = modal.toJSON();
    });
    button.awaitModalSubmit = vi.fn(async () => ({
      customId: form.custom_id,
      guildId,
      user,
      memberPermissions,
      deferUpdate: vi.fn(),
      followUp: vi.fn(),
      fields: {
        getTextInputValue: (name: string) => fields[name] ?? "",
        getStringSelectValues: () => ["CWL"],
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

describe.skipIf(!databaseUrl)("/layout-admin panel on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["LayoutImage", "LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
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

  it("opens the asked Town Hall and offers no changes on a shared collection from another server", async () => {
    await database.fwaLayouts.create({ data: { Townhall: 18, Type: "RISINGDAWN", LayoutLink: link(18, "rd18") } });
    const panel = await openPanel({ guildId: OTHER, collection: "FWA-RisingDawn", th: 18 });
    expect(panel.rendered()).toContain("FWA-RisingDawn, TH18");
    expect(panel.rendered()).toContain("can only be changed from the home server");
    expect(panel.rendered()).not.toMatch(/:(fresh|edit|broken|remove)"/);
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

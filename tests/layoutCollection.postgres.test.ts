import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LayoutCollectionService } from "../src/services/LayoutCollectionService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Layout collections read through LayoutCollectionService from PostgreSQL.
 * Skipped unless LAYOUT_COLLECTION_PG_TEST_URL names a disposable database.
 */
const databaseUrl = process.env.LAYOUT_COLLECTION_PG_TEST_URL;
if (databaseUrl) assertDisposableDatabaseUrl(databaseUrl, "layout_collection_test");
const database = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const HOME = "900000000000000001";
const OTHER = "900000000000000002";
const CWL_ROLE = "900000000000000010";

const service = () => new LayoutCollectionService({ db: database, homeGuildId: HOME });
const member = (guildId: string, roleIds: string[] = []) => ({ guildId, roleIds, isAdmin: false });
const admin = (guildId: string) => ({ guildId, roleIds: [], isAdmin: true });
const link = (townHall: number, tag: string) =>
  `https://link.clashofclans.com/en?action=OpenLayout&id=TH${townHall}%3AWB%3A${tag}`;

async function record(townHall: number, tag: string, discordGuildId: string | null = HOME) {
  return database.layoutRecord.create({ data: { layoutLink: link(townHall, tag), discordGuildId } });
}

async function collection(guildId: string, name: string, visibleRoleIds: string[] = []) {
  return database.layoutCollection.create({
    data: {
      guildId,
      name,
      nameKey: name.toLowerCase(),
      category: "CWL",
      visibleRoles: { create: visibleRoleIds.map((roleId) => ({ roleId })) },
    },
  });
}

async function add(collectionId: string, layoutId: string, variant: string | null = null) {
  await database.layoutCollectionEntry.create({ data: { collectionId, layoutId, variant } });
}

const names = (rows: { name: string }[]) => rows.map((row) => row.name);

afterAll(async () => {
  await database.$disconnect();
});

describe.skipIf(!databaseUrl)("layout collections on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(
      database,
      databaseUrl!,
      ["LayoutCollectionRole", "LayoutCollectionEntry", "LayoutCollection", "FwaLayouts", "LayoutRecord"],
      "layout_collection_test",
    );
  });

  it("shows the FWA designations as shared collections without copying them", async () => {
    const th18 = await database.layoutRecord.create({
      data: { layoutLink: link(18, "rd18"), imageUrl: "https://example.test/rd18.png" },
    });
    await database.fwaLayouts.create({
      data: { Townhall: 18, Type: "RISINGDAWN", LayoutLink: link(18, "rd18"), layoutId: th18.id },
    });
    // A legacy row that was never associated with a record still reads.
    await database.fwaLayouts.create({
      data: { Townhall: 17, Type: "RISINGDAWN", LayoutLink: link(17, "rd17"), ImageUrl: null },
    });

    const listed = await service().listForViewer(member(OTHER));
    expect(listed).toMatchObject([{ name: "FWA-RisingDawn", shared: true, townHalls: [18, 17], layoutCount: 2 }]);
    expect(listed).toHaveLength(1);
    const found = await service().findForViewer("fwa-risingdawn", member(OTHER));
    expect(found?.layouts).toMatchObject([
      { townHall: 18, layoutId: th18.id, layoutLink: link(18, "rd18"), imageUrl: "https://example.test/rd18.png" },
      { townHall: 17, layoutId: null, layoutLink: link(17, "rd17"), imageUrl: null },
    ]);
    expect(await database.layoutCollectionEntry.count()).toBe(0);
  });

  it("keeps a server's collections and restricted collections away from others", async () => {
    const cwl = await collection(HOME, "cwl12-26", [CWL_ROLE]);
    const legends = await collection(HOME, "legends12-26");
    const layout = await record(18, "a");
    await add(cwl.id, layout.id, "Island");
    await add(legends.id, layout.id);

    expect(names(await service().listForViewer(member(HOME)))).toEqual(["legends12-26"]);
    expect(names(await service().listForViewer(member(HOME, [CWL_ROLE])))).toEqual(["cwl12-26", "legends12-26"]);
    expect(names(await service().listForViewer(admin(HOME)))).toContain("cwl12-26");
    expect(await service().findForViewer("cwl12-26", member(HOME))).toBeNull();
    expect((await service().findForViewer("CWL12-26", member(HOME, [CWL_ROLE])))?.layouts).toMatchObject([
      { townHall: 18, variant: "Island", layoutId: layout.id },
    ]);
    // Another server sees neither, even as an administrator.
    expect(await service().findForViewer("legends12-26", admin(OTHER))).toBeNull();
    expect(names(await service().listForViewer(admin(OTHER)))).not.toContain("legends12-26");
  });

  it("hides empty collections from members and keeps them for administrators", async () => {
    await collection(HOME, "cwl01-27");

    expect(await service().listForViewer(member(HOME))).toEqual([]);
    expect(await service().findForViewer("cwl01-27", member(HOME))).toBeNull();
    expect(names(await service().listForViewer(admin(HOME)))).toEqual(
      expect.arrayContaining(["cwl01-27", "FWA-Basic", "FWA-ICE", "FWA-RisingDawn"]),
    );
  });

  it("lets only home server administrators edit the shared collections", async () => {
    await collection(OTHER, "mine");
    const editable = async (viewer: ReturnType<typeof admin>) =>
      names((await service().listForViewer(viewer)).filter((row) => row.canEdit));

    expect(await editable(admin(HOME))).toEqual(["FWA-Basic", "FWA-ICE", "FWA-RisingDawn"]);
    expect(await editable(admin(OTHER))).toEqual(["mine"]);
    await database.fwaLayouts.create({ data: { Townhall: 18, Type: "ICE", LayoutLink: link(18, "ice") } });
    expect(await editable(member(HOME))).toEqual([]);
  });

  it("lists a server's layouts that are in no collection", async () => {
    const sorted = await record(18, "sorted");
    const loose = await record(17, "loose");
    const unposted = await record(16, "unposted", null);
    const fwa = await record(15, "fwa");
    await record(14, "theirs", OTHER);
    await add((await collection(HOME, "cwl12-26")).id, sorted.id);
    await database.fwaLayouts.create({ data: { Townhall: 15, Type: "BASIC", LayoutLink: fwa.layoutLink, layoutId: fwa.id } });

    const ids = async (guildId: string) => (await service().listUncollected(guildId)).map((row) => row.layoutId);
    expect(await ids(HOME)).toEqual([loose.id, unposted.id]);
    expect(await ids(OTHER)).not.toContain(unposted.id);
  });

  it("does not let a server's own collection stand in for a shared one", async () => {
    const copycat = await collection(HOME, "FWA-ICE");
    await add(copycat.id, (await record(18, "copycat")).id);

    expect(await service().findForViewer("fwa-ice", admin(HOME))).toMatchObject({ shared: true, layoutCount: 0 });
  });

  it("never deletes a layout record along with a collection or its entry", async () => {
    const cwl = await collection(HOME, "cwl12-26");
    const layout = await record(18, "kept");
    await add(cwl.id, layout.id);

    await database.layoutCollectionEntry.deleteMany({ where: { collectionId: cwl.id } });
    await database.layoutCollection.delete({ where: { id: cwl.id } });

    expect(await database.layoutRecord.findUnique({ where: { id: layout.id } })).not.toBeNull();
  });

  it("refuses a duplicate name in one server", async () => {
    await collection(HOME, "cwl12-26");
    await expect(collection(HOME, "cwl12-26")).rejects.toThrow();
    await expect(collection(OTHER, "cwl12-26")).resolves.toBeDefined();
  });
});

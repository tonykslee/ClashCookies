import { FwaLayoutType, LayoutCollectionCategory, Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../prisma";
import { parseClashLayoutLink } from "./ClashLayoutLinkService";

/** Who is reading. `isAdmin` means the caller already passed the command's administrator check. */
export type LayoutCollectionViewer = {
  guildId: string;
  roleIds: readonly string[];
  isAdmin: boolean;
};

export type LayoutCollectionLayout = {
  /** Null only for a legacy FWA designation that has no LayoutRecord. */
  layoutId: string | null;
  townHall: number;
  variant: string | null;
  layoutLink: string;
  imageUrl: string | null;
  title: string | null;
  submittedAt: Date | null;
  lastConfirmedAt: Date | null;
  brokenAt: Date | null;
};

export type LayoutCollectionSummary = {
  id: string;
  name: string;
  category: LayoutCollectionCategory;
  fwaType: FwaLayoutType | null;
  shared: boolean;
  visibleRoleIds: string[];
  canEdit: boolean;
  layoutCount: number;
  /** Highest first. */
  townHalls: number[];
};

export type LayoutCollectionDetail = LayoutCollectionSummary & { layouts: LayoutCollectionLayout[] };

/**
 * The FWA collections every server can view and only the home server can edit. Their layouts are the
 * FwaLayouts designations of their type, so the mapping is never copied.
 */
export const SHARED_FWA_COLLECTIONS = [
  { id: "fwa-risingdawn", name: "FWA-RisingDawn", fwaType: "RISINGDAWN" },
  { id: "fwa-ice", name: "FWA-ICE", fwaType: "ICE" },
  { id: "fwa-basic", name: "FWA-Basic", fwaType: "BASIC" },
] as const satisfies readonly { id: string; name: string; fwaType: FwaLayoutType }[];

type SharedFwaCollection = (typeof SHARED_FWA_COLLECTIONS)[number];

type LayoutCollectionDb = Pick<PrismaClient, "layoutCollection" | "fwaLayouts" | "layoutRecord">;

export type LayoutCollectionServiceOptions = {
  db?: LayoutCollectionDb;
  /** The server that owns the shared FWA collections and unposted layouts. Defaults to `GUILD_ID`. */
  homeGuildId?: string | null;
};

const collectionInclude = {
  visibleRoles: true,
  entries: { include: { layout: true }, orderBy: [{ addedAt: "asc" }, { layoutId: "asc" }] },
} satisfies Prisma.LayoutCollectionInclude;

type CollectionRow = Prisma.LayoutCollectionGetPayload<{ include: typeof collectionInclude }>;

/** Purpose: one read owner for layout collections and who may see them. It never writes. */
export class LayoutCollectionService {
  private readonly db: LayoutCollectionDb;
  private readonly homeGuildId: string;

  constructor(options: LayoutCollectionServiceOptions = {}) {
    this.db = options.db ?? prisma;
    this.homeGuildId = String(options.homeGuildId ?? process.env.GUILD_ID ?? "").trim();
  }

  /** Purpose: list the collections this viewer may open. Empty ones are shown to administrators only. */
  async listForViewer(viewer: LayoutCollectionViewer): Promise<LayoutCollectionSummary[]> {
    return (await this.listDetailsForViewer(viewer)).map(({ layouts: _layouts, ...summary }) => summary);
  }

  /** Purpose: the same collections with their layouts, read in one pass. */
  async listDetailsForViewer(viewer: LayoutCollectionViewer): Promise<LayoutCollectionDetail[]> {
    const rows = await this.db.layoutCollection.findMany({
      where: { guildId: viewer.guildId },
      include: collectionInclude,
    });
    const details = [
      ...(await this.readShared(SHARED_FWA_COLLECTIONS, viewer)),
      ...rows.filter((row) => mayView(row, viewer)).map((row) => describeOwn(row, viewer)),
    ];
    return details
      .filter((detail) => viewer.isAdmin || detail.layoutCount > 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Purpose: open one collection by name (any case) or id; null when this viewer may not see it. */
  async findForViewer(
    nameOrId: string,
    viewer: LayoutCollectionViewer,
  ): Promise<LayoutCollectionDetail | null> {
    const value = nameOrId.trim();
    const key = value.toLowerCase();
    // A shared name wins, so a server's own collection cannot stand in for an FWA one.
    const shared = SHARED_FWA_COLLECTIONS.find(
      (collection) => collection.name.toLowerCase() === key || collection.id === value,
    );
    let detail: LayoutCollectionDetail | null = null;
    if (shared) {
      [detail] = await this.readShared([shared], viewer);
    } else {
      const row = await this.db.layoutCollection.findFirst({
        where: { guildId: viewer.guildId, OR: [{ nameKey: key }, { id: value }] },
        include: collectionInclude,
      });
      if (row && mayView(row, viewer)) detail = describeOwn(row, viewer);
    }
    return detail && (viewer.isAdmin || detail.layoutCount > 0) ? detail : null;
  }

  /** Purpose: what the browser shows about one layout beyond its collection entry, picture included. */
  async getLayoutPresentation(layoutId: string) {
    return this.db.layoutRecord.findUnique({
      where: { id: layoutId },
      select: {
        description: true,
        discordGuildId: true,
        discordChannelId: true,
        discordMessageId: true,
        image: { select: { data: true, filename: true } },
      },
    });
  }

  /**
   * Purpose: list the server's layouts that no collection of its own holds and FWA does not designate.
   * Layouts that were never posted to a server belong to the home server.
   */
  async listUncollected(guildId: string): Promise<LayoutCollectionLayout[]> {
    const records = await this.db.layoutRecord.findMany({
      where: {
        OR: [
          { discordGuildId: guildId },
          { discordGuildId: null, ownerGuildId: guildId },
          ...(this.isHome(guildId) ? [{ discordGuildId: null, ownerGuildId: null }] : []),
        ],
        fwaLayouts: { none: {} },
        collectionEntries: { none: { collection: { guildId } } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return sortLayouts(records.flatMap((record) => fromRecord(record, null)));
  }

  private isHome(guildId: string): boolean {
    return this.homeGuildId !== "" && guildId === this.homeGuildId;
  }

  private async readShared(
    collections: readonly SharedFwaCollection[],
    viewer: LayoutCollectionViewer,
  ): Promise<LayoutCollectionDetail[]> {
    const designations = await this.db.fwaLayouts.findMany({
      where: { Type: { in: collections.map((collection) => collection.fwaType) } },
      include: { layoutRecord: true },
    });
    return collections.map((collection) =>
      describeCollection(
        {
          ...collection,
          category: "FWA",
          shared: true,
          visibleRoleIds: [],
          canEdit: viewer.isAdmin && this.isHome(viewer.guildId),
        },
        designations
          .filter((designation) => designation.Type === collection.fwaType)
          .map((designation) => ({
            layoutId: designation.layoutRecord?.id ?? null,
            townHall: designation.Townhall,
            variant: null,
            layoutLink: designation.layoutRecord?.layoutLink ?? designation.LayoutLink,
            imageUrl: designation.layoutRecord?.imageUrl ?? designation.ImageUrl,
            title: designation.layoutRecord?.title ?? null,
            submittedAt: designation.layoutRecord?.submittedAt ?? null,
            lastConfirmedAt: designation.layoutRecord?.lastConfirmedAt ?? null,
            brokenAt: designation.layoutRecord?.brokenAt ?? null,
          })),
      ),
    );
  }
}

function describeCollection(
  collection: Omit<LayoutCollectionSummary, "layoutCount" | "townHalls">,
  unsorted: LayoutCollectionLayout[],
): LayoutCollectionDetail {
  const layouts = sortLayouts(unsorted);
  return {
    ...collection,
    layoutCount: layouts.length,
    townHalls: [...new Set(layouts.map((layout) => layout.townHall))],
    layouts,
  };
}

function describeOwn(row: CollectionRow, viewer: LayoutCollectionViewer): LayoutCollectionDetail {
  return describeCollection(
    {
      id: row.id,
      name: row.name,
      category: row.category,
      fwaType: null,
      shared: false,
      visibleRoleIds: row.visibleRoles.map((role) => role.roleId),
      canEdit: viewer.isAdmin,
    },
    row.entries.flatMap((entry) => fromRecord(entry.layout, entry.variant)),
  );
}

/** Purpose: limit a server's collection to its chosen roles and administrators. */
function mayView(row: CollectionRow, viewer: LayoutCollectionViewer): boolean {
  if (row.guildId !== viewer.guildId) return false;
  return (
    viewer.isAdmin ||
    row.visibleRoles.length === 0 ||
    row.visibleRoles.some((role) => viewer.roleIds.includes(role.roleId))
  );
}

/** A record's Town Hall comes from its link; a link that cannot be parsed has none and is not listed. */
function fromRecord(
  record: {
    id: string;
    layoutLink: string;
    imageUrl: string | null;
    title: string | null;
    submittedAt: Date | null;
    lastConfirmedAt: Date | null;
    brokenAt: Date | null;
  },
  variant: string | null,
): LayoutCollectionLayout[] {
  try {
    return [
      {
        layoutId: record.id,
        townHall: parseClashLayoutLink(record.layoutLink).townHall,
        variant,
        layoutLink: record.layoutLink,
        imageUrl: record.imageUrl,
        title: record.title,
        submittedAt: record.submittedAt,
        lastConfirmedAt: record.lastConfirmedAt,
        brokenAt: record.brokenAt,
      },
    ];
  } catch {
    return [];
  }
}

/** Highest Town Hall first; layouts of one Town Hall keep the order they arrived in. */
function sortLayouts(layouts: LayoutCollectionLayout[]): LayoutCollectionLayout[] {
  return [...layouts].sort((a, b) => b.townHall - a.townHall);
}

export const layoutCollectionService = new LayoutCollectionService();

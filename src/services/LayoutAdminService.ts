import { LayoutAlertMode, LayoutCollectionCategory, LayoutRecord, Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../prisma";
import { InvalidClashLayoutLinkError, parseClashLayoutLink } from "./ClashLayoutLinkService";
import { FwaLayoutService } from "./FwaLayoutService";
import {
  EffectiveLayoutAlert,
  encodeLayoutAlertPings,
  LAYOUT_ALERT_MAX_DAYS,
  LAYOUT_ALERT_MAX_PINGS,
  LAYOUT_ALERT_MIN_DAYS,
  LAYOUT_ALERT_TARGET_INCLUDE,
  LayoutAlertSettings,
  layoutAlertSettings,
  resolveEffectiveLayoutAlert,
} from "./LayoutAlertPolicy";
import {
  LayoutCollectionDetail,
  LayoutCollectionLayout,
  LayoutCollectionService,
  LayoutCollectionSummary,
  SHARED_FWA_COLLECTIONS,
} from "./LayoutCollectionService";
import { buildLayoutExport, LayoutExportResult } from "./LayoutExport";
import { estimateLayoutFreshness, LayoutFreshness } from "./LayoutFreshness";
import {
  DuplicateLayoutLinkError,
  LayoutReplacementKindMismatchError,
  LayoutService,
} from "./LayoutService";

export const LAYOUT_COLLECTION_NAME_MAX_LENGTH = 40;
export const LAYOUT_VARIANT_MAX_LENGTH = 40;
export const LAYOUT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/** The signed-in administrator. `isDiscordAdmin` is Discord's Administrator permission, not a role grant. */
export type LayoutAdminActor = { guildId: string; userId: string; isDiscordAdmin: boolean };

export type LayoutImageUpload = { data: Buffer; filename: string };

/** A message the administrator can act on. Nothing was written when one is thrown. */
export class LayoutAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LayoutAdminError";
  }
}

export type LayoutAdminEntry = LayoutCollectionLayout & {
  /** Stable within a collection: the LayoutRecord id, or the Town Hall of a legacy FWA row without one. */
  key: string;
  freshness: LayoutFreshness;
};

export type LayoutAdminCollection = Omit<LayoutCollectionDetail, "layouts"> & { layouts: LayoutAdminEntry[] };

export type LayoutAdminLayout = {
  collection: LayoutAdminCollection;
  entry: LayoutAdminEntry;
  record: LayoutRecord | null;
  hasStoredImage: boolean;
  alert: EffectiveLayoutAlert;
  canEdit: boolean;
};

/** An alert as an administrator fills it in. */
export type LayoutAlertDraft = Pick<LayoutAlertSettings, "mode" | "customChannelId" | "days" | "userIds" | "roleIds">;

export type LayoutAlertChoice = { kind: "own"; alert: LayoutAlertDraft } | { kind: "off" } | { kind: "default" };

export type LayoutCollectionAlerts = {
  collection: LayoutAdminCollection;
  default: LayoutAlertSettings | null;
  layouts: { entry: LayoutAdminEntry; alert: EffectiveLayoutAlert }[];
};

export type LayoutAttention = { collection: LayoutAdminCollection; entry: LayoutAdminEntry };

export type LayoutChoice = {
  layoutId: string;
  townHall: number;
  variant: string | null;
  /** A short name for lists, without the Town Hall. */
  name: string;
  /** Another collection that already holds it, when this one does not. */
  from: string | null;
  member: boolean;
};

type CollectionFields = { name: string; category: LayoutCollectionCategory; roleIds: string[] };

export type LayoutAdminServiceOptions = {
  db?: PrismaClient;
  homeGuildId?: string | null;
  now?: () => Date;
};

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const NOT_FOUND = "That is no longer there. Nothing was changed.";
const VIEW_ONLY =
  "This layout is shared by every FWA server and can only be changed by an administrator of the home server.";

/** Purpose: the one write owner for /layout-admin; every change is checked against the server it came from. */
export class LayoutAdminService {
  private readonly db: PrismaClient;
  private readonly homeGuildId: string;
  private readonly now: () => Date;
  private readonly collections: LayoutCollectionService;
  private readonly layouts: LayoutService;
  private readonly fwaLayouts: FwaLayoutService;

  constructor(options: LayoutAdminServiceOptions = {}) {
    this.db = options.db ?? prisma;
    this.homeGuildId = String(options.homeGuildId ?? process.env.GUILD_ID ?? "").trim();
    this.now = options.now ?? (() => new Date());
    this.collections = new LayoutCollectionService({ db: this.db, homeGuildId: this.homeGuildId });
    this.layouts = new LayoutService({ db: this.db, now: this.now });
    this.fwaLayouts = new FwaLayoutService({ db: this.db, layoutService: this.layouts });
  }

  /** Purpose: list this server's collections and the shared FWA ones, including empty ones. */
  async listCollections(actor: LayoutAdminActor): Promise<LayoutCollectionSummary[]> {
    const rows = await this.collections.listForViewer(this.viewer(actor));
    return rows.map((row) => ({ ...row, canEdit: this.mayEditCollection(actor, row) }));
  }

  async getCollection(actor: LayoutAdminActor, nameOrId: string): Promise<LayoutAdminCollection | null> {
    const detail = await this.collections.findForViewer(nameOrId, this.viewer(actor));
    return detail ? this.toAdminCollection(actor, detail) : null;
  }

  private toAdminCollection(actor: LayoutAdminActor, detail: LayoutCollectionDetail): LayoutAdminCollection {
    const now = this.now();
    return {
      ...detail,
      canEdit: this.mayEditCollection(actor, detail),
      layouts: detail.layouts.map((layout) => ({
        ...layout,
        key: layout.layoutId ?? `th${layout.townHall}`,
        freshness: estimateLayoutFreshness(layout, now),
      })),
    };
  }

  async getLayout(actor: LayoutAdminActor, collectionId: string, key: string): Promise<LayoutAdminLayout | null> {
    const collection = await this.getCollection(actor, collectionId);
    const entry = collection?.layouts.find((layout) => layout.key === key);
    if (!collection || !entry) return null;
    const row = entry.layoutId
      ? await this.db.layoutRecord.findUnique({
          where: { id: entry.layoutId },
          include: {
            ...LAYOUT_ALERT_TARGET_INCLUDE,
            alertConfig: true,
            image: { select: { layoutId: true } },
          },
        })
      : null;
    const canEdit =
      collection.canEdit && (!row || this.mayEditRecord(actor, row, row.fwaLayouts.length > 0));
    return {
      collection,
      entry,
      record: row,
      hasStoredImage: Boolean(row?.image),
      alert: row
        ? resolveEffectiveLayoutAlert({
            layout: row,
            config: row.alertConfig,
            defaults: await this.db.layoutCollectionAlert.findMany(),
            homeGuildId: this.homeGuildId,
          })
        : { source: "none" },
      canEdit,
    };
  }

  /** Purpose: the chosen collections this administrator may see, as import files. Nothing is written. */
  async exportLinks(
    actor: LayoutAdminActor,
    collectionIds: readonly string[],
  ): Promise<LayoutExportResult & { collections: { name: string; layouts: number }[] }> {
    const chosen = (await this.collections.listDetailsForViewer(this.viewer(actor))).filter((detail) =>
      collectionIds.includes(detail.id),
    );
    return {
      ...buildLayoutExport(chosen, this.now()),
      collections: chosen.map((detail) => ({ name: detail.name, layouts: detail.layoutCount })),
    };
  }

  /** Purpose: one collection's default and what each of its layouts actually gets. */
  async getCollectionAlerts(actor: LayoutAdminActor, collectionId: string): Promise<LayoutCollectionAlerts | null> {
    const collection = await this.getCollection(actor, collectionId);
    if (!collection) return null;
    const ids = collection.layouts.flatMap((layout) => (layout.layoutId ? [layout.layoutId] : []));
    const [records, defaults] = await Promise.all([
      this.db.layoutRecord.findMany({
        where: { id: { in: ids } },
        include: { ...LAYOUT_ALERT_TARGET_INCLUDE, alertConfig: true },
      }),
      this.db.layoutCollectionAlert.findMany(),
    ]);
    const byId = new Map(records.map((record) => [record.id, record]));
    const own = defaults.find((row) => row.guildId === actor.guildId && row.collectionKey === collection.id);
    return {
      collection,
      default: own ? layoutAlertSettings(own) : null,
      layouts: collection.layouts.map((entry) => {
        const record = entry.layoutId ? byId.get(entry.layoutId) : undefined;
        const alert: EffectiveLayoutAlert = record
          ? resolveEffectiveLayoutAlert({
              layout: record,
              config: record.alertConfig,
              defaults,
              homeGuildId: this.homeGuildId,
            })
          : { source: "none" };
        return { entry, alert };
      }),
    };
  }

  /** Purpose: what saving a default would change: who follows it and how many are already due. */
  async previewCollectionAlert(
    actor: LayoutAdminActor,
    collectionId: string,
    days: number,
  ): Promise<{ followers: number; own: number; dueNow: number }> {
    const alerts = await this.getCollectionAlerts(actor, collectionId);
    if (!alerts) throw new LayoutAdminError(NOT_FOUND);
    const followers = alerts.layouts.filter(({ alert }) => alert.source === "default" || alert.source === "none");
    const cutoff = this.now().getTime() - days * 24 * 60 * 60 * 1000;
    const due = followers.flatMap(({ entry }) =>
      entry.layoutId && entry.freshness.anchorAt && !entry.brokenAt && entry.freshness.anchorAt.getTime() <= cutoff
        ? [{ layoutId: entry.layoutId, freshnessAnchorAt: entry.freshness.anchorAt }]
        : [],
    );
    const sent = due.length
      ? await this.db.layoutAlertDelivery.findMany({
          where: { status: "SENT", OR: due },
          select: { layoutId: true },
          distinct: ["layoutId"],
        })
      : [];
    return {
      followers: followers.length,
      own: alerts.layouts.length - followers.length,
      dueNow: due.length - sent.length,
    };
  }

  /** Purpose: give one layout its own alert, turn it off, or hand it back to the collection default. */
  async saveLayoutAlert(
    actor: LayoutAdminActor,
    collectionId: string,
    key: string,
    choice: LayoutAlertChoice,
  ): Promise<void> {
    const alert = choice.kind === "own" ? validateLayoutAlertDraft(actor, choice.alert) : null;
    const { record } = await this.requireEditableLayout(actor, collectionId, key);
    const layoutId = record.id;
    if (choice.kind === "default") {
      await this.db.layoutAlertConfig.deleteMany({ where: { layoutId } });
      return;
    }
    if (alert && alert.mode !== LayoutAlertMode.DEFAULT_CHANNEL && alert.mode !== LayoutAlertMode.CUSTOM_CHANNEL) {
      if (!record.postedByDiscordUserId) {
        throw new LayoutAdminError("This layout has no recorded poster, so it cannot be sent by DM.");
      }
    }
    const data = alert
      ? {
          mode: alert.mode,
          customChannelId: alert.customChannelId,
          days: alert.days,
          pings: encodeLayoutAlertPings(alert.userIds, alert.roleIds),
          off: false,
          pingPoster: false,
          guildId: actor.guildId,
        }
      : { off: true, guildId: actor.guildId };
    await this.db.layoutAlertConfig.upsert({
      where: { layoutId },
      create: { mode: LayoutAlertMode.DEFAULT_CHANNEL, ...data, layoutId },
      update: data,
    });
  }

  /** Purpose: set or clear the alert every layout of a collection follows unless it says otherwise. */
  async saveCollectionAlert(
    actor: LayoutAdminActor,
    collectionId: string,
    draft: LayoutAlertDraft | null,
  ): Promise<void> {
    const alert = draft ? validateLayoutAlertDraft(actor, draft) : null;
    const collection = await this.getCollection(actor, collectionId);
    if (!collection) throw new LayoutAdminError(NOT_FOUND);
    if (!collection.canEdit) throw new LayoutAdminError(VIEW_ONLY);
    const id = { guildId: actor.guildId, collectionKey: collection.id };
    if (!alert) {
      await this.db.layoutCollectionAlert.deleteMany({ where: id });
      return;
    }
    const data = {
      mode: alert.mode,
      customChannelId: alert.customChannelId,
      days: alert.days,
      pings: encodeLayoutAlertPings(alert.userIds, alert.roleIds),
      updatedByDiscordUserId: actor.userId,
    };
    await this.db.layoutCollectionAlert.upsert({
      where: { guildId_collectionKey: id },
      create: { ...id, ...data },
      update: data,
    });
  }

  /** Purpose: the only read of the picture bytes. */
  async getImage(layoutId: string): Promise<LayoutImageUpload | null> {
    const image = await this.db.layoutImage.findUnique({ where: { layoutId } });
    return image ? { data: image.data, filename: image.filename } : null;
  }

  /** Purpose: layouts this administrator can act on that are not working, old, nearly old or never confirmed. */
  async listNeedingAttention(
    actor: LayoutAdminActor,
  ): Promise<{ collections: number; layouts: number; items: LayoutAttention[] }> {
    const details = await this.collections.listDetailsForViewer(this.viewer(actor));
    const seen = new Set<string>();
    const all = new Set<string>();
    const items: LayoutAttention[] = [];
    for (const detail of details) {
      const collection = this.toAdminCollection(actor, detail);
      for (const entry of collection.layouts) {
        const identity = entry.layoutId ?? `${collection.id}:${entry.key}`;
        all.add(identity);
        const { state, expiringSoon } = entry.freshness;
        if (!collection.canEdit || seen.has(identity)) continue;
        if (state === "broken" || state === "expired" || state === "unknown" || expiringSoon) {
          seen.add(identity);
          items.push({ collection, entry });
        }
      }
    }
    const rank = ({ entry }: LayoutAttention) =>
      entry.freshness.state === "broken"
        ? 0
        : entry.freshness.state === "expired"
          ? 1
          : entry.freshness.expiringSoon
            ? 2
            : 3;
    const expiry = ({ entry }: LayoutAttention) => entry.freshness.estimatedExpiresAt?.getTime() ?? 0;
    items.sort((a, b) => rank(a) - rank(b) || expiry(a) - expiry(b));
    return { collections: details.length, layouts: all.size, items };
  }

  async createCollection(actor: LayoutAdminActor, input: CollectionFields): Promise<string> {
    const name = validateName(input.name);
    try {
      const row = await this.db.layoutCollection.create({
        data: {
          guildId: actor.guildId,
          name,
          nameKey: name.toLowerCase(),
          category: input.category,
          createdByDiscordUserId: actor.userId,
          visibleRoles: { create: this.roleRows(actor, input.roleIds) },
        },
      });
      return row.id;
    } catch (error) {
      throw nameTaken(error, name);
    }
  }

  async updateCollection(actor: LayoutAdminActor, collectionId: string, input: CollectionFields): Promise<void> {
    const name = validateName(input.name);
    await this.requireOwnCollection(actor, collectionId);
    try {
      await this.db.$transaction([
        this.db.layoutCollectionRole.deleteMany({ where: { collectionId } }),
        this.db.layoutCollection.update({
          where: { id: collectionId },
          data: {
            name,
            nameKey: name.toLowerCase(),
            category: input.category,
            visibleRoles: { create: this.roleRows(actor, input.roleIds) },
          },
        }),
      ]);
    } catch (error) {
      throw nameTaken(error, name);
    }
  }

  /** Purpose: remove one collection. Its layouts, images and history are kept. */
  async deleteCollection(actor: LayoutAdminActor, collectionId: string): Promise<void> {
    await this.requireOwnCollection(actor, collectionId);
    await this.db.$transaction([
      this.db.layoutCollectionEntry.deleteMany({ where: { collectionId } }),
      this.db.layoutCollectionRole.deleteMany({ where: { collectionId } }),
      this.db.layoutCollectionAlert.deleteMany({ where: { guildId: actor.guildId, collectionKey: collectionId } }),
      this.db.layoutCollection.delete({ where: { id: collectionId } }),
    ]);
  }

  /** Purpose: the layouts that could belong to a collection: its own and the server's other layouts. */
  async listChoices(actor: LayoutAdminActor, collectionId: string): Promise<LayoutChoice[]> {
    await this.requireOwnCollection(actor, collectionId);
    const records = await this.db.layoutRecord.findMany({
      where: { OR: [{ collectionEntries: { some: { collectionId } } }, ...this.ownedBy(actor.guildId)] },
      include: {
        fwaLayouts: { select: { Type: true } },
        collectionEntries: {
          where: { collection: { guildId: actor.guildId } },
          include: { collection: { select: { name: true } } },
          orderBy: { addedAt: "asc" },
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return records.flatMap((record) => {
      const townHall = townHallOf(record.layoutLink);
      if (townHall === null) return [];
      const own = record.collectionEntries.find((entry) => entry.collectionId === collectionId);
      const held = own ?? record.collectionEntries[0];
      const fwaName = SHARED_FWA_COLLECTIONS.find((c) => c.fwaType === record.fwaLayouts[0]?.Type)?.name;
      const variant = held?.variant ?? null;
      return [
        {
          layoutId: record.id,
          townHall,
          variant,
          name: variant ?? record.title?.trim() ?? `link ending ${record.layoutLink.slice(-6)}`,
          from: own ? null : (held?.collection.name ?? fwaName ?? null),
          member: Boolean(own),
        },
      ];
    });
  }

  /** Purpose: apply one saved selection as additions and removals, so a concurrent change is not undone. */
  async applyChoices(
    actor: LayoutAdminActor,
    collectionId: string,
    change: { add: string[]; remove: string[] },
  ): Promise<{ added: number; removed: number }> {
    const choices = new Map((await this.listChoices(actor, collectionId)).map((c) => [c.layoutId, c]));
    const add = change.add.flatMap((id) => {
      const choice = choices.get(id);
      if (!choice) throw new LayoutAdminError(NOT_FOUND);
      return choice.member ? [] : [{ collectionId, layoutId: id, variant: choice.variant }];
    });
    const [removed, added] = await this.db.$transaction([
      this.db.layoutCollectionEntry.deleteMany({ where: { collectionId, layoutId: { in: change.remove } } }),
      this.db.layoutCollectionEntry.createMany({ data: add, skipDuplicates: true }),
    ]);
    return { added: added.count, removed: removed.count };
  }

  /** Purpose: add a link to one collection. A new link starts its countdown now. */
  async addLayout(
    actor: LayoutAdminActor,
    collectionId: string,
    input: { link: string; variant: string; notes: string; image: LayoutImageUpload | null },
  ): Promise<{ layoutId: string }> {
    const parsed = parseLink(input.link);
    const collection = await this.getCollection(actor, collectionId);
    if (!collection) throw new LayoutAdminError(NOT_FOUND);
    if (!collection.canEdit) throw new LayoutAdminError(VIEW_ONLY);
    const variant = optionalText(input.variant, LAYOUT_VARIANT_MAX_LENGTH, "Layout name");
    const notes = input.notes.trim() || null;
    const image = input.image ? validateImage(input.image) : null;

    const existing = await this.db.layoutRecord.findUnique({
      where: { layoutLink: parsed.layoutLink },
      include: { fwaLayouts: { select: { Type: true } }, collectionEntries: { where: { collectionId } } },
    });
    if (existing && !this.mayEditRecord(actor, existing, existing.fwaLayouts.length > 0)) {
      throw new LayoutAdminError(
        existing.fwaLayouts.length > 0 ? VIEW_ONLY : "That link is already tracked by another server.",
      );
    }
    if (existing?.collectionEntries.length) {
      throw new LayoutAdminError("That link is already in this collection.");
    }

    let layoutId: string;
    if (collection.shared) {
      if (parsed.townHall < 8) throw new LayoutAdminError("FWA collections start at TH8.");
      if (collection.layouts.some((layout) => layout.townHall === parsed.townHall)) {
        throw new LayoutAdminError(
          `${collection.name} already has a TH${parsed.townHall} layout. Open it and choose Edit to replace its link.`,
        );
      }
      const designation = await this.fwaLayouts.setCanonicalLayout({
        layoutLink: parsed.layoutLink,
        type: collection.fwaType!,
        postedByDiscordUserId: actor.userId,
        ...(notes ? { description: notes } : {}),
      });
      layoutId = designation.layoutRecord!.id;
    } else {
      const record =
        existing ??
        (await this.db.layoutRecord.create({
          data: {
            layoutLink: parsed.layoutLink,
            postedByDiscordUserId: actor.userId,
            ownerGuildId: actor.guildId,
            submittedAt: this.now(),
          },
        }));
      layoutId = record.id;
      if (notes) await this.layouts.updatePresentation(layoutId, { description: notes });
      await this.db.layoutCollectionEntry.create({ data: { collectionId: collection.id, layoutId, variant } });
    }
    if (image) await this.saveImage(layoutId, image);
    return { layoutId };
  }

  /**
   * Purpose: edit one layout in place. Only a changed link restarts the countdown, and it must keep the Town Hall
   * and layout kind. Fields left undefined are unchanged.
   */
  async editLayout(
    actor: LayoutAdminActor,
    collectionId: string,
    key: string,
    input: { link?: string; variant?: string; title?: string; notes?: string; image?: LayoutImageUpload | null },
  ): Promise<{ record: LayoutRecord; previous: LayoutRecord }> {
    const { collection, entry, record: previous } = await this.requireEditableLayout(actor, collectionId, key);
    const variant =
      input.variant === undefined || collection.shared
        ? undefined
        : optionalText(input.variant, LAYOUT_VARIANT_MAX_LENGTH, "Layout name");
    const image = input.image ? validateImage(input.image) : null;
    const replacement = input.link === undefined ? null : parseLink(input.link);
    let record = previous;
    if (replacement && replacement.layoutLink !== previous.layoutLink) {
      if (replacement.townHall !== entry.townHall) {
        throw new LayoutAdminError(
          `That link is a TH${replacement.townHall} layout and this one is TH${entry.townHall}. Copy the TH${entry.townHall} link and try again.`,
        );
      }
      try {
        record = await this.layouts.replaceLink({
          id: previous.id,
          expectedOldLayoutLink: previous.layoutLink,
          replacementLink: replacement.layoutLink,
        });
      } catch (error) {
        if (error instanceof DuplicateLayoutLinkError) {
          throw new LayoutAdminError("That link already belongs to another layout.");
        }
        if (error instanceof LayoutReplacementKindMismatchError) {
          throw new LayoutAdminError("That link is a different kind of base (war or home village) than this one.");
        }
        throw error;
      }
    }
    if (input.title !== undefined || input.notes !== undefined) {
      record = await this.layouts.updatePresentation(record.id, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.notes !== undefined ? { description: input.notes } : {}),
      });
    }
    if (variant !== undefined) {
      await this.db.layoutCollectionEntry.updateMany({
        where: { collectionId: collection.id, layoutId: record.id },
        data: { variant },
      });
    }
    if (image) {
      await this.saveImage(record.id, image);
      record = await this.db.layoutRecord.findUniqueOrThrow({ where: { id: record.id } });
    }
    return { record, previous };
  }

  /** Purpose: an administrator confirms the link still works, which restarts its countdown. */
  async markRefreshed(actor: LayoutAdminActor, collectionId: string, key: string): Promise<void> {
    const { record } = await this.requireEditableLayout(actor, collectionId, key);
    await this.db.layoutRecord.update({
      where: { id: record.id },
      data: {
        lastConfirmedAt: this.now(),
        lastConfirmedByDiscordUserId: actor.userId,
        brokenAt: null,
        brokenByDiscordUserId: null,
      },
    });
  }

  async markNotWorking(actor: LayoutAdminActor, collectionId: string, key: string): Promise<void> {
    const { record } = await this.requireEditableLayout(actor, collectionId, key);
    await this.db.layoutRecord.update({
      where: { id: record.id },
      data: { brokenAt: this.now(), brokenByDiscordUserId: actor.userId },
    });
  }

  /** Purpose: take a layout out of one collection, or its FWA designation. The record is never deleted. */
  async removeLayout(actor: LayoutAdminActor, collectionId: string, key: string): Promise<void> {
    const found = await this.getLayout(actor, collectionId, key);
    if (!found) throw new LayoutAdminError(NOT_FOUND);
    if (!found.collection.canEdit) throw new LayoutAdminError(VIEW_ONLY);
    if (found.collection.shared) {
      await this.db.fwaLayouts.deleteMany({
        where: { Type: found.collection.fwaType!, Townhall: found.entry.townHall },
      });
    } else {
      await this.db.layoutCollectionEntry.deleteMany({
        where: { collectionId: found.collection.id, layoutId: found.entry.layoutId! },
      });
    }
  }

  /** Purpose: keep uploaded bytes as the layout's picture, replacing any external image address. */
  private async saveImage(layoutId: string, image: LayoutImageUpload & { contentType: string }): Promise<void> {
    const data = { data: image.data, filename: image.filename, contentType: image.contentType };
    await this.db.layoutImage.upsert({ where: { layoutId }, create: { layoutId, ...data }, update: data });
    await this.layouts.updatePresentation(layoutId, { imageUrl: null });
  }

  private async requireEditableLayout(
    actor: LayoutAdminActor,
    collectionId: string,
    key: string,
  ): Promise<LayoutAdminLayout & { record: LayoutRecord }> {
    const found = await this.getLayout(actor, collectionId, key);
    if (!found) throw new LayoutAdminError(NOT_FOUND);
    if (!found.canEdit) throw new LayoutAdminError(VIEW_ONLY);
    if (found.record) return { ...found, record: found.record };
    // A legacy FWA row gets its LayoutRecord the first time it is changed, without inventing freshness.
    const record = await this.db.$transaction(async (tx) => {
      const created = await this.layouts.getOrCreate(
        { layoutLink: found.entry.layoutLink, ...(found.entry.imageUrl ? { imageUrl: found.entry.imageUrl } : {}) },
        tx.layoutRecord,
        { submittedAt: null },
      );
      await tx.fwaLayouts.updateMany({
        where: { Type: found.collection.fwaType!, Townhall: found.entry.townHall },
        data: { layoutId: created.id },
      });
      return created;
    });
    return { ...found, entry: { ...found.entry, layoutId: record.id }, record };
  }

  private async requireOwnCollection(actor: LayoutAdminActor, collectionId: string): Promise<void> {
    const row = await this.db.layoutCollection.findFirst({
      where: { id: collectionId, guildId: actor.guildId },
      select: { id: true },
    });
    if (!row) throw new LayoutAdminError(NOT_FOUND);
  }

  private viewer(actor: LayoutAdminActor) {
    return { guildId: actor.guildId, roleIds: [], isAdmin: true };
  }

  private mayEditCollection(actor: LayoutAdminActor, collection: { shared: boolean }): boolean {
    return !collection.shared || this.isHomeAdministrator(actor);
  }

  private isHomeAdministrator(actor: LayoutAdminActor): boolean {
    return actor.isDiscordAdmin && this.homeGuildId !== "" && actor.guildId === this.homeGuildId;
  }

  /** A record belongs to the server it was posted in, else the one that added it, else the home server. */
  private mayEditRecord(
    actor: LayoutAdminActor,
    record: Pick<LayoutRecord, "discordGuildId" | "ownerGuildId">,
    designatedForFwa: boolean,
  ): boolean {
    if (designatedForFwa) return this.isHomeAdministrator(actor);
    return (record.discordGuildId ?? record.ownerGuildId ?? this.homeGuildId) === actor.guildId;
  }

  private ownedBy(guildId: string): Prisma.LayoutRecordWhereInput[] {
    return [
      { discordGuildId: guildId },
      { discordGuildId: null, ownerGuildId: guildId },
      ...(guildId === this.homeGuildId ? [{ discordGuildId: null, ownerGuildId: null }] : []),
    ];
  }

  private roleRows(actor: LayoutAdminActor, roleIds: string[]): { roleId: string }[] {
    // Choosing @everyone is the same as no limit.
    return [...new Set(roleIds)].filter((roleId) => roleId !== actor.guildId).map((roleId) => ({ roleId }));
  }
}

export function validateLayoutAlertDraft(actor: LayoutAdminActor, draft: LayoutAlertDraft): LayoutAlertDraft {
  if (!Number.isInteger(draft.days) || draft.days < LAYOUT_ALERT_MIN_DAYS || draft.days > LAYOUT_ALERT_MAX_DAYS) {
    throw new LayoutAdminError(`Days must be a whole number from ${LAYOUT_ALERT_MIN_DAYS} to ${LAYOUT_ALERT_MAX_DAYS}.`);
  }
  const custom = draft.mode === LayoutAlertMode.CUSTOM_CHANNEL;
  if (custom && !draft.customChannelId) throw new LayoutAdminError("Choose the channel to send to.");
  const userIds = [...new Set(draft.userIds)];
  const roleIds = [...new Set(draft.roleIds)];
  if (roleIds.includes(actor.guildId)) throw new LayoutAdminError("Alerts cannot ping @everyone.");
  if (userIds.length + roleIds.length > LAYOUT_ALERT_MAX_PINGS) {
    throw new LayoutAdminError(`Ping at most ${LAYOUT_ALERT_MAX_PINGS} people or roles.`);
  }
  return { ...draft, customChannelId: custom ? draft.customChannelId : null, userIds, roleIds };
}

function validateName(input: string): string {
  const name = input.trim().replaceAll(/\s+/g, " ");
  if (!name || name.length > LAYOUT_COLLECTION_NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
    throw new LayoutAdminError(
      `Use 1 to ${LAYOUT_COLLECTION_NAME_MAX_LENGTH} letters, numbers, spaces, dots, dashes or underscores, starting with a letter or number.`,
    );
  }
  const key = name.toLowerCase();
  if (SHARED_FWA_COLLECTIONS.some((collection) => collection.name.toLowerCase() === key || collection.id === key)) {
    throw new LayoutAdminError(`${name} is one of the shared FWA collections. Choose another name.`);
  }
  return name;
}

function nameTaken(error: unknown, name: string): unknown {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
    ? new LayoutAdminError(`This server already has a collection called ${name}.`)
    : error;
}

function optionalText(input: string, max: number, label: string): string | null {
  const value = input.trim().replaceAll(/\s+/g, " ");
  if (value.length > max) throw new LayoutAdminError(`${label} can be at most ${max} characters.`);
  return value || null;
}

function parseLink(input: string): ReturnType<typeof parseClashLayoutLink> {
  try {
    return parseClashLayoutLink(input);
  } catch (error) {
    if (error instanceof InvalidClashLayoutLinkError) {
      throw new LayoutAdminError("That is not a Clash of Clans layout link. Copy the link from the game and try again.");
    }
    throw error;
  }
}

function townHallOf(link: string): number | null {
  try {
    return parseClashLayoutLink(link).townHall;
  } catch {
    return null;
  }
}

/** Purpose: accept only PNG, JPEG and WebP by their first bytes, within the size cap. */
function validateImage(image: LayoutImageUpload): LayoutImageUpload & { contentType: string } {
  const { data } = image;
  if (data.byteLength > LAYOUT_IMAGE_MAX_BYTES) throw new LayoutAdminError("That picture is larger than 8 MB.");
  const type = data.subarray(0, 4).toString("hex") === "89504e47"
    ? { contentType: "image/png", extension: "png" }
    : data.subarray(0, 3).toString("hex") === "ffd8ff"
      ? { contentType: "image/jpeg", extension: "jpg" }
      : data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP"
        ? { contentType: "image/webp", extension: "webp" }
        : null;
  if (!type) throw new LayoutAdminError("The picture must be a PNG, JPG or WebP file.");
  return { data, filename: `layout.${type.extension}`, contentType: type.contentType };
}

export const layoutAdminService = new LayoutAdminService();

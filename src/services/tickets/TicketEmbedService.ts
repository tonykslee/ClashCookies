/** Purpose: sole writer of the intro embeds a ticket type posts after its opening embed. */
import type { TicketEmbed, TicketType } from "@prisma/client";
import { prisma } from "../../prisma";
import {
  TICKET_LIMITS,
  TicketConfigError,
  assertEmbedHasContent,
  assertEmbedTextBudget,
  normalizeTicketKey,
  validateEmbedColor,
  validateEmbedDescription,
  validateEmbedImageUrl,
  validateEmbedTitle,
} from "./ticketValidation";

export type TicketEmbedDb = Pick<typeof prisma, "ticketType" | "ticketEmbed" | "$transaction">;
type EmbedTables = Pick<TicketEmbedDb, "ticketType" | "ticketEmbed">;

/** Fields left `undefined` are unchanged; `null` clears an optional field. */
export type TicketEmbedPatch = {
  colorHex?: string | null;
  title?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  thumbnailUrl?: string | null;
};

/** Purpose: the order intro embeds are posted in; position is stable and ties fall back to age. */
export const TICKET_EMBED_ORDER = [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }] as const;

export class TicketEmbedService {
  /** Purpose: initialize with an injectable database client. */
  constructor(private readonly db: TicketEmbedDb = prisma) {}

  /** Purpose: list a type's intro embeds in posting order. */
  async listForType(typeId: string, client: Pick<EmbedTables, "ticketEmbed"> = this.db): Promise<TicketEmbed[]> {
    return client.ticketEmbed.findMany({ where: { typeId }, orderBy: [...TICKET_EMBED_ORDER] });
  }

  /** Purpose: load the type and its embeds, or explain that the type does not exist. */
  async list(guildId: string, typeKey: string): Promise<{ type: TicketType; embeds: TicketEmbed[] }> {
    const type = await this.requireType(guildId, typeKey);
    return { type, embeds: await this.listForType(type.id) };
  }

  /** Purpose: count a type's intro embeds. */
  async count(typeId: string): Promise<number> {
    return this.db.ticketEmbed.count({ where: { typeId } });
  }

  /** Purpose: append a new intro embed after the type's existing ones. */
  async add(guildId: string, typeKey: string, input: TicketEmbedPatch): Promise<TicketEmbed> {
    const content = this.validate(input);
    return this.db.$transaction(async (tx) => {
      const type = await this.lockType(guildId, typeKey, tx);
      const existing = await this.listForType(type.id, tx);
      if (existing.length >= TICKET_LIMITS.introEmbedsPerType) {
        throw new TicketConfigError(
          `A ticket type supports at most ${TICKET_LIMITS.introEmbedsPerType} intro embeds. Remove one first.`,
        );
      }
      assertEmbedTextBudget(type, [...existing, content]);
      return tx.ticketEmbed.create({ data: { typeId: type.id, position: existing.length + 1, ...content } });
    });
  }

  /** Purpose: change one intro embed, found by its 1-based position, keeping its place. */
  async edit(guildId: string, typeKey: string, position: number, patch: TicketEmbedPatch): Promise<TicketEmbed> {
    return this.db.$transaction(async (tx) => {
      const { type, embeds, target } = await this.locate(tx, guildId, typeKey, position);
      return this.save(tx, type, embeds, target, patch);
    });
  }

  /**
   * Purpose: save the editor form for one embed. `version` is the embed's `updatedAt` when the form
   * was opened, so a stale form cannot overwrite a newer change. Blank fields clear the value.
   */
  async saveForm(
    guildId: string,
    embedId: string,
    version: number | null,
    input: TicketEmbedPatch,
  ): Promise<{ type: TicketType; embed: TicketEmbed }> {
    return this.db.$transaction(async (tx) => {
      const found = await tx.ticketEmbed.findFirst({ where: { id: embedId } });
      const owner = found ? await tx.ticketType.findFirst({ where: { id: found.typeId, guildId } }) : null;
      if (!found || !owner) throw new TicketConfigError("That intro embed no longer exists.");
      const type = await this.lockType(guildId, owner.key, tx);
      const embeds = await this.listForType(type.id, tx);
      const embed = embeds.find((candidate) => candidate.id === embedId);
      if (!embed) throw new TicketConfigError("That intro embed no longer exists.");
      if (version !== null && embed.updatedAt.getTime() !== version) {
        throw new TicketConfigError(
          "This embed was changed after you opened the editor, so nothing was saved. Run `/ticket embed edit` again.",
        );
      }
      return { type, embed: await this.save(tx, type, embeds, embed, input) };
    });
  }

  /** Purpose: delete one intro embed and close the gap so positions stay 1..n. */
  async remove(guildId: string, typeKey: string, position: number): Promise<TicketEmbed[]> {
    return this.db.$transaction(async (tx) => {
      const { type, embeds, target } = await this.locate(tx, guildId, typeKey, position);
      if (embeds.length === 1 && type.enabled && !type.openingBody) {
        throw new TicketConfigError(
          `\`${type.key}\` is enabled and this is its only intro. Disable it or set an opening message first.`,
        );
      }
      await tx.ticketEmbed.deleteMany({ where: { id: target.id } });
      return this.renumber(tx, embeds.filter((embed) => embed.id !== target.id));
    });
  }

  /** Purpose: move one intro embed to another position, shifting the ones in between. */
  async move(guildId: string, typeKey: string, position: number, to: number): Promise<TicketEmbed[]> {
    return this.db.$transaction(async (tx) => {
      const { embeds, target } = await this.locate(tx, guildId, typeKey, position);
      if (!Number.isInteger(to) || to < 1 || to > embeds.length) {
        throw new TicketConfigError(`Move to a position from 1 to ${embeds.length}.`);
      }
      const reordered = embeds.filter((embed) => embed.id !== target.id);
      reordered.splice(to - 1, 0, target);
      return this.renumber(tx, reordered);
    });
  }

  /** Purpose: validate a full patch into stored values. */
  private validate(patch: TicketEmbedPatch) {
    const content = {
      colorHex: validateEmbedColor(patch.colorHex),
      title: validateEmbedTitle(patch.title),
      description: validateEmbedDescription(patch.description),
      imageUrl: validateEmbedImageUrl(patch.imageUrl, "Image URL"),
      thumbnailUrl: validateEmbedImageUrl(patch.thumbnailUrl, "Thumbnail URL"),
    };
    assertEmbedHasContent(content);
    return content;
  }

  /** Purpose: apply a patch to an embed, then recheck that it is complete and the message still fits. */
  private async save(
    tx: EmbedTables,
    type: TicketType,
    embeds: TicketEmbed[],
    target: TicketEmbed,
    patch: TicketEmbedPatch,
  ): Promise<TicketEmbed> {
    const merged = this.validate({
      colorHex: patch.colorHex === undefined ? target.colorHex : patch.colorHex,
      title: patch.title === undefined ? target.title : patch.title,
      description: patch.description === undefined ? target.description : patch.description,
      imageUrl: patch.imageUrl === undefined ? target.imageUrl : patch.imageUrl,
      thumbnailUrl: patch.thumbnailUrl === undefined ? target.thumbnailUrl : patch.thumbnailUrl,
    });
    assertEmbedTextBudget(type, embeds.map((embed) => (embed.id === target.id ? merged : embed)));
    return tx.ticketEmbed.update({ where: { id: target.id }, data: merged });
  }

  /** Purpose: rewrite positions as 1..n in the given order, touching only rows that moved. */
  private async renumber(tx: EmbedTables, ordered: TicketEmbed[]): Promise<TicketEmbed[]> {
    const result: TicketEmbed[] = [];
    for (const [index, embed] of ordered.entries()) {
      const position = index + 1;
      result.push(
        embed.position === position
          ? embed
          : await tx.ticketEmbed.update({ where: { id: embed.id }, data: { position } }),
      );
    }
    return result;
  }

  /** Purpose: find a type's embed by position or explain what positions exist. */
  private async locate(tx: EmbedTables, guildId: string, typeKey: string, position: number) {
    const type = await this.lockType(guildId, typeKey, tx);
    const embeds = await this.listForType(type.id, tx);
    const target = embeds[position - 1];
    if (!Number.isInteger(position) || !target) {
      throw new TicketConfigError(
        embeds.length === 0
          ? `Ticket type \`${type.key}\` has no intro embeds.`
          : `Ticket type \`${type.key}\` has intro embeds 1 to ${embeds.length}.`,
      );
    }
    return { type, embeds, target };
  }

  /**
   * Purpose: serialize intro changes for one type. Updating the type's row takes its row lock, so a
   * concurrent mutation waits and then reads the committed embeds; the cap, positions and text
   * budget are therefore checked against current state.
   */
  private async lockType(guildId: string, key: string, tx: EmbedTables): Promise<TicketType> {
    const found = await this.requireType(guildId, key, tx);
    // The row returned by this write is read after the lock is held, so it is current state,
    // not what was read before waiting behind another transaction.
    return tx.ticketType.update({ where: { id: found.id }, data: { updatedAt: new Date() } });
  }

  /** Purpose: load a type by key within the guild. */
  private async requireType(
    guildId: string,
    key: string,
    client: Pick<EmbedTables, "ticketType"> = this.db,
  ): Promise<TicketType> {
    const normalized = normalizeTicketKey(key, "Type key");
    const type = await client.ticketType.findUnique({ where: { guildId_key: { guildId, key: normalized } } });
    if (!type) throw new TicketConfigError(`No ticket type \`${normalized}\` exists in this server.`);
    return type;
  }
}

export const ticketEmbedService = new TicketEmbedService();

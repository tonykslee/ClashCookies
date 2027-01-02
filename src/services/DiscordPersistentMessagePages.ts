import type { DiscordEmbedInput } from "../helper/discordMessagePacker";

export type PersistentDiscordMessagePage = {
  content?: string;
  embeds: DiscordEmbedInput[];
  components?: any;
  allowedMentions?: { parse: [] };
};

/** Purpose: reconcile ordered persisted Discord messages while retaining the primary message ID. */
export async function reconcilePersistentDiscordMessagePages(input: {
  primaryId: string;
  continuationIds: readonly string[];
  pages: readonly PersistentDiscordMessagePage[];
  fetch: (messageId: string) => Promise<{ id: string } & Record<string, any> | null>;
  edit: (message: { id: string } & Record<string, any>, page: PersistentDiscordMessagePage) => Promise<void>;
  send: (page: PersistentDiscordMessagePage) => Promise<{ id: string } & Record<string, any>>;
  remove: (message: { id: string } & Record<string, any>) => Promise<void>;
}): Promise<{ ok: true; continuationIds: string[] } | { ok: false; reason: "no_pages" | "primary_missing" | "operation_failed" }> {
  if (input.pages.length === 0) return { ok: false, reason: "no_pages" };
  const primary = await input.fetch(input.primaryId).catch(() => null);
  if (!primary) return { ok: false, reason: "primary_missing" };
  const created: Array<{ id: string } & Record<string, any>> = [];
  const nextIds: string[] = [];
  try {
    await input.edit(primary, input.pages[0]!);
    for (let index = 1; index < input.pages.length; index += 1) {
      const previousId = input.continuationIds[index - 1];
      const previous = previousId ? await input.fetch(previousId).catch(() => null) : null;
      if (previous) {
        await input.edit(previous, input.pages[index]!);
        nextIds.push(previous.id);
      } else {
        const next = await input.send(input.pages[index]!);
        created.push(next);
        nextIds.push(next.id);
      }
    }
    for (const staleId of input.continuationIds.slice(Math.max(0, input.pages.length - 1))) {
      const stale = await input.fetch(staleId).catch(() => null);
      if (stale) await input.remove(stale);
    }
    return { ok: true, continuationIds: nextIds };
  } catch {
    await Promise.all(created.map((message) => input.remove(message).catch(() => undefined)));
    return { ok: false, reason: "operation_failed" };
  }
}

import type { DiscordEmbedInput } from "../helper/discordMessagePacker";

export type PersistentDiscordMessagePage = {
  content?: string;
  embeds: DiscordEmbedInput[];
  components?: any;
  allowedMentions?: { parse: [] };
};

export type PersistentDiscordMessagePageReconcileResult =
  | { ok: true; continuationIds: string[] }
  | { ok: false; reason: "no_pages" | "primary_missing" | "continuation_missing" | "fetch_ambiguous" | "operation_failed" };

const reconcileLocks = new Map<string, Promise<void>>();

/** Purpose: serialize message reconciliation for one persisted owner inside this bot process. */
export async function withPersistentDiscordMessageLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = reconcileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.catch(() => undefined).then(() => gate);
  reconcileLocks.set(key, queued);
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (reconcileLocks.get(key) === queued) reconcileLocks.delete(key);
  }
}

/** Purpose: recognize only Discord's explicit unknown-resource errors as confirmed absence. */
function confirmedMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 10008 || code === 10003;
}

/** Purpose: distinguish present, definitively missing, and ambiguously unavailable owned messages. */
async function fetchOwnedMessage(
  fetch: (messageId: string) => Promise<{ id: string } & Record<string, any> | null>,
  id: string,
): Promise<{ kind: "present"; message: { id: string } & Record<string, any> } | { kind: "missing" } | { kind: "ambiguous" }> {
  try {
    const message = await fetch(id);
    return message ? { kind: "present", message } : { kind: "ambiguous" };
  } catch (error) {
    return confirmedMissing(error) ? { kind: "missing" } : { kind: "ambiguous" };
  }
}

/** Purpose: reconcile ordered persisted Discord messages while retaining the primary message ID. */
export async function reconcilePersistentDiscordMessagePages(input: {
  primaryId: string;
  continuationIds: readonly string[];
  pages: readonly PersistentDiscordMessagePage[];
  fetch: (messageId: string) => Promise<{ id: string } & Record<string, any> | null>;
  edit: (message: { id: string } & Record<string, any>, page: PersistentDiscordMessagePage) => Promise<void>;
  send: (page: PersistentDiscordMessagePage) => Promise<{ id: string } & Record<string, any>>;
  remove: (message: { id: string } & Record<string, any>) => Promise<void>;
  persistContinuationIds?: (ids: string[]) => Promise<void>;
}): Promise<PersistentDiscordMessagePageReconcileResult> {
  if (input.pages.length === 0) return { ok: false, reason: "no_pages" };
  const primaryResult = await fetchOwnedMessage(input.fetch, input.primaryId);
  if (primaryResult.kind === "ambiguous") return { ok: false, reason: "fetch_ambiguous" };
  if (primaryResult.kind === "missing") return { ok: false, reason: "primary_missing" };
  const primary = primaryResult.message;

  // Resolve every previously recorded message before touching Discord. A missing middle page
  // cannot be replaced in place: the replacement would appear after later pages and reorder content.
  const existingResults = await Promise.all(input.continuationIds.map((id) => fetchOwnedMessage(input.fetch, id)));
  if (existingResults.some((result) => result.kind === "ambiguous")) return { ok: false, reason: "fetch_ambiguous" };
  const firstMissing = existingResults.findIndex((result) => result.kind === "missing");
  if (firstMissing >= 0 && existingResults.slice(firstMissing + 1).some((result) => result.kind === "present")) {
    return { ok: false, reason: "continuation_missing" };
  }
  const effectiveIds = firstMissing < 0 ? [...input.continuationIds] : input.continuationIds.slice(0, firstMissing);
  const existing = existingResults.slice(0, effectiveIds.length).map((result) => (result.kind === "present" ? result.message : null));
  if (effectiveIds.length !== input.continuationIds.length) {
    try {
      await input.persistContinuationIds?.(effectiveIds);
    } catch {
      return { ok: false, reason: "operation_failed" };
    }
  }
  const created: Array<{ id: string } & Record<string, any>> = [];
  const nextIds: string[] = [];
  try {
    await input.edit(primary, input.pages[0]!);
    for (let index = 1; index < input.pages.length; index += 1) {
      const previous = existing[index - 1] ?? null;
      if (previous) {
        await input.edit(previous, input.pages[index]!);
        nextIds.push(previous.id);
      } else {
        const next = await input.send(input.pages[index]!);
        created.push(next);
        nextIds.push(next.id);
        await input.persistContinuationIds?.([
          ...effectiveIds.slice(0, nextIds.length - 1),
          next.id,
          ...effectiveIds.slice(nextIds.length),
        ]);
      }
    }
    // Remove from the tail. Persist each successful deletion so a retry can safely trim only
    // confirmed missing tail IDs; a missing middle remains a hard stop because order is unknown.
    for (let index = effectiveIds.length - 1; index >= input.pages.length - 1; index -= 1) {
      const stale = existing[index];
      if (stale) {
        await input.remove(stale);
        const remainingIds = effectiveIds.slice(0, index);
        await input.persistContinuationIds?.(remainingIds);
      }
    }
    return { ok: true, continuationIds: nextIds };
  } catch {
    // New pages are always appended at the tail. If the DB write outcome is uncertain, remove
    // them where possible; a committed ID then becomes a safely recoverable missing tail on retry.
    await Promise.all(created.map((message) => input.remove(message).catch(() => undefined)));
    return { ok: false, reason: "operation_failed" };
  }
}

import { normalizeClanTag } from "./PlayerLinkService";

/** Coalesce concurrent observations of the same clan within a polling cycle. */
export class ClanObservationCoordinator<T> {
  private readonly observations = new Map<string, { promise: Promise<T>; expiresAt: number }>();

  observe(cycleId: string, clanTag: string, load: () => Promise<T>): Promise<T> {
    const normalizedTag = normalizeClanTag(clanTag);
    if (!cycleId.trim() || !normalizedTag) return load();
    const now = Date.now();
    for (const [entryKey, entry] of this.observations) {
      if (entry.expiresAt <= now) this.observations.delete(entryKey);
    }
    const key = `${cycleId.trim()}|${normalizedTag}`;
    const existing = this.observations.get(key);
    if (existing) return existing.promise;
    const pending = load();
    this.observations.set(key, { promise: pending, expiresAt: now + 120_000 });
    while (this.observations.size > 2_048) {
      const oldestKey = this.observations.keys().next().value;
      if (oldestKey === undefined) break;
      this.observations.delete(oldestKey);
    }
    void pending.catch(() => {
      if (this.observations.get(key)?.promise === pending) this.observations.delete(key);
    });
    return pending;
  }
}

export const clanObservationCoordinator = new ClanObservationCoordinator<unknown>();

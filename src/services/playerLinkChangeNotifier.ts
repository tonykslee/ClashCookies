/** Purpose: dependency-free fan-out so PlayerLink writers can announce changes without importing role consumers. */
export type PlayerLinkChange = {
  discordUserIds?: Array<string | null | undefined>;
  playerTags?: Array<string | null | undefined>;
};

type PlayerLinkChangeListener = (change: PlayerLinkChange) => void;

const listeners = new Set<PlayerLinkChangeListener>();

/** Purpose: subscribe to link changes; returns an unsubscribe function. */
export function onPlayerLinkChanged(listener: PlayerLinkChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Purpose: announce a committed link change; listener failures never affect the writer. */
export function notifyPlayerLinkChanged(change: PlayerLinkChange): void {
  for (const listener of listeners) {
    try {
      listener(change);
    } catch {
      // Listeners are best-effort; periodic reconcile repairs any miss.
    }
  }
}

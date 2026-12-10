/** Read-only readiness answers, as of the moment the view was captured. */
export type WarStartupReconciliationView = Pick<
  WarStartupReconciliationGate,
  | "warTrustedSinceMs"
  | "isWarReconciled"
  | "isGuildWarReconciled"
  | "cwlTrustedSinceMs"
  | "isCwlReconciled"
>;

/**
 * Process-local fence for war-dependent notifications after a restart.
 *
 * Schedulers start without waiting for the first war poll, so until this process has re-observed a
 * clan's war its persisted state may predate the restart. CurrentWar and the CWL tables remain the
 * only state owners; this records nothing durable. Until `arm()` is called nothing is fenced.
 */
export class WarStartupReconciliationGate {
  private armedAtMs: number | null = null;
  private targetsKnownAtMs: number | null = null;
  private targetKeys = new Set<string>();
  private readonly warReconciledAtByKey = new Map<string, number>();
  private readonly cwlReconciledAtByClanTag = new Map<string, number>();

  /** Purpose: start fencing; call once, before any war-dependent scheduler starts. */
  arm(nowMs: number = Date.now()): void {
    this.reset();
    this.armedAtMs = nowMs;
  }

  /** Purpose: remove the fence and forget all reconciliation evidence. */
  reset(): void {
    this.armedAtMs = null;
    this.targetsKnownAtMs = null;
    this.targetKeys = new Set();
    this.warReconciledAtByKey.clear();
    this.cwlReconciledAtByClanTag.clear();
  }

  /**
   * Purpose: freeze readiness before a scheduler reads its candidates. Checking the live gate
   * after the read would release rows loaded while the clan was still unreconciled.
   */
  capture(): WarStartupReconciliationView {
    const view = new WarStartupReconciliationGate();
    view.armedAtMs = this.armedAtMs;
    view.targetsKnownAtMs = this.targetsKnownAtMs;
    view.targetKeys = new Set(this.targetKeys);
    for (const [key, atMs] of this.warReconciledAtByKey) view.warReconciledAtByKey.set(key, atMs);
    for (const [key, atMs] of this.cwlReconciledAtByClanTag) {
      view.cwlReconciledAtByClanTag.set(key, atMs);
    }
    return view;
  }

  /** Purpose: record which guild/clan pairs the war poll owns. */
  setWarPollTargets(
    targets: Array<{ guildId: string; clanTag: string }>,
    nowMs: number = Date.now(),
  ): void {
    this.targetKeys = new Set(targets.map((target) => buildKey(target.guildId, target.clanTag)));
    this.targetsKnownAtMs ??= nowMs;
  }

  /** Purpose: record a successful live war fetch whose results were persisted. */
  markWarReconciled(guildId: string, clanTag: string, nowMs: number = Date.now()): void {
    const key = buildKey(guildId, clanTag);
    if (!this.warReconciledAtByKey.has(key)) this.warReconciledAtByKey.set(key, nowMs);
  }

  /** Purpose: record a successful CWL refresh for one clan. */
  markCwlReconciled(clanTag: string, nowMs: number = Date.now()): void {
    const key = normalizeTag(clanTag);
    if (!this.cwlReconciledAtByClanTag.has(key)) this.cwlReconciledAtByClanTag.set(key, nowMs);
  }

  /**
   * Purpose: return the time from which persisted war state for a clan can be trusted.
   * `0` means nothing is fenced; `null` means this process has not reconciled the clan yet.
   * Clans the war poll does not own are trusted once the poll's targets are known.
   */
  warTrustedSinceMs(clanTag: string, guildId?: string | null): number | null {
    if (this.armedAtMs === null) return 0;
    const clan = normalizeTag(clanTag);
    const matches = (key: string) =>
      guildId ? key === buildKey(guildId, clan) : key.endsWith(`|${clan}`);
    const reconciled = [...this.warReconciledAtByKey]
      .filter(([key]) => matches(key))
      .map(([, atMs]) => atMs);
    if (reconciled.length > 0) return Math.min(...reconciled);
    if (this.targetsKnownAtMs === null || [...this.targetKeys].some(matches)) return null;
    return this.targetsKnownAtMs;
  }

  /** Purpose: gate one clan's war-dependent notification. */
  isWarReconciled(clanTag: string, guildId?: string | null): boolean {
    return this.warTrustedSinceMs(clanTag, guildId) !== null;
  }

  /** Purpose: gate guild-wide war posts, which need every polled clan in the guild. */
  isGuildWarReconciled(guildId: string): boolean {
    if (this.armedAtMs === null) return true;
    if (this.targetsKnownAtMs === null) return false;
    return [...this.targetKeys]
      .filter((key) => key.startsWith(`${guildId}|`))
      .every((key) => this.warReconciledAtByKey.has(key));
  }

  /** Purpose: CWL counterpart of `warTrustedSinceMs`. */
  cwlTrustedSinceMs(clanTag: string): number | null {
    if (this.armedAtMs === null) return 0;
    return this.cwlReconciledAtByClanTag.get(normalizeTag(clanTag)) ?? null;
  }

  /** Purpose: gate one clan's CWL-dependent notification. */
  isCwlReconciled(clanTag: string): boolean {
    return this.cwlTrustedSinceMs(clanTag) !== null;
  }
}

/**
 * Purpose: decide whether a derived row (such as a Todo snapshot) can be used, given when its
 * source became trustworthy. A row last rebuilt before then still holds pre-restart data.
 */
export function isRebuiltSinceReconciliation(
  trustedSinceMs: number | null,
  rebuiltAt: Date | null | undefined,
): boolean {
  if (trustedSinceMs === null) return false;
  if (trustedSinceMs === 0) return true;
  return (rebuiltAt?.getTime() ?? 0) >= trustedSinceMs;
}

function normalizeTag(clanTag: string): string {
  return String(clanTag ?? "").trim().toUpperCase().replace(/^#/, "");
}

function buildKey(guildId: string, clanTag: string): string {
  return `${guildId}|${normalizeTag(clanTag)}`;
}

/** Purpose: share one fence between the war poll, CWL refresh and notification schedulers. */
export const warStartupReconciliationGate = new WarStartupReconciliationGate();

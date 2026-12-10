export type CollectionRequestCounts = {
  attempted: number;
  succeeded: number;
  failed: number;
  deferred: number;
};

export type CollectionCycleOutcome = {
  outcome: "succeeded" | "partial" | "failed" | "skipped";
  /** True when something failed, as opposed to only being skipped or deferred. */
  hasFailures: boolean;
  reason: string | null;
  requests: CollectionRequestCounts;
};

/** Purpose: accumulate one collection cycle's request counts and stage results. */
export class CollectionCycleReport {
  private readonly requests: CollectionRequestCounts = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    deferred: 0,
  };
  private readonly failures: string[] = [];
  private readonly deferrals: string[] = [];

  addRequests(counts: Partial<CollectionRequestCounts> | null | undefined): void {
    this.requests.attempted += counts?.attempted ?? 0;
    this.requests.succeeded += counts?.succeeded ?? 0;
    this.requests.failed += counts?.failed ?? 0;
    this.requests.deferred += counts?.deferred ?? 0;
  }

  addFailure(reason: string): void {
    this.failures.push(reason);
  }

  addDeferral(reason: string): void {
    this.deferrals.push(reason);
  }

  build(): CollectionCycleOutcome {
    const requests = { ...this.requests };
    const failures = [
      ...(requests.failed > 0 ? [`player_requests_failed=${requests.failed}`] : []),
      ...this.failures,
    ];
    const deferrals = [
      ...(requests.deferred > 0 ? [`player_requests_deferred=${requests.deferred}`] : []),
      ...this.deferrals,
    ];
    const hasFailures = failures.length > 0;
    if (!hasFailures && deferrals.length === 0) {
      return { outcome: "succeeded", hasFailures, reason: null, requests };
    }
    return {
      outcome: requests.succeeded > 0 ? "partial" : hasFailures ? "failed" : "skipped",
      hasFailures,
      reason: [...failures, ...deferrals].join(","),
      requests,
    };
  }
}

/** Purpose: describe a cycle that never ran because the previous one still held the guard. */
export function overlappedCollectionCycle(): CollectionCycleOutcome {
  return {
    outcome: "skipped",
    hasFailures: false,
    reason: "in_flight",
    requests: { attempted: 0, succeeded: 0, failed: 0, deferred: 0 },
  };
}

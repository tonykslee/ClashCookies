import { describe, expect, it } from "vitest";
import { CollectionCycleReport } from "../src/services/CollectionCycleOutcome";

describe("CollectionCycleReport not-found requests", () => {
  it("keeps them in the request counts without failing the cycle", () => {
    const report = new CollectionCycleReport();
    report.addRequests({ attempted: 3, succeeded: 2, notFound: 1 });

    expect(report.build()).toMatchObject({
      outcome: "succeeded",
      hasFailures: false,
      requests: { attempted: 3, succeeded: 2, failed: 0, deferred: 0, notFound: 1 },
    });
  });

  it("omits the field when every tag was found", () => {
    const report = new CollectionCycleReport();
    report.addRequests({ attempted: 1, succeeded: 1 });

    expect(report.build().requests).toEqual({ attempted: 1, succeeded: 1, failed: 0, deferred: 0 });
  });
});

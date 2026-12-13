import { describe, expect, it, vi } from "vitest";
import { createCompoWeightScheme } from "../src/helper/compoWeightScheme";
import type { CompoReferencePopulation } from "../src/helper/compoRosterScoring";
import {
  COMPO_REFERENCE_ACTIVATION_KEY,
  CompoOperationalReferenceService,
  parseCompoReferenceActivation,
} from "../src/services/CompoOperationalReferenceService";
import { parseArgs } from "../src/scripts/nativeHeatMapReference";
import { referencePopulation, syntheticRosters } from "./helpers/compoCompletionFixture";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const rosters = syntheticRosters(20, 3);

/** A head plus loader pair whose generation can be moved, as publication and rollback move it. */
function setup(options: { activation?: string | null; population?: CompoReferencePopulation } = {}) {
  const state = {
    activation: options.activation === undefined ? "enabled" : options.activation,
    generationId: "gen-1" as string | null,
    fenceToken: 2n,
    profileId: "native-reference",
    loadError: null as string | null,
    population: options.population ?? referencePopulation(rosters),
    now: NOW,
  };
  const settings = {
    get: vi.fn(async (_key: string) => state.activation),
    set: vi.fn(async (_key: string, value: string) => {
      state.activation = value;
    }),
  };
  const head = {
    findUnique: vi.fn(async (args: any) => ({
      generationId: state.generationId,
      generationProfileId: state.profileId === "native-reference" ? args.where.profileId_policyVersion.profileId : state.profileId,
      generationPolicyVersion: args.where.profileId_policyVersion.policyVersion,
      fenceToken: state.fenceToken,
    })),
  };
  const loadCurrent = vi.fn(async () =>
    state.loadError
      ? { status: "UNKNOWN" as const, reason: state.loadError }
      : {
          status: "AVAILABLE" as const,
          population: {
            ...state.population,
            provenance: {
              ...state.population.provenance,
              generationId: state.generationId!,
              fenceToken: state.fenceToken.toString(),
            },
          },
        },
  );
  const service = new CompoOperationalReferenceService({
    settings,
    head,
    populations: { loadCurrent },
    now: () => state.now,
  });
  return { state, settings, head, loadCurrent, service };
}

const reasonOf = async (service: CompoOperationalReferenceService) => {
  const result = await service.load();
  return result.status === "UNAVAILABLE" ? result.reason : null;
};

describe("activation", () => {
  it.each([null, "", "disabled", "true", "ENABLED", "1"])("treats %j as disabled and reads nothing else", async (value) => {
    const { service, head, loadCurrent, settings } = setup({ activation: value });
    expect(parseCompoReferenceActivation(value)).toBe("disabled");
    expect(await reasonOf(service)).toBe("not_activated");
    expect(settings.get).toHaveBeenCalledWith(COMPO_REFERENCE_ACTIVATION_KEY);
    expect(head.findUnique).not.toHaveBeenCalled();
    expect(loadCurrent).not.toHaveBeenCalled();
  });

  it("takes effect on the next request in both directions", async () => {
    const { service } = setup({ activation: null });
    await service.setActivation("enabled");
    expect((await service.load()).status).toBe("ELIGIBLE");
    await service.setActivation("disabled");
    expect(await reasonOf(service)).toBe("not_activated");
  });

  it("lets an operator check readiness while disabled", async () => {
    const { service } = setup({ activation: null });
    expect((await service.evaluate()).status).toBe("ELIGIBLE");
  });

  it("exposes only explicit operator commands", () => {
    expect(parseArgs(["advice-status"]).command).toBe("advice-status");
    expect(parseArgs(["advice-activation", "--state", "enabled", "--confirm"]).args).toEqual({
      state: "enabled",
      confirm: true,
    });
  });
});

describe("eligibility", () => {
  it("returns the whole population with its age", async () => {
    const result = await setup().service.load();
    expect(result).toMatchObject({ status: "ELIGIBLE", ageDays: 2 });
    if (result.status === "ELIGIBLE") expect(result.population.rosters).toHaveLength(20);
  });

  it("expires a generation after the provisional maximum age, on a later request", async () => {
    const { service, state } = setup();
    state.now = new Date("2026-12-24T23:00:00.000Z");
    expect((await service.load()).status).toBe("ELIGIBLE");
    state.now = new Date("2026-12-25T00:00:00.000Z");
    expect(await service.load()).toEqual({ status: "UNAVAILABLE", reason: "reference_expired", ageDays: 15 });
  });

  it.each([
    "native_generation_unverified",
    "native_generation_integrity_mismatch",
    "reference_lineage_evidence_mismatch",
    "reference_deferment_not_reconstructable",
    "reference_population_mismatch",
  ])("passes on a corrupt or unreconstructable generation: %s", async (reason) => {
    const { service, state } = setup();
    state.loadError = reason;
    expect(await reasonOf(service)).toBe(reason);
  });

  it("is unavailable without a head, or with a head of another profile", async () => {
    const { service, state } = setup();
    state.profileId = "something-else";
    expect(await reasonOf(service)).toBe("native_head_profile_policy_mismatch");
    state.generationId = null;
    expect(await reasonOf(service)).toBe("native_head_unavailable");
  });

  it("rejects a generation built with another weight scheme", async () => {
    const future = createCompoWeightScheme({
      schemeId: "future",
      version: "future-v2",
      bucketDefinitionVersion: "future-v2",
      bands: [
        { bucket: "TH20", minInclusive: 191_000, maxInclusive: 200_000 },
        { bucket: "TH19", minInclusive: 181_000, maxInclusive: 190_000 },
        { bucket: "TH8_OR_LOWER", minInclusive: 0, maxInclusive: 180_000 },
      ],
      optionalDisplayGroupIds: [],
    });
    const { service } = setup({ population: referencePopulation(rosters, { scheme: future }) });
    expect(await reasonOf(service)).toBe("reference_scheme_incompatible");
  });

  it("needs enough reference rosters", async () => {
    const { service } = setup({ population: referencePopulation(rosters.slice(0, 4)) });
    expect(await reasonOf(service)).toBe("insufficient_reference");
  });

  it("never throws when the reference cannot be read", async () => {
    const { service, head } = setup();
    head.findUnique.mockRejectedValueOnce(new Error("database offline"));
    expect(await reasonOf(service)).toBe("reference_load_failed");
  });
});

describe("generation pinning", () => {
  it("verifies the generation on every request, and follows publication and rollback without re-pinning", async () => {
    const { service, state, loadCurrent } = setup();
    const generationOf = async () => {
      const result = await service.load();
      return result.status === "ELIGIBLE" ? result.population.provenance.generationId : result.reason;
    };

    expect(await generationOf()).toBe("gen-1");
    expect(await generationOf()).toBe("gen-1");
    expect(loadCurrent).toHaveBeenCalledTimes(2);

    state.generationId = "gen-2";
    state.fenceToken = 3n;
    expect(await generationOf()).toBe("gen-2");

    // Rollback to the earlier generation moves the fence again.
    state.generationId = "gen-1";
    state.fenceToken = 4n;
    expect(await generationOf()).toBe("gen-1");
    expect(loadCurrent).toHaveBeenCalledTimes(4);
  });

  it("trusts nothing from an earlier request, in either direction, without a head change", async () => {
    const { service, state } = setup();
    expect((await service.load()).status).toBe("ELIGIBLE");
    state.loadError = "reference_lineage_evidence_mismatch";
    expect(await reasonOf(service)).toBe("reference_lineage_evidence_mismatch");
    expect((await service.evaluate()).status).toBe("UNAVAILABLE");
    state.loadError = null;
    expect((await service.load()).status).toBe("ELIGIBLE");
  });
});

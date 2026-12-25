import { createHmac } from "node:crypto";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createWeightLabEvidenceAdmissionPort,
  WEIGHT_LAB_ADMISSION_URL,
} from "../src/services/WeightLabEvidenceAdmissionClient";

const SECRET = "private-weight-lab-admission-test-secret-at-least-32-bytes";
const AT = new Date("2026-12-25T02:15:00.000Z");
const ENV = {
  DUSK_WEIGHT_LAB_ADMISSION_TRANSPORT: "private-network",
  DUSK_WEIGHT_LAB_ADMISSION_SECRET: SECRET,
} as NodeJS.ProcessEnv;

const input = {
  receiptId: "r".repeat(32),
  evidenceId: "e".repeat(32),
  idempotencyKey: "stable_claim_key_0123456789ABCDEFGH",
};

const responseUnsigned = {
  protocol: "dusk-weight-lab-evidence-claim-v1",
  claimId: "c".repeat(32),
  receiptId: input.receiptId,
  evidenceId: input.evidenceId,
  visibleWeight: 8000,
  captureAt: "2026-12-25T02:10:00Z",
  submittedAt: AT.toISOString().replace(".000", ""),
  captureMethod: "friendlyChallenge",
  acceptedAt: AT.toISOString().replace(".000", ""),
  evidenceFingerprint: "a".repeat(64),
};

function claimAttestation(payload: Record<string, unknown>, secret = SECRET) {
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))));
  return createHmac("sha256", secret).update(`attestation:${canonical}`).digest("hex");
}

function signedResponse(payload: Record<string, unknown> = responseUnsigned, options: { secret?: string; contentType?: string } = {}) {
  const body = JSON.stringify({ ...payload, claimAttestation: claimAttestation(payload, options.secret) });
  return new Response(body, { status: 200, headers: { "Content-Type": options.contentType ?? "application/json; charset=utf-8" } });
}

describe("private Weight Lab evidence admission transport", () => {
  it("does not construct a client without the explicit private transport switch and secret", () => {
    expect(createWeightLabEvidenceAdmissionPort({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(createWeightLabEvidenceAdmissionPort({
      ...ENV,
      DUSK_WEIGHT_LAB_ADMISSION_SECRET: "short",
    })).toBeUndefined();
    expect(createWeightLabEvidenceAdmissionPort({
      ...ENV,
      DUSK_WEIGHT_LAB_ADMISSION_TRANSPORT: "https",
    })).toBeUndefined();
  });

  it("signs only the exact opaque request and accepts a fresh matching admission proof", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(WEIGHT_LAB_ADMISSION_URL);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({ "Content-Type": "application/json", Accept: "application/json", "X-Dusk-Client": "weight-reward-worker" });
      const body = String(init?.body);
      expect(JSON.parse(body)).toEqual(input);
      expect(Object.keys(JSON.parse(body)).sort()).toEqual(["evidenceId", "idempotencyKey", "receiptId"]);
      const headers = init?.headers as Record<string, string>;
      const timestamp = headers["X-Dusk-Timestamp"];
      const nonce = headers["X-Dusk-Nonce"];
      const bodyHash = createHash("sha256").update(body).digest("hex");
      const canonical = ["v1", "weight-reward-worker", "POST", "/_internal/dusk/weight-lab/evidence-claims/v1", timestamp, nonce, bodyHash].join("\n");
      expect(timestamp).toMatch(/^\d{10}$/);
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
      expect(headers["X-Dusk-Signature"]).toBe(createHmac("sha256", SECRET).update(canonical).digest("hex"));
      return signedResponse(responseUnsigned);
    });

    const port = createWeightLabEvidenceAdmissionPort(ENV, fetchImpl as typeof fetch, () => AT.getTime());
    expect(port).toBeDefined();
    await expect(port!.admitForReward(input)).resolves.toEqual({ ...responseUnsigned, claimAttestation: claimAttestation(responseUnsigned) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["bad claim attestation", signedResponse(responseUnsigned, { secret: "wrong-secret" })],
    ["unexpected response field", signedResponse({ ...responseUnsigned, playerTag: "#PRIVATE" })],
    ["wrong protocol", signedResponse({ ...responseUnsigned, protocol: "v0" })],
    ["wrong receipt binding", signedResponse({ ...responseUnsigned, receiptId: "x".repeat(32) })],
    ["wrong evidence binding", signedResponse({ ...responseUnsigned, evidenceId: "y".repeat(32) })],
    ["invalid fingerprint", signedResponse({ ...responseUnsigned, evidenceFingerprint: "not-a-digest" })],
    ["unsupported capture context", signedResponse({ ...responseUnsigned, captureMethod: "homeVillage" })],
    ["wrong response media type", signedResponse(responseUnsigned, { contentType: "text/plain" })],
  ])("rejects %s", async (_name, response) => {
    const fetchImpl = vi.fn(async () => response as Response);
    const port = createWeightLabEvidenceAdmissionPort(ENV, fetchImpl as typeof fetch, () => AT.getTime());
    await expect(port!.admitForReward(input)).resolves.toBe("REFUSED");
  });

  it("rejects an oversized response and refuses redirects or network errors", async () => {
    const large = new Response("x".repeat(4096), { status: 200, headers: {
      "Content-Type": "application/json",
    } });
    const largePort = createWeightLabEvidenceAdmissionPort(ENV, vi.fn(async () => large) as typeof fetch, () => AT.getTime());
    await expect(largePort!.admitForReward(input)).resolves.toBe("REFUSED");

    const redirectPort = createWeightLabEvidenceAdmissionPort(ENV, vi.fn(async () => new Response(null, { status: 302 })) as typeof fetch, () => AT.getTime());
    await expect(redirectPort!.admitForReward(input)).resolves.toBe("REFUSED");

    const failedPort = createWeightLabEvidenceAdmissionPort(ENV, vi.fn(async () => { throw new Error("synthetic timeout"); }) as typeof fetch, () => AT.getTime());
    await expect(failedPort!.admitForReward(input)).resolves.toBe("UNAVAILABLE");
  });

  it("distinguishes pending review from a terminal evidence refusal", async () => {
    const pending = new Response(JSON.stringify({ status: "pending-review" }), { status: 202, headers: { "Content-Type": "application/json" } });
    const pendingPort = createWeightLabEvidenceAdmissionPort(ENV, vi.fn(async () => pending) as typeof fetch, () => AT.getTime());
    await expect(pendingPort!.admitForReward(input)).resolves.toBe("PENDING");
    const unavailable = new Response("", { status: 503 });
    const unavailablePort = createWeightLabEvidenceAdmissionPort(ENV, vi.fn(async () => unavailable) as typeof fetch, () => AT.getTime());
    await expect(unavailablePort!.admitForReward(input)).resolves.toBe("UNAVAILABLE");
  });
});

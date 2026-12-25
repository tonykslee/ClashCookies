import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  WeightLabEvidenceClaim,
  WeightLabEvidenceAdmission,
  WeightLabEvidenceAdmissionPort,
  WeightLabEvidenceAdmissionResult,
} from "./WeightLabRewardService";

/** Fixed internal endpoint on the isolated weight-research app network. */
export const WEIGHT_LAB_ADMISSION_URL = "http://weight-research-intake:8767/_internal/dusk/weight-lab/evidence-claims/v1";
export const WEIGHT_LAB_ADMISSION_PATH = "/_internal/dusk/weight-lab/evidence-claims/v1";

const CLIENT_NAME = "weight-reward-worker";
const MAX_BODY_BYTES = 4096;
const REQUEST_TIMEOUT_MS = 3000;
const EVIDENCE_CLAIM_PROTOCOL = "dusk-weight-lab-evidence-claim-v1";

type AdmissionFetchResponse = {
  status: number;
  headers: { get(name: string): string | null };
  body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void>; releaseLock(): void } } | null;
};
type AdmissionFetch = (url: string, init: {
  method: "POST";
  redirect: "error";
  cache: "no-store";
  credentials: "omit";
  signal: AbortSignal;
  headers: Record<string, string>;
  body: string;
}) => Promise<AdmissionFetchResponse>;

type UnsignedEvidenceClaim = {
  protocol: typeof EVIDENCE_CLAIM_PROTOCOL;
  claimId: string;
  receiptId: string;
  evidenceId: string;
  visibleWeight: number;
  captureAt: string;
  submittedAt: string;
  captureMethod: "friendlyChallenge" | "battleDayWar";
  acceptedAt: string;
  evidenceFingerprint: string;
};

function canonicalRequest(input: WeightLabEvidenceAdmission): string {
  return JSON.stringify({ receiptId: input.receiptId, evidenceId: input.evidenceId, idempotencyKey: input.idempotencyKey });
}

function canonicalResponse(input: UnsignedEvidenceClaim): string {
  const sorted = Object.fromEntries(Object.entries(input).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify(sorted);
}

function parseUtc(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function secureEqualHex(actual: string, expected: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(new Uint8Array(Buffer.from(actual, "hex")), new Uint8Array(Buffer.from(expected, "hex")));
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(record, key));
}

async function readBoundedBody(response: AdmissionFetchResponse): Promise<string | null> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_BODY_BYTES)) return null;
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    let reading = true;
    while (reading) {
      const chunk = await reader.read();
      if (chunk.done) {
        reading = false;
        continue;
      }
      if (!chunk.value) return null;
      length += chunk.value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(body);
}

function validRequest(input: WeightLabEvidenceAdmission): boolean {
  return /^[A-Za-z0-9_-]{32,128}$/.test(input.receiptId) &&
    /^[A-Za-z0-9_-]{32,128}$/.test(input.evidenceId) &&
    /^[A-Za-z0-9_-]{32,128}$/.test(input.idempotencyKey);
}

function parseClaim(value: unknown, input: WeightLabEvidenceAdmission, secret: string): WeightLabEvidenceAdmissionResult {
  const fields = ["protocol", "claimId", "receiptId", "evidenceId", "visibleWeight", "captureAt", "submittedAt", "captureMethod", "acceptedAt", "evidenceFingerprint", "claimAttestation"] as const;
  if (!hasExactKeys(value, fields) || value.protocol !== EVIDENCE_CLAIM_PROTOCOL ||
    typeof value.claimId !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(value.claimId) ||
    value.receiptId !== input.receiptId || value.evidenceId !== input.evidenceId ||
    typeof value.visibleWeight !== "number" || !Number.isSafeInteger(value.visibleWeight) || value.visibleWeight < 1 ||
    typeof value.captureAt !== "string" || parseUtc(value.captureAt) === null ||
    typeof value.submittedAt !== "string" || parseUtc(value.submittedAt) === null ||
    (value.captureMethod !== "friendlyChallenge" && value.captureMethod !== "battleDayWar") ||
    typeof value.acceptedAt !== "string" || parseUtc(value.acceptedAt) === null ||
    typeof value.evidenceFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.evidenceFingerprint) ||
    typeof value.claimAttestation !== "string" || !/^[a-f0-9]{64}$/.test(value.claimAttestation)) return "REFUSED";
  const { claimAttestation, ...unsigned } = value as UnsignedEvidenceClaim & { claimAttestation: string };
  const expected = createHmac("sha256", secret).update(`attestation:${canonicalResponse(unsigned)}`).digest("hex");
  return secureEqualHex(claimAttestation, expected) ? value as WeightLabEvidenceAdmissionResult : "REFUSED";
}

/** Revalidates a previously admitted response before an already-admitted claim finishes after deletion. */
export function verifyWeightLabEvidenceClaim(
  value: unknown,
  input: WeightLabEvidenceAdmission,
  secret: string,
): WeightLabEvidenceClaim | null {
  const result = parseClaim(value, input, secret);
  return result !== "REFUSED" && result !== "DISABLED" && result !== "PENDING" && result !== "UNAVAILABLE" ? result : null;
}

/** Creates a fail-closed HMAC client for the one fixed app-network route. */
export function createWeightLabEvidenceAdmissionPort(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: AdmissionFetch,
  now: () => number = Date.now,
): WeightLabEvidenceAdmissionPort | undefined {
  const secret = env.DUSK_WEIGHT_LAB_ADMISSION_SECRET ?? "";
  const request = fetchImpl ?? (globalThis as unknown as { fetch?: AdmissionFetch }).fetch?.bind(globalThis);
  if (env.DUSK_WEIGHT_LAB_ADMISSION_TRANSPORT !== "private-network" || secret.length < 32 || !request) return undefined;

  return {
    async admitForReward(input: WeightLabEvidenceAdmission): Promise<WeightLabEvidenceAdmissionResult> {
      if (!validRequest(input)) return "REFUSED";
      const timestamp = String(Math.floor(now() / 1000));
      const nonce = randomBytes(24).toString("base64url");
      const body = canonicalRequest(input);
      const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
      const canonical = ["v1", CLIENT_NAME, "POST", WEIGHT_LAB_ADMISSION_PATH, timestamp, nonce, bodyHash].join("\n");
      const signature = createHmac("sha256", secret).update(canonical).digest("hex");
      try {
        const response = await request(WEIGHT_LAB_ADMISSION_URL, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-Dusk-Client": CLIENT_NAME,
            "X-Dusk-Timestamp": timestamp,
            "X-Dusk-Nonce": nonce,
            "X-Dusk-Signature": signature,
          },
          body,
        });
        if (response.status === 202) {
          if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return "REFUSED";
          const pendingBody = await readBoundedBody(response);
          if (pendingBody === null) return "REFUSED";
          try {
            const pending: unknown = JSON.parse(pendingBody);
            return hasExactKeys(pending, ["status"]) && pending.status === "pending-review" ? "PENDING" : "REFUSED";
          } catch {
            return "REFUSED";
          }
        }
        if (response.status === 500 || response.status === 503) return "UNAVAILABLE";
        if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return "REFUSED";
        const responseBody = await readBoundedBody(response);
        if (responseBody === null) return "REFUSED";
        let value: unknown;
        try {
          value = JSON.parse(responseBody);
        } catch {
          return "REFUSED";
        }
        return parseClaim(value, input, secret);
      } catch {
        // Timeouts and service failures are retryable with the same idempotency key and a fresh request nonce.
        return "UNAVAILABLE";
      }
    },
  };
}

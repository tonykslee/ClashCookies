// Copy into api/_lib/dusk-fwa-weight-health.js on the Rising Dawn website.
// Server-side only: the dedicated member key and signed identity stay in Vercel.

const { signedRequest } = require("./dusk-member");

/** Fetch one authenticated page of FWA health and submission-zone data. */
async function fetchDuskFwaWeightHealth(session, { tag, limit = 50, cursor, signal = AbortSignal.timeout(6000) } = {}) {
  const { response } = await signedRequest(session, {
    scope: "fwa-weight-health:read:member",
    path: "/fwa/weight-health",
    query: { tag, limit, cursor },
    signal,
  });
  if (!response.ok) throw new Error("Dusk FWA weight health is unavailable.");
  const body = await response.json();
  if (body.apiVersion !== "v1" || !Array.isArray(body.clans)) {
    throw new Error("Dusk FWA weight health is unavailable.");
  }
  return body;
}

module.exports = { fetchDuskFwaWeightHealth };

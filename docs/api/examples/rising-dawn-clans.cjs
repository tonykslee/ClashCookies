// Copy into api/_lib/dusk-clans.js on the Rising Dawn website. Server-side only.
// Replaces the hardcoded family list with Dusk's tracked clan registry.

/** Read every page of one clan directory with the general service key. */
async function fetchDuskClans(type, { signal = AbortSignal.timeout(6000) } = {}) {
  const clans = [];
  let cursor;
  let season = null;
  // 4 pages of 50 bound the cost of one call; a longer registry fails instead of truncating.
  for (let page = 0; page < 4; page += 1) {
    const url = new URL(`${process.env.DUSK_API_URL}/clans`);
    url.searchParams.set("type", type);
    url.searchParams.set("limit", "50");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${process.env.DUSK_API_KEY}` },
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error("Dusk clan directory is unavailable.");
    const body = await response.json();
    if (body.apiVersion !== "v1" || !Array.isArray(body.clans)) {
      throw new Error("Dusk clan directory is unavailable.");
    }
    clans.push(...body.clans);
    season = body.season;
    if (!body.nextCursor) return { season, clans };
    cursor = body.nextCursor;
  }
  throw new Error("Dusk clan directory is larger than expected.");
}

module.exports = { fetchDuskClans };

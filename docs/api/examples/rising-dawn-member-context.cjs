// Copy into api/_lib/dusk-member.js on the Rising Dawn website.
// Call only from a Vercel handler with the result of readSession(req).
const { createHmac, randomBytes } = require("node:crypto");

const jwsHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");
const snowflake = /^[1-9]\d{14,21}$/;
const credential = /^[A-Za-z0-9_-]{43}$/;

/** Sign one delegation for the website's verified Discord session and call one protected path. */
async function signedRequest(session, { scope, path, query = {}, signal = AbortSignal.timeout(6000) }) {
  const sub = session?.id;
  const guild = process.env.DUSK_MEMBER_API_GUILD_ID;
  const key = process.env.DUSK_MEMBER_API_KEY;
  const secret = process.env.DUSK_MEMBER_API_SIGNING_SECRET;
  if (!sub || !snowflake.test(sub) || !guild || !snowflake.test(guild) ||
      !credential.test(key || "") || !credential.test(secret || "") || key === secret) {
    throw new Error("Dusk member context is unavailable.");
  }

  const url = new URL(process.env.DUSK_API_URL);
  if (url.username || url.password || url.search || url.hash ||
      url.pathname.replace(/\/+$/, "") !== "/api/v1" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("Dusk member context is unavailable.");
  }
  url.pathname = `/api/v1${path}`;
  for (const [name, value] of Object.entries(query)) {
    if (value != null) url.searchParams.set(name, String(value));
  }

  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "risingdawn-vercel",
    aud: "dusk-api",
    scope,
    guild,
    sub,
    iat,
    exp: iat + 30,
    jti: randomBytes(16).toString("base64url"),
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const unsigned = `${jwsHeader}.${payload}`;
  const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${key}`,
      "Dusk-Identity": `${unsigned}.${signature}`,
    },
    cache: "no-store",
    redirect: "error",
    signal,
  });
  return { response, sub, guild };
}

/** Read the signed-in subject's own context. */
async function fetchOwnMemberContext(session, { cursor, signal } = {}) {
  if (cursor != null &&
      (typeof cursor !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor) || cursor.length > 998)) {
    throw new Error("Invalid member cursor.");
  }
  const { response, sub, guild } = await signedRequest(session, {
    scope: "members:read:self", path: "/members/me", query: { cursor }, signal,
  });
  if (!response.ok) throw new Error("Dusk member context is unavailable.");
  const context = await response.json();
  if (context.apiVersion !== "v1" || context.discord?.userId !== sub || context.discord?.guildId !== guild) {
    throw new Error("Dusk member context is unavailable.");
  }
  return context;
}

/**
 * Read member-restricted roster data: "/rosters", "/rosters/{id}" or "/clans/{tag}/members".
 * Returns the HTTP status so the caller can tell "not allowed" (403) from an outage.
 */
async function fetchDuskRosterData(session, path, { type, limit, cursor, signal } = {}) {
  if (!/^\/(rosters(\/[A-Za-z0-9_-]{1,64})?|clans\/[A-Za-z0-9]{1,15}\/members)$/.test(path)) {
    throw new Error("Unsupported Dusk roster path.");
  }
  const { response } = await signedRequest(session, {
    scope: "rosters:read:member", path, query: { type, limit, cursor }, signal,
  });
  if (!response.ok) return { status: response.status, data: null };
  const data = await response.json();
  if (data.apiVersion !== "v1") throw new Error("Dusk roster data is unavailable.");
  return { status: 200, data };
}

/** Check one normalized signup tag with a shared deadline and a four-page request budget. */
async function checkOwnDuskAccount(session, tag) {
  const signal = AbortSignal.timeout(6000);
  let cursor;
  try {
    for (let page = 0; page < 4; page += 1) {
      const { links } = await fetchOwnMemberContext(session, { cursor, signal });
      if (links.status !== "available") return { status: "unavailable" };
      const account = links.accounts.find((entry) => entry.tag === tag);
      if (account) {
        return account.ownershipVerified && account.verifiedAt
          ? { status: "verified", verifiedAt: account.verifiedAt }
          : { status: "unverified" };
      }
      if (links.nextCursor === null) return { status: "unverified" };
      if (!links.nextCursor || links.nextCursor === cursor) return { status: "unknown" };
      cursor = links.nextCursor;
    }
  } catch {
    return { status: "unavailable" };
  }
  return { status: "unknown" };
}

/**
 * Read CWL data for one tracked clan: "rotation" (optional day 1-7), "round" or "participants".
 * CWL has its own role approval, so 403 here does not imply that rosters are refused.
 */
async function fetchDuskCwlData(session, tag, resource, { day, limit, cursor, signal } = {}) {
  if (!/^[A-Za-z0-9]{1,15}$/.test(tag) || !/^(rotation|round|participants)$/.test(resource)) {
    throw new Error("Unsupported Dusk CWL path.");
  }
  const { response } = await signedRequest(session, {
    scope: "rosters:read:member", path: `/cwl/clans/${tag}/${resource}`, query: { day, limit, cursor }, signal,
  });
  if (!response.ok) return { status: response.status, data: null };
  const data = await response.json();
  if (data.apiVersion !== "v1") throw new Error("Dusk CWL data is unavailable.");
  return { status: 200, data };
}

/** Read one page of FWA weight health using its independent identity scope. */
async function fetchDuskFwaWeightHealth(session, { tag, limit = 50, cursor, signal } = {}) {
  const { response } = await signedRequest(session, {
    scope: "fwa-weight-health:read:member",
    path: "/fwa/weight-health",
    query: { tag, limit, cursor },
    signal,
  });
  if (!response.ok) return { status: response.status, data: null };
  const data = await response.json();
  if (data.apiVersion !== "v1" || !Array.isArray(data.clans)) throw new Error("Dusk FWA weight health is unavailable.");
  return { status: 200, data };
}

module.exports = { signedRequest, fetchOwnMemberContext, checkOwnDuskAccount, fetchDuskRosterData, fetchDuskCwlData, fetchDuskFwaWeightHealth };

// Copy into api/_lib/dusk-member.js on the Rising Dawn website.
// Call only from a Vercel handler with the result of readSession(req).
const { createHmac, randomBytes } = require("node:crypto");

const jwsHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");
const snowflake = /^[1-9]\d{14,21}$/;
const credential = /^[A-Za-z0-9_-]{43}$/;

/** Sign one self-context request from the website's verified Discord session. */
async function fetchOwnMemberContext(session) {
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
  url.pathname = "/api/v1/members/me";

  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "risingdawn-vercel",
    aud: "dusk-api",
    scope: "members:read:self",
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
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error("Dusk member context is unavailable.");
  const context = await response.json();
  if (context.apiVersion !== "v1" || context.discord?.userId !== sub || context.discord?.guildId !== guild) {
    throw new Error("Dusk member context is unavailable.");
  }
  return context;
}

module.exports = { fetchOwnMemberContext };

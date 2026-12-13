import { createHmac, timingSafeEqual } from "node:crypto";
import type { DiscordUserLinkPosition } from "../PlayerLinkService";
import { ApiError } from "./apiError";

export const MEMBER_CONTEXT_PATH = "/api/v1/members/me";
export const MEMBER_IDENTITY_HEADER = "Dusk-Identity";
export const MEMBER_IDENTITY_ISSUER = "risingdawn-vercel";
export const MEMBER_IDENTITY_AUDIENCE = "dusk-api";
export const MEMBER_IDENTITY_SCOPE = "members:read:self";
export const ROSTER_IDENTITY_SCOPE = "rosters:read:member";
export const FWA_WEIGHT_HEALTH_IDENTITY_SCOPE = "fwa-weight-health:read:member";

const TOKEN_LIFETIME_SECONDS = 30;
const FUTURE_SKEW_SECONDS = 5;
const MAX_LIVE_NONCES = 256;
const SNOWFLAKE = /^[1-9]\d{14,21}$/;
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const JWS_HEADER = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url");

export type MemberApiConfig = {
  key: string;
  signingSecret: string;
  guildId: string;
  roleIds: readonly string[];
};

/** Purpose: encode stable keyset positions scoped to the authenticated subject and configured guild. */
export function createMemberCursor(config: MemberApiConfig, subject: string) {
  /** Purpose: authenticate pagination separately from identity assertions. */
  function sign(payload: string): string {
    return createHmac("sha256", config.signingSecret)
      .update(JSON.stringify(["member-page-v1", config.guildId, subject, payload]))
      .digest("base64url");
  }

  return {
    /** Purpose: return an opaque continuation that is independent of the lifetime of a single assertion. */
    encode(position: DiscordUserLinkPosition): string {
      const payload = Buffer.from(JSON.stringify([position.createdAt.getTime(), position.playerTag])).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    /** Purpose: accept exactly one signed cursor from this subject, or the initial path with no query. */
    decode(target: string): DiscordUserLinkPosition | undefined {
      if (target === MEMBER_CONTEXT_PATH) return undefined;
      const match = /^\?cursor=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(target.slice(MEMBER_CONTEXT_PATH.length));
      if (match && timingSafeEqual(
        new Uint8Array(Buffer.from(sign(match[1]))),
        new Uint8Array(Buffer.from(match[2])),
      )) {
        try {
          const position: unknown = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
          if (Array.isArray(position) && position.length === 2) {
            const [time, playerTag] = position;
            if (Number.isSafeInteger(time) && typeof playerTag === "string") {
              const createdAt = new Date(time);
              if (Number.isFinite(createdAt.getTime())) return { createdAt, playerTag };
            }
          }
        } catch {
          // An authenticated cursor can still contain malformed data.
        }
      }
      throw new ApiError(400, "invalid_request", "A valid member cursor is required for continuation.");
    },
  };
}

/** Purpose: keep the member route disabled until its independent credentials and disclosure scope are configured. */
export function resolveMemberApiConfig(
  env: NodeJS.ProcessEnv,
  generalKeys: readonly string[],
): MemberApiConfig | "invalid_config" | null {
  const key = env.DUSK_MEMBER_API_KEY;
  const signingSecret = env.DUSK_MEMBER_API_SIGNING_SECRET;
  const rawRoleIds = env.DUSK_MEMBER_API_ROLE_IDS;
  if (key === undefined && signingSecret === undefined && rawRoleIds === undefined) return null;

  const guildId = env.GUILD_ID?.trim() ?? "";
  const roleIds = [...new Set(rawRoleIds?.split(",").map((id) => id.trim()) ?? [])];
  if (
    !key || !CREDENTIAL.test(key) ||
    !signingSecret || !CREDENTIAL.test(signingSecret) ||
    key === signingSecret || generalKeys.includes(key) || generalKeys.includes(signingSecret) ||
    !SNOWFLAKE.test(guildId) ||
    roleIds.length === 0 || roleIds.length > 32 ||
    roleIds.some((id) => id === guildId || !SNOWFLAKE.test(id))
  ) return "invalid_config";

  return { key, signingSecret, guildId, roleIds };
}

/**
 * Purpose: read one explicit disclosure allowlist. Roster and CWL reads are approved separately.
 * Unset keeps those routes off; a bad value disables them without affecting other routes.
 */
export function resolveDisclosureRoleIds(
  env: NodeJS.ProcessEnv,
  name: "DUSK_API_ROSTER_ROLE_IDS" | "DUSK_API_CWL_ROLE_IDS" | "DUSK_API_WEIGHT_HEALTH_ROLE_IDS",
  guildId: string,
): readonly string[] | "invalid_config" | null {
  const raw = env[name];
  if (raw === undefined || !raw.trim()) return null;
  const roleIds = [...new Set(raw.split(",").map((id) => id.trim()))];
  return roleIds.length <= 32 && roleIds.every((id) => id !== guildId && SNOWFLAKE.test(id))
    ? roleIds
    : "invalid_config";
}

/** Purpose: validate the consumer's short-lived, single-use delegation and return its sole lookup subject. */
export function createMemberIdentityVerifier(config: MemberApiConfig) {
  const liveNonces = new Map<string, number>();

  /** Purpose: consume one verified assertion before scheduling any protected work. */
  return (token: string | undefined, now: Date, requiredScope = MEMBER_IDENTITY_SCOPE): string | null => {
    if (!token || token.length > 768) return null;
    const [header, payload, signature, extra] = token.split(".");
    if (
      header !== JWS_HEADER || !payload || !/^[A-Za-z0-9_-]+$/.test(payload) ||
      !signature || !CREDENTIAL.test(signature) || extra !== undefined
    ) return null;

    const expected = createHmac("sha256", config.signingSecret).update(`${header}.${payload}`).digest();
    const supplied = Buffer.from(signature, "base64url");
    if (
      !timingSafeEqual(new Uint8Array(expected), new Uint8Array(supplied)) ||
      supplied.toString("base64url") !== signature
    ) return null;

    let claims: Record<string, unknown>;
    try {
      const decoded: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
      claims = decoded as Record<string, unknown>;
    } catch {
      return null;
    }
    const { iss, aud, scope, guild, sub, iat, exp, jti } = claims;
    const nowSeconds = Math.floor(now.getTime() / 1000);
    if (
      Object.keys(claims).length !== 8 ||
      iss !== MEMBER_IDENTITY_ISSUER || aud !== MEMBER_IDENTITY_AUDIENCE ||
      scope !== requiredScope || guild !== config.guildId ||
      typeof sub !== "string" || !SNOWFLAKE.test(sub) ||
      typeof iat !== "number" || !Number.isSafeInteger(iat) || iat > nowSeconds + FUTURE_SKEW_SECONDS ||
      typeof exp !== "number" || !Number.isSafeInteger(exp) ||
      exp <= nowSeconds || exp <= iat || exp - iat > TOKEN_LIFETIME_SECONDS ||
      typeof jti !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(jti)
    ) return null;

    for (const [nonce, expiresAt] of liveNonces) {
      if (expiresAt <= nowSeconds) liveNonces.delete(nonce);
    }
    if (liveNonces.has(jti) || liveNonces.size >= MAX_LIVE_NONCES) return null;
    liveNonces.set(jti, exp);
    return sub;
  };
}

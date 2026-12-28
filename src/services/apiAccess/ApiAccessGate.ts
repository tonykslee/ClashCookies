/**
 * Purpose: the per-request access check. Application, credential, scope and server consent are read from
 * current records every time, so revocation applies to the next request.
 */
import { timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";
import { prisma } from "../../prisma";
import { dozzleLog } from "../../helper/dozzleLogger";
import { ApiError } from "../api/apiError";
import { platformGuildAccess } from "../PlatformGuildAccess";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import { hashSecret } from "./ApiApplicationService";
import { needsGuildConsent, plainText, type ApiScope } from "./apiScopes";
import { ApiUsage, type ApiUsageEvent } from "./ApiUsage";

const SERVICE_KEY = /^dusk_sk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const FLUSH_MS = 60_000;

export type ApiPrincipal = { applicationId: string; credentialId: string; perMinute: number; perDay: number };
export type ApiAuthentication =
  | { ok: true; principal: ApiPrincipal }
  /** Set only when the credential was proven genuine but may no longer be used. */
  | { ok: false; applicationId?: string; credentialId?: string };

export type ApiAccessGateOptions = {
  db?: PrismaClient;
  now?: () => Date;
  googleKeys?: JWTVerifyGetKey;
  /** Send a private message to a Discord user. */
  notify?: (userId: string, text: string) => Promise<unknown>;
  platformOwnerId?: () => string | undefined;
};

export class ApiAccessGate {
  private readonly db: PrismaClient;
  private readonly now: () => Date;
  private readonly usage: ApiUsage;
  private readonly googleKeys: JWTVerifyGetKey;
  private readonly minute = new Map<string, { start: number; used: number }>();
  private readonly day = new Map<string, { day: string; used: number }>();
  private maintainedDay = "";

  constructor(private readonly options: ApiAccessGateOptions = {}) {
    this.db = options.db ?? prisma;
    this.now = options.now ?? (() => new Date());
    this.usage = new ApiUsage(this.db);
    this.googleKeys = options.googleKeys ?? createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), { timeoutDuration: 3_000 });
  }

  /** Cheap shape check, so ordinary bad credentials never reach the database. */
  looksLikeApplicationToken(token: string): boolean {
    return SERVICE_KEY.test(token) || JWT.test(token);
  }

  async authenticate(token: string): Promise<ApiAuthentication> {
    const key = SERVICE_KEY.exec(token);
    const credential = key ? await this.serviceKey(key[1], key[2]) : await this.googleIdentity(token);
    if (!credential) return { ok: false };
    const application = await this.db.apiApplication.findUnique({ where: { id: credential.applicationId } });
    const live = !credential.revokedAt && (!credential.expiresAt || credential.expiresAt > this.now());
    if (!application || application.status !== "APPROVED" || !live) {
      return { ok: false, applicationId: application?.id, credentialId: credential.id };
    }
    const { perMinute, perDay } = application;
    return { ok: true, principal: { applicationId: application.id, credentialId: credential.id, perMinute, perDay } };
  }

  private async serviceKey(publicId: string, secret: string) {
    const credential = await this.db.apiCredential.findUnique({ where: { publicId } });
    if (!credential?.secretHash) return null;
    const expected = Buffer.from(credential.secretHash, "hex");
    const presented = Buffer.from(hashSecret(secret), "hex");
    return expected.length === presented.length && timingSafeEqual(new Uint8Array(expected), new Uint8Array(presented))
      ? credential : null;
  }

  /**
   * Accept only a registered (client ID, account ID) pair, then verify Google's signature, issuer,
   * audience and expiry. An unregistered token is refused without any network request.
   */
  private async googleIdentity(token: string) {
    let claimed: { aud?: unknown; sub?: unknown };
    try {
      claimed = decodeJwt(token);
    } catch {
      return null;
    }
    if (typeof claimed.aud !== "string" || typeof claimed.sub !== "string") return null;
    const credential = await this.db.apiCredential.findUnique({ where: { identityKey: `${claimed.aud}:${claimed.sub}` } });
    if (!credential?.googleClientId || !credential.googleSubject) return null;
    try {
      const { payload } = await jwtVerify(token, this.googleKeys, {
        algorithms: ["RS256"],
        issuer: GOOGLE_ISSUERS,
        audience: credential.googleClientId,
        subject: credential.googleSubject,
        requiredClaims: ["exp", "iat"],
        maxTokenAge: "1h",
        clockTolerance: 30,
        currentDate: this.now(),
      });
      return payload.aud === credential.googleClientId ? credential : null;
    } catch (error) {
      const reason = (error as { code?: string })?.code ?? "unknown";
      // A bad token is the caller's fault; anything else means Google's keys could not be read.
      if (/^ERR_(JWT_|JWS_|JWKS_NO_MATCHING_KEY|JWKS_MULTIPLE|JOSE_ALG|JOSE_NOT_SUPPORTED)/.test(reason)) return null;
      dozzleLog.warn(`[dusk-api] event=google_keys_unavailable error=${reason}`);
      throw new ApiError(503, "data_unavailable", "Identity could not be verified. Retry shortly.");
    }
  }

  /** Apply the application's own minute and day allowances. Returns seconds to wait when refused. */
  async consume(principal: ApiPrincipal): Promise<number | null> {
    const at = this.now();
    const id = principal.applicationId;
    const day = at.toISOString().slice(0, 10);
    if (this.day.get(id)?.day !== day) {
      const used = await this.usage.usedToday(id, at);
      if (this.day.get(id)?.day !== day) this.day.set(id, { day, used });
    }
    const minute = this.minute.get(id);
    const age = minute ? at.getTime() - minute.start : -1;
    const window = minute && age >= 0 && age < 60_000 ? minute : { start: at.getTime(), used: 0 };
    this.minute.set(id, window);
    const today = this.day.get(id)!;
    if (today.used >= principal.perDay) return Math.ceil((Date.parse(`${day}T00:00:00Z`) + 86_400_000 - at.getTime()) / 1000);
    if (window.used >= principal.perMinute) return Math.max(1, Math.ceil((window.start + 60_000 - at.getTime()) / 1000));
    window.used += 1;
    today.used += 1;
    return null;
  }

  /** The servers this application may read under a scope now, or a 403. Server-free scopes return none. */
  async authorize(principal: ApiPrincipal, scope: ApiScope): Promise<string[]> {
    const applicationId = principal.applicationId;
    const granted = await this.db.apiScopeGrant.findFirst({ where: { applicationId, scope, removedAt: null } });
    if (!granted) throw new ApiError(403, "forbidden", "This application has not been approved for that data.");
    if (!needsGuildConsent(scope)) return [];
    const consents = await this.db.apiGuildGrant.findMany({ where: { applicationId, scope, removedAt: null } });
    const guildIds = consents.map((consent) => consent.guildId).filter((id) => platformGuildAccess.allows(id));
    if (!guildIds.length) throw new ApiError(403, "forbidden", "Guild access unavailable.");
    return guildIds;
  }

  record(event: Omit<ApiUsageEvent, "at">): void {
    this.usage.record({ ...event, at: this.now() });
  }

  /** Write usage, deliver alerts, and once a day apply retention and key expiry reminders. */
  async tick(): Promise<void> {
    const at = this.now();
    const alerts = await this.usage.flush(at);
    const owner = (this.options.platformOwnerId ?? (() => process.env.DUSK_PLATFORM_OWNER_ID))();
    if (owner) for (const alert of alerts) await this.options.notify?.(owner, alert.text).catch(() => undefined);
    const day = at.toISOString().slice(0, 10);
    if (this.maintainedDay === day) return;
    await this.usage.maintain(at);
    await this.remindExpiring(at);
    this.maintainedDay = day;
  }

  private async remindExpiring(at: Date): Promise<void> {
    const soon = new Date(at.getTime() + 14 * 86_400_000);
    const expiring = await this.db.apiCredential.findMany({
      where: { kind: "SERVICE_KEY", revokedAt: null, remindedAt: null, expiresAt: { gt: new Date(at.getTime() + 86_400_000), lte: soon } },
      take: 25,
    });
    for (const credential of expiring) {
      const application = await this.db.apiApplication.findUnique({ where: { id: credential.applicationId } });
      if (application?.status === "APPROVED") {
        await this.options.notify?.(application.ownerDiscordId,
          `A key for "${plainText(application.name, 60)}" expires <t:${Math.floor(credential.expiresAt!.getTime() / 1000)}:D>. Open /developer to make a new one.`)
          .catch(() => undefined);
      }
      await this.db.apiCredential.update({ where: { id: credential.id }, data: { remindedAt: at } });
    }
  }

  /** Flush on a timer and once more while shutting down. */
  start(): void {
    const run = () => {
      this.tick().catch(() => dozzleLog.warn("[dusk-api] event=usage_tick_failed"));
    };
    runtimeLifecycle.setInterval(run, FLUSH_MS).unref?.();
    runtimeLifecycle.onIntakeClose("dusk_api_usage", () => this.usage.flush(this.now()));
  }
}

/**
 * Purpose: own every change to developer applications, grants and credentials. Each change and its audit
 * event commit together. Callers verify who is pressing; this service decides what that person may do.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma";
import { FWA_WAR_ARCHIVE_MAX_GUILDS } from "../api/fwaWarArchiveResource";
import { isApiScope, needsGuildConsent, splitList } from "./apiScopes";

export const APPLICATION_TYPES = ["BACKEND", "APPS_SCRIPT"] as const;
export type ApplicationType = (typeof APPLICATION_TYPES)[number];

export const API_LIMITS = {
  applicationsPerDeveloper: 3,
  requestsPerDay: 3,
  activeKeys: 2,
  keyLifetimeMs: 180 * 86_400_000,
  rotationOverlapMs: 86_400_000,
} as const;

const OPEN_APPLICATION_STATUSES = ["PENDING", "APPROVED", "SUSPENDED"];
const SNOWFLAKE = /^\d{15,22}$/;
const GOOGLE_CLIENT_ID = /^\d{6,30}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/;
const GOOGLE_SUBJECT = /^\d{10,40}$/;

/** A refusal that is safe to show to the person who asked. */
export class ApiAccessError extends Error {}

export type RequestInput = { scopes: readonly string[]; guildIds: readonly string[] };
export type RegistrationInput = RequestInput & { name: string; contact: string; purpose: string; type: string };
export type Decision =
  | { kind: "approve"; scopes: readonly string[] }
  | { kind: "reject"; reason: string }
  | { kind: "ask"; question: string };

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function text(value: string, max: number, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new ApiAccessError(`${field} is required.`);
  if (trimmed.length > max) throw new ApiAccessError(`${field} must be ${max} characters or fewer.`);
  return trimmed;
}

function validRequest(input: RequestInput): { scopes: string; guildIds: string } {
  const scopes = [...new Set(input.scopes)];
  const guildIds = [...new Set(input.guildIds.map((id) => id.trim()).filter(Boolean))];
  if (!scopes.length || !scopes.every(isApiScope)) throw new ApiAccessError("Choose at least one available scope.");
  if (!guildIds.every((id) => SNOWFLAKE.test(id))) throw new ApiAccessError("Server IDs must be Discord server IDs.");
  if (guildIds.length > FWA_WAR_ARCHIVE_MAX_GUILDS) {
    throw new ApiAccessError(`An application can use at most ${FWA_WAR_ARCHIVE_MAX_GUILDS} servers.`);
  }
  if (scopes.some(needsGuildConsent) && !guildIds.length) {
    throw new ApiAccessError("Server data needs at least one server ID.");
  }
  return { scopes: scopes.join(" "), guildIds: guildIds.join(" ") };
}

type Tx = Prisma.TransactionClient;

export class ApiApplicationService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly now: () => Date = () => new Date(),
    private readonly platformOwnerId: () => string | undefined = () => process.env.DUSK_PLATFORM_OWNER_ID,
  ) {}

  isPlatformOwner(userId: string): boolean {
    const owner = this.platformOwnerId();
    return Boolean(owner) && userId === owner;
  }

  private requirePlatformOwner(userId: string): void {
    if (!this.isPlatformOwner(userId)) throw new ApiAccessError("Only the platform owner can do that.");
  }

  private audit(tx: Tx, applicationId: string, actorId: string, action: string, detail?: string) {
    return tx.apiAuditEvent.create({ data: { applicationId, actorId, action, detail: detail?.slice(0, 500), createdAt: this.now() } });
  }

  /** Serialize one person's or one application's changes, so limits hold under double presses. */
  private locked<T>(key: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`developer-api:${key}`}))`;
      return work(tx);
    });
  }

  private async ownApplication(tx: Tx, ownerId: string, applicationId: string) {
    const application = await tx.apiApplication.findUnique({ where: { id: applicationId } });
    if (!application || application.ownerDiscordId !== ownerId) throw new ApiAccessError("That application was not found.");
    return application;
  }

  private async assertRequestAllowance(tx: Tx, ownerId: string): Promise<void> {
    const since = new Date(this.now().getTime() - 86_400_000);
    const recent = await tx.apiAuditEvent.count({ where: { actorId: ownerId, action: "request.submitted", createdAt: { gt: since } } });
    if (recent >= API_LIMITS.requestsPerDay) throw new ApiAccessError("You have reached today's limit of new requests.");
  }

  private async openRequest(tx: Tx, applicationId: string, ownerId: string, input: { scopes: string; guildIds: string }) {
    const request = await tx.apiAccessRequest.create({
      data: { applicationId, openKey: applicationId, ...input, createdAt: this.now() },
    });
    await this.audit(tx, applicationId, ownerId, "request.submitted", `scopes=${input.scopes} servers=${input.guildIds}`);
    return request;
  }

  async register(ownerId: string, input: RegistrationInput) {
    const name = text(input.name, 60, "Name");
    const contact = text(input.contact, 120, "Contact");
    const purpose = text(input.purpose, 500, "Purpose");
    if (!(APPLICATION_TYPES as readonly string[]).includes(input.type)) throw new ApiAccessError("Choose an application type.");
    const access = validRequest(input);
    return this.locked(ownerId, async (tx) => {
      const open = await tx.apiApplication.count({ where: { ownerDiscordId: ownerId, status: { in: OPEN_APPLICATION_STATUSES } } });
      if (open >= API_LIMITS.applicationsPerDeveloper) {
        throw new ApiAccessError(`You can have at most ${API_LIMITS.applicationsPerDeveloper} applications.`);
      }
      await this.assertRequestAllowance(tx, ownerId);
      const application = await tx.apiApplication.create({
        data: { ownerDiscordId: ownerId, name, contact, purpose, type: input.type, createdAt: this.now() },
      });
      const request = await this.openRequest(tx, application.id, ownerId, access);
      return { application, request };
    });
  }

  async requestMore(ownerId: string, applicationId: string, input: RequestInput) {
    const access = validRequest(input);
    return this.locked(ownerId, async (tx) => {
      const application = await this.ownApplication(tx, ownerId, applicationId);
      if (application.status !== "APPROVED") throw new ApiAccessError("Only an approved application can ask for more access.");
      if (await tx.apiAccessRequest.findUnique({ where: { openKey: applicationId } })) {
        throw new ApiAccessError("This application already has a request waiting.");
      }
      await this.assertRequestAllowance(tx, ownerId);
      return this.openRequest(tx, applicationId, ownerId, access);
    });
  }

  /** Answer the reviewer's question; the request returns to the queue as a new revision. */
  async answer(ownerId: string, applicationId: string, reply: string) {
    const note = text(reply, 500, "Answer");
    return this.locked(applicationId, async (tx) => {
      await this.ownApplication(tx, ownerId, applicationId);
      const changed = await tx.apiAccessRequest.updateMany({
        where: { openKey: applicationId, status: "NEEDS_INFO" },
        data: { status: "PENDING", note, revision: { increment: 1 } },
      });
      if (!changed.count) throw new ApiAccessError("There is no question waiting.");
      await this.audit(tx, applicationId, ownerId, "request.answered", note);
    });
  }

  withdraw(ownerId: string, applicationId: string) {
    return this.locked(applicationId, async (tx) => {
      const application = await this.ownApplication(tx, ownerId, applicationId);
      const changed = await tx.apiAccessRequest.updateMany({
        where: { openKey: applicationId },
        data: { status: "WITHDRAWN", openKey: null, revision: { increment: 1 } },
      });
      if (!changed.count) throw new ApiAccessError("There is no request waiting.");
      if (application.status === "PENDING") {
        await tx.apiApplication.update({ where: { id: applicationId }, data: { status: "WITHDRAWN" } });
        await this.releaseIdentity(tx, applicationId);
      }
      await this.audit(tx, applicationId, ownerId, "request.withdrawn");
    });
  }

  /** A decision names the exact revision it reviewed, so an edit or a second press changes nothing. */
  async decide(actorId: string, requestId: string, revision: number, decision: Decision) {
    this.requirePlatformOwner(actorId);
    const found = await this.db.apiAccessRequest.findUnique({ where: { id: requestId }, select: { applicationId: true } });
    if (!found) throw new ApiAccessError("That request was not found.");
    // The same lock as the developer's own changes, so nothing moves under the decision.
    return this.locked(found.applicationId, async (tx) => {
      const request = await tx.apiAccessRequest.findUnique({ where: { id: requestId } });
      if (!request) throw new ApiAccessError("That request was not found.");
      if (request.status !== "PENDING" && request.status !== "NEEDS_INFO") {
        throw new ApiAccessError(`This request was already ${request.status.toLowerCase()}.`);
      }
      if (request.revision !== revision) throw new ApiAccessError("The request changed while you were reading it. Review it again.");
      const applicationId = request.applicationId;
      const application = await tx.apiApplication.findUniqueOrThrow({ where: { id: applicationId } });
      const closed = { openKey: null, decidedBy: actorId, decidedAt: this.now() };
      let data: Prisma.ApiAccessRequestUncheckedUpdateManyInput;
      let detail: string;
      let scopes: string[] = [];
      if (decision.kind === "approve") {
        const requested = splitList(request.scopes);
        scopes = [...new Set(decision.scopes)];
        if (!scopes.length || !scopes.every((scope) => requested.includes(scope))) {
          throw new ApiAccessError("Approve one or more of the requested scopes.");
        }
        if (application.type === "APPS_SCRIPT" && application.status === "PENDING") await this.claimIdentity(tx, applicationId);
        data = { ...closed, status: "APPROVED" };
        detail = `scopes=${scopes.join(" ")}`;
      } else if (decision.kind === "reject") {
        detail = text(decision.reason, 500, "Reason");
        data = { ...closed, status: "REJECTED", note: detail };
      } else {
        detail = text(decision.question, 500, "Question");
        data = { status: "NEEDS_INFO", note: detail };
      }
      const changed = await tx.apiAccessRequest.updateMany({
        where: { id: requestId, revision, status: { in: ["PENDING", "NEEDS_INFO"] } },
        data,
      });
      if (!changed.count) throw new ApiAccessError("The request changed while you were reading it. Review it again.");
      for (const scope of scopes) {
        const grant = { grantedBy: actorId, grantedAt: this.now(), removedAt: null };
        await tx.apiScopeGrant.upsert({
          where: { applicationId_scope: { applicationId, scope } },
          create: { applicationId, scope, ...grant },
          update: grant,
        });
      }
      if (application.status === "PENDING" && decision.kind !== "ask") {
        await tx.apiApplication.update({
          where: { id: applicationId },
          data: { status: decision.kind === "approve" ? "APPROVED" : "REJECTED" },
        });
        if (decision.kind === "reject") await this.releaseIdentity(tx, applicationId);
      }
      await this.audit(tx, applicationId, actorId, `request.${decision.kind}`, detail);
      return { applicationId, ownerDiscordId: application.ownerDiscordId, name: application.name };
    });
  }

  /** Google identities are only claimed on approval, so an unapproved application cannot hold one hostage. */
  private async claimIdentity(tx: Tx, applicationId: string): Promise<void> {
    const identity = await tx.apiCredential.findFirst({ where: { applicationId, kind: "GOOGLE_IDENTITY", revokedAt: null } });
    if (!identity) throw new ApiAccessError("The developer has not added the script's Google identity yet.");
    const identityKey = `${identity.googleClientId}:${identity.googleSubject}`;
    const holder = await tx.apiCredential.findUnique({ where: { identityKey } });
    if (holder && holder.id !== identity.id) throw new ApiAccessError("That Google identity is already registered.");
    await tx.apiCredential.update({ where: { id: identity.id }, data: { identityKey } });
  }

  /** Resuming names the credentials the reviewer was shown, so a later swap is not approved unseen. */
  async setStatus(actorId: string, applicationId: string, action: "suspend" | "resume" | "revoke", seen?: readonly string[]) {
    this.requirePlatformOwner(actorId);
    const [from, to] = {
      suspend: [["APPROVED"], "SUSPENDED"],
      resume: [["SUSPENDED"], "APPROVED"],
      revoke: [["PENDING", "APPROVED", "SUSPENDED"], "REVOKED"],
    }[action] as [string[], string];
    return this.locked(applicationId, async (tx) => {
      if (action === "resume") {
        const identities = await tx.apiCredential.findMany({ where: { applicationId, kind: "GOOGLE_IDENTITY", revokedAt: null } });
        if (identities.some((identity) => !seen?.includes(identity.id))) {
          throw new ApiAccessError("The Google identity changed while you were reading. Review it again.");
        }
      }
      const changed = await tx.apiApplication.updateMany({ where: { id: applicationId, status: { in: from } }, data: { status: to } });
      if (!changed.count) throw new ApiAccessError("The application is no longer in a state that allows that.");
      if (action === "revoke") {
        const now = this.now();
        await tx.apiCredential.updateMany({ where: { applicationId, revokedAt: null }, data: { revokedAt: now, identityKey: null } });
        await tx.apiScopeGrant.updateMany({ where: { applicationId, removedAt: null }, data: { removedAt: now } });
        await tx.apiGuildGrant.updateMany({ where: { applicationId, removedAt: null }, data: { removedAt: now } });
        await tx.apiAccessRequest.updateMany({ where: { openKey: applicationId }, data: { openKey: null, status: "REJECTED", decidedBy: actorId, decidedAt: now } });
      }
      await this.audit(tx, applicationId, actorId, `application.${action}`);
      return tx.apiApplication.findUniqueOrThrow({ where: { id: applicationId } });
    });
  }

  /** The developer gets 24 hours to make a new key or identity; the secret never passes through the reviewer. */
  async requireNewCredential(actorId: string, applicationId: string) {
    this.requirePlatformOwner(actorId);
    return this.locked(applicationId, async (tx) => {
      const application = await tx.apiApplication.findUniqueOrThrow({ where: { id: applicationId } });
      const deadline = new Date(this.now().getTime() + API_LIMITS.rotationOverlapMs);
      const changed = await tx.apiCredential.updateMany({
        where: { applicationId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: deadline } }] },
        data: { expiresAt: deadline },
      });
      if (!changed.count) throw new ApiAccessError("There is no credential to replace.");
      await this.audit(tx, applicationId, actorId, "credential.replacement_required");
      return application;
    });
  }

  /**
   * A server's own Administrator allows or stops its data. `verifiedAdministratorOf` is the server the
   * caller freshly verified the actor in; consent can only be given for that server.
   */
  setGuildAccess(actorId: string, verifiedAdministratorOf: string, applicationId: string, allow: boolean) {
    const guildId = verifiedAdministratorOf;
    return this.locked(applicationId, async (tx) => {
      const application = await tx.apiApplication.findUnique({ where: { id: applicationId } });
      if (!application) throw new ApiAccessError("That application was not found.");
      if (!allow) {
        await tx.apiGuildGrant.updateMany({ where: { applicationId, guildId, removedAt: null }, data: { removedAt: this.now() } });
        await this.audit(tx, applicationId, actorId, "server.removed", guildId);
        return;
      }
      if (application.status !== "APPROVED") throw new ApiAccessError("The application is not approved.");
      const requests = await tx.apiAccessRequest.findMany({ where: { applicationId, status: "APPROVED" } });
      if (!requests.some((request) => splitList(request.guildIds).includes(guildId))) {
        throw new ApiAccessError("This application did not ask for this server.");
      }
      const scopes = (await tx.apiScopeGrant.findMany({ where: { applicationId, removedAt: null } }))
        .map((grant) => grant.scope).filter(needsGuildConsent);
      if (!scopes.length) throw new ApiAccessError("The application has no approved server data scope.");
      const others = await tx.apiGuildGrant.findMany({ where: { applicationId, removedAt: null, guildId: { not: guildId } }, distinct: ["guildId"] });
      if (others.length >= FWA_WAR_ARCHIVE_MAX_GUILDS) throw new ApiAccessError("The application already uses the most servers allowed.");
      for (const scope of scopes) {
        const grant = { grantedBy: actorId, grantedAt: this.now(), removedAt: null };
        await tx.apiGuildGrant.upsert({
          where: { applicationId_guildId_scope: { applicationId, guildId, scope } },
          create: { applicationId, guildId, scope, ...grant },
          update: grant,
        });
      }
      await this.audit(tx, applicationId, actorId, "server.allowed", guildId);
    });
  }

  /** Returns the secret once. Only its hash is stored. */
  createServiceKey(ownerId: string, applicationId: string, options: { cutOldNow?: boolean } = {}) {
    return this.locked(applicationId, async (tx) => {
      const application = await this.ownApplication(tx, ownerId, applicationId);
      if (application.status !== "APPROVED" || application.type !== "BACKEND") {
        throw new ApiAccessError("Service keys are for approved backend applications.");
      }
      const now = this.now();
      const active = await tx.apiCredential.findMany({
        where: { applicationId, kind: "SERVICE_KEY", revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      });
      if (!options.cutOldNow && active.length >= API_LIMITS.activeKeys) {
        throw new ApiAccessError("Two keys are already active. Revoke one first, or replace and cut off the old keys at once.");
      }
      const overlapEnd = new Date(now.getTime() + API_LIMITS.rotationOverlapMs);
      for (const old of active) {
        await tx.apiCredential.update({
          where: { id: old.id },
          data: options.cutOldNow ? { revokedAt: now }
            : { expiresAt: old.expiresAt && old.expiresAt < overlapEnd ? old.expiresAt : overlapEnd },
        });
      }
      const publicId = randomBytes(8).toString("hex");
      const secret = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now.getTime() + API_LIMITS.keyLifetimeMs);
      await tx.apiCredential.create({
        data: { applicationId, kind: "SERVICE_KEY", publicId, secretHash: hashSecret(secret), expiresAt, createdBy: ownerId, createdAt: now },
      });
      await this.audit(tx, applicationId, ownerId, "credential.created", `key=${publicId}`);
      return { key: `dusk_sk_${publicId}_${secret}`, publicId, expiresAt };
    });
  }

  private releaseIdentity(tx: Tx, applicationId: string) {
    return tx.apiCredential.updateMany({
      where: { applicationId, kind: "GOOGLE_IDENTITY", revokedAt: null },
      data: { identityKey: null, revokedAt: this.now() },
    });
  }

  /**
   * Record the script's Google identity. On an already approved application this suspends it until the
   * reviewer has seen the new identity, so a developer cannot swap who holds the access.
   */
  async setGoogleIdentity(ownerId: string, applicationId: string, clientId: string, subject: string) {
    const client = clientId.trim();
    const account = subject.trim();
    if (!GOOGLE_CLIENT_ID.test(client)) throw new ApiAccessError("That is not a Google OAuth client ID.");
    if (!GOOGLE_SUBJECT.test(account)) throw new ApiAccessError("The account ID is a number, not an email address.");
    const identityKey = `${client}:${account}`;
    return this.locked(applicationId, async (tx) => {
      const application = await this.ownApplication(tx, ownerId, applicationId);
      if (application.type !== "APPS_SCRIPT" || !["PENDING", "APPROVED", "SUSPENDED"].includes(application.status)) {
        throw new ApiAccessError("Google identities are for Apps Script applications that are open or approved.");
      }
      const holder = await tx.apiCredential.findUnique({ where: { identityKey } });
      if (holder && holder.applicationId !== applicationId) throw new ApiAccessError("That Google identity is already registered.");
      const now = this.now();
      if (holder && !holder.revokedAt && !holder.expiresAt) return { needsReview: false };
      // While pending, the pair is recorded but not claimed until approval.
      const claimed = application.status === "PENDING" ? null : identityKey;
      await this.releaseIdentity(tx, applicationId);
      await tx.apiCredential.create({
        data: { applicationId, kind: "GOOGLE_IDENTITY", googleClientId: client, googleSubject: account, identityKey: claimed, createdBy: ownerId, createdAt: now },
      });
      const needsReview = application.status !== "PENDING";
      if (application.status === "APPROVED") await tx.apiApplication.update({ where: { id: applicationId }, data: { status: "SUSPENDED" } });
      await this.audit(tx, applicationId, ownerId, "credential.identity_set", needsReview ? "suspended for review" : undefined);
      if (application.status === "PENDING") {
        await tx.apiAccessRequest.updateMany({ where: { openKey: applicationId }, data: { revision: { increment: 1 } } });
      }
      return { needsReview };
    });
  }

  revokeCredential(actorId: string, applicationId: string, credentialId: string) {
    return this.locked(applicationId, async (tx) => {
      const application = await tx.apiApplication.findUnique({ where: { id: applicationId } });
      if (!application || (application.ownerDiscordId !== actorId && !this.isPlatformOwner(actorId))) {
        throw new ApiAccessError("That application was not found.");
      }
      const changed = await tx.apiCredential.updateMany({
        where: { id: credentialId, applicationId, revokedAt: null },
        data: { revokedAt: this.now(), identityKey: null },
      });
      if (!changed.count) throw new ApiAccessError("That credential is already revoked.");
      await this.audit(tx, applicationId, actorId, "credential.revoked");
    });
  }

  listOwned(ownerId: string) {
    return this.db.apiApplication.findMany({ where: { ownerDiscordId: ownerId }, orderBy: { updatedAt: "desc" }, take: 25 });
  }

  /** The review queue or the applications in one state, for the platform owner only. */
  async listForReview(actorId: string, filter: "waiting" | "APPROVED" | "SUSPENDED" | "all") {
    this.requirePlatformOwner(actorId);
    if (filter === "waiting") {
      const open = await this.db.apiAccessRequest.findMany({ where: { status: "PENDING", openKey: { not: null } }, orderBy: { createdAt: "asc" }, take: 25 });
      return this.db.apiApplication.findMany({ where: { id: { in: open.map((request) => request.applicationId) } } });
    }
    return this.db.apiApplication.findMany({
      where: filter === "all" ? {} : { status: filter },
      orderBy: { updatedAt: "desc" },
      take: 25,
    });
  }

  /** Applications that asked for, or hold, one server. */
  async listForGuild(guildId: string) {
    const [requests, grants] = await Promise.all([
      this.db.apiAccessRequest.findMany({ where: { status: "APPROVED", guildIds: { contains: guildId } } }),
      this.db.apiGuildGrant.findMany({ where: { guildId, removedAt: null } }),
    ]);
    const ids = [...new Set([...requests.map((row) => row.applicationId), ...grants.map((row) => row.applicationId)])];
    const applications = await this.db.apiApplication.findMany({ where: { id: { in: ids }, status: { in: ["APPROVED", "SUSPENDED"] } }, take: 25 });
    const scopes = await this.db.apiScopeGrant.findMany({ where: { applicationId: { in: ids }, removedAt: null } });
    return applications.map((application) => ({
      application,
      scopes: scopes.filter((grant) => grant.applicationId === application.id).map((grant) => grant.scope).filter(needsGuildConsent),
      allowed: grants.some((grant) => grant.applicationId === application.id),
    })).filter((entry) => entry.scopes.length > 0 && (entry.application.status === "APPROVED" || entry.allowed));
  }

  /** Everything about one application, for its developer or the platform owner. */
  async detail(actorId: string, applicationId: string) {
    const application = await this.db.apiApplication.findUnique({ where: { id: applicationId } });
    if (!application || (application.ownerDiscordId !== actorId && !this.isPlatformOwner(actorId))) return null;
    const since = new Date(this.now().getTime() - 7 * 86_400_000);
    const [request, scopes, guilds, credentials, events, usage] = await Promise.all([
      this.db.apiAccessRequest.findFirst({ where: { applicationId }, orderBy: { createdAt: "desc" } }),
      this.db.apiScopeGrant.findMany({ where: { applicationId, removedAt: null } }),
      this.db.apiGuildGrant.findMany({ where: { applicationId, removedAt: null } }),
      this.db.apiCredential.findMany({
        where: { applicationId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: this.now() } }] },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      this.db.apiAuditEvent.findMany({ where: { applicationId }, orderBy: { createdAt: "desc" }, take: 8 }),
      this.db.apiUsageRollup.groupBy({
        by: ["operation", "status"],
        where: { applicationId, guildId: "", bucketStart: { gte: since } },
        _sum: { count: true },
      }),
    ]);
    return {
      application, request, events,
      scopes: scopes.map((grant) => grant.scope),
      guildIds: [...new Set(guilds.map((grant) => grant.guildId))],
      credentials: credentials.map((credential) => ({
        id: credential.id, kind: credential.kind, publicId: credential.publicId, googleClientId: credential.googleClientId,
        googleSubject: credential.googleSubject, expiresAt: credential.expiresAt, lastUsedAt: credential.lastUsedAt,
        lastRequestId: credential.lastRequestId,
      })),
      usage: usage.map((row) => ({ operation: row.operation, status: row.status, count: row._sum.count ?? 0 })),
    };
  }
}

export type ApiApplicationDetail = NonNullable<Awaited<ReturnType<ApiApplicationService["detail"]>>>;

/**
 * The running bot's view of the platform feature policy. `startPlatformPolicy` awaits one `refresh` before the bot
 * serves; everything else asks through `activePolicy`, where "unmanaged" means "behave as without a policy".
 */
import { prisma } from "../../prisma";
import { isActivePollingMode } from "../PollingModeService";
import { findFeature, type Feature, type FeatureId } from "./featureCatalog";
import { applyCodeLimits, parseDocument, type PolicyDocument } from "./policyDocument";

export type FeatureDecision = "allowed" | "refused" | "unmanaged";
export type FeatureUse = { guildId?: string | null; userId?: string | null; isPrimary: boolean };

const REFRESH_MS = 5_000;
const CONFIRMED_FOR_MS = 15 * 60_000;
const HEARTBEAT_MS = 30_000;

export type ConfirmedPolicy = { managed: false } | { managed: true; version: number; document: PolicyDocument };
type Options = {
  db?: Pick<typeof prisma, "platformPolicyState" | "platformPolicyRuntime">;
  now?: () => number;
  ownerId?: () => string | undefined;
  isActive?: () => boolean;
};

export class PlatformFeaturePolicy {
  /** Null until one read succeeds with something usable. */
  private confirmed: ConfirmedPolicy | null = null;
  private confirmedAt = 0;
  private seenRow = false;
  private appliedAt: Date | null = null;
  private refused: { version: number; reason: string } | null = null;
  /** What code limits changed in the confirmed policy. */
  private limited: string | null = null;
  private recorded = { key: "", at: 0 };
  private unreadable = false;
  private inFlight: Promise<void> | null = null;
  private readonly db: NonNullable<Options["db"]>;
  private readonly now: () => number;
  private readonly ownerId: () => string | undefined;
  private readonly isActive: () => boolean;

  constructor(options: Options = {}) {
    this.db = options.db ?? prisma;
    this.now = options.now ?? Date.now;
    this.ownerId = options.ownerId ?? (() => process.env.DUSK_PLATFORM_OWNER_ID);
    this.isActive = options.isActive ?? (() => isActivePollingMode());
  }

  /**
   * Until the first successful read, only core features are left alone: any other one may have been turned off in
   * the policy that could not be read, and "unmanaged" would reopen it.
   */
  decide(featureId: string, use: FeatureUse): FeatureDecision {
    const feature = findFeature(featureId);
    if (!this.confirmed) return feature?.core ? "unmanaged" : "refused";
    if (!this.confirmed.managed) return "unmanaged";
    const current = this.now() - this.confirmedAt <= CONFIRMED_FOR_MS;
    return feature && this.allows(featureId as FeatureId, feature, this.confirmed.document, use, current)
      ? "allowed"
      : "refused";
  }

  /**
   * For Discord command lists: what the last applied policy gives, however old its confirmation is, so a database
   * that stops answering never removes a registration. False when unmanaged or never read.
   */
  offers(featureId: string, use: FeatureUse): boolean {
    const feature = findFeature(featureId);
    return !!feature && !!this.confirmed?.managed &&
      this.allows(featureId as FeatureId, feature, this.confirmed.document, use, true);
  }

  /** The last applied state; null until one read succeeds with something usable. */
  current(): ConfirmedPolicy | null {
    return this.confirmed;
  }

  private allows(id: FeatureId, feature: Feature, document: PolicyDocument, use: FeatureUse, current: boolean): boolean {
    const stage = document.stages[id];
    if (stage === "off") return false;
    if (stage === "test" && !current) return false;
    if (feature.ceiling === "primary") return use.isPrimary;
    if (feature.rule === "personal") {
      return stage === "on" || (!!use.userId && (document.testers.includes(use.userId) || use.userId === this.ownerId()));
    }
    if (use.isPrimary) return true;
    if (feature.rule === "farm-war" || feature.rule === "verified-leader") return false;
    return stage === "on" || (!!use.guildId && document.testServers.includes(use.guildId));
  }

  /** One read at a time. Never throws. */
  refresh(): Promise<void> {
    this.inFlight ??= this.readOnce().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  /** Refreshes every 5 seconds until the returned function is called. */
  start(): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const tick = async () => {
      await this.refresh();
      if (!stopped) timer = setTimeout(tick, REFRESH_MS).unref();
    };
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
  }

  private async readOnce(): Promise<void> {
    try {
      await this.load();
      this.unreadable = false;
    } catch {
      if (!this.unreadable) console.error("[platform-policy] policy unreadable");
      this.unreadable = true;
      return;
    }
    await this.record().catch(() => console.error("[platform-policy] runtime state not recorded"));
  }

  /** Returns normally when the database answered; `confirmedAt` moves only when what it said is in force. */
  private async load(): Promise<void> {
    const head = await this.db.platformPolicyState.findUnique({ where: { id: 1 }, select: { version: true } });
    if (!head) {
      // A policy that was seen and is now missing must not read as "never saved".
      if (this.seenRow) throw new Error("Policy row is missing");
      this.confirmed = { managed: false };
      this.confirmedAt = this.now();
      return;
    }
    this.seenRow = true;
    if (this.confirmed?.managed && this.confirmed.version === head.version) {
      this.refused = null;
      this.confirmedAt = this.now();
      return;
    }
    if (this.refused?.version === head.version) return;

    const row = await this.db.platformPolicyState.findUnique({ where: { id: 1 }, select: { version: true, document: true } });
    if (!row) throw new Error("Policy row is missing");
    const document = parseDocument(row.document);
    if (!document) {
      this.refused = { version: row.version, reason: `version ${row.version}: the document is malformed` };
      console.error(`[platform-policy] policy rejected version=${row.version}`);
      return;
    }
    const limits = applyCodeLimits(document);
    this.limited = limits.length ? `version ${row.version}: ${limits.join("; ")}` : null;
    if (this.limited) console.error(`[platform-policy] code limits applied version=${row.version}`);
    this.confirmed = { managed: true, version: row.version, document };
    this.confirmedAt = this.now();
    this.appliedAt = new Date(this.now());
    this.refused = null;
  }

  /** The active runtime alone says what it runs: on every change, otherwise as a heartbeat. */
  private async record(): Promise<void> {
    if (!this.isActive()) return;
    const appliedVersion = this.confirmed?.managed ? this.confirmed.version : 0;
    const refusal = this.refused?.reason ?? this.limited;
    const key = JSON.stringify([appliedVersion, refusal]);
    const now = this.now();
    if (key === this.recorded.key && now - this.recorded.at < HEARTBEAT_MS) return;
    const state = { appliedVersion, appliedAt: this.appliedAt, heartbeatAt: new Date(now), refusal };
    await this.db.platformPolicyRuntime.upsert({ where: { id: 1 }, create: { id: 1, ...state }, update: state });
    this.recorded = { key, at: now };
  }
}

export const platformFeaturePolicy = new PlatformFeaturePolicy();

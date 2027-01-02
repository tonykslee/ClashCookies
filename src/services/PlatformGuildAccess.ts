import { prisma } from "../prisma";
import { SettingsDbClient, SettingsService } from "./SettingsService";
import { isActivePollingMode } from "./PollingModeService";
import type { Prisma } from "@prisma/client";

const KEY = "platform.guild-decisions.v1";
const ID = /^[1-9]\d{16,19}$/;
type Decision = {
  guild: string;
  actor: string;
  action: "ban" | "unban";
  reason: string;
  at: string;
};

function decode(raw: string | null): Decision[] {
  const rows = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(rows) || !rows.every(row =>
    row && typeof row.guild === "string" && ID.test(row.guild) &&
    typeof row.actor === "string" && ID.test(row.actor) &&
    (row.action === "ban" || row.action === "unban") &&
    typeof row.reason === "string" && row.reason.trim() && row.reason.length <= 250 &&
    typeof row.at === "string" && Number.isFinite(Date.parse(row.at))
  )) throw new Error("Invalid guild policy");
  return rows;
}

/** Serialize owner edits across processes, including the first decision when no row exists. */
function locked(work: (tx: SettingsDbClient) => Promise<Decision[]>) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(721598432)`;
    return work(tx);
  });
}

/** One process snapshot. Refreshes and edits share a queue so late reads cannot undo an edit. */
export class PlatformGuildAccess {
  private denied = new Set<string>();
  private expires = Infinity;
  private queue = Promise.resolve();

  constructor(
    private readonly settings: Pick<SettingsService, "get" | "set"> = new SettingsService(),
    private readonly write = locked,
  ) {}

  allows(guild?: string | null): boolean {
    return !!guild?.trim() && Date.now() < this.expires && !this.denied.has(guild.trim());
  }

  /** Exclude before LIMIT so paused jobs cannot starve another guild's recovery batch. */
  guildFilter() {
    if (Date.now() >= this.expires) return { guildId: { in: [] as string[] } };
    return this.denied.size ? { guildId: { notIn: [...this.denied] } } : {};
  }

  needsChannelResolution(): boolean {
    return Date.now() >= this.expires || this.denied.size > 0;
  }

  private enqueue(read: () => Promise<Decision[]>): Promise<Decision[]> {
    const result = this.queue.then(async () => {
      const rows = await read();
      const denied = new Set<string>();
      for (const row of rows) {
        if (row.action === "ban") denied.add(row.guild);
        else denied.delete(row.guild);
      }
      this.denied = denied;
      this.expires = Date.now() + 60_000;
      return rows;
    });
    this.queue = result.then(() => {}, () => {
      this.expires = 0;
      console.error("[platform-guild] policy unavailable");
    });
    return result;
  }

  async refresh(): Promise<void> {
    await this.enqueue(async () => decode(await this.settings.get(KEY)));
  }

  /** Install before API startup or Discord login. Unknown state denies guild work until recovery. */
  start(): () => void {
    this.expires = 0;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const tick = async () => {
      await this.refresh().catch(() => {});
      if (!stopped) timer = setTimeout(tick, 30_000).unref();
    };
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
  }

  async control(actor: string, owner: string | undefined, input: string): Promise<string | null> {
    if (!isActivePollingMode() || !ID.test(actor) || actor !== owner) return null;
    const [, action, guild, reason] = /^(inspect|ban|unban) (\d+)(?: (.+))?$/.exec(input.trim()) ?? [];
    if (!guild || !ID.test(guild) || (action === "inspect" ? reason : !reason || reason.length > 250)) {
      return "Use inspect ID, ban ID reason or unban ID reason (1–250 characters).";
    }
    const rows = await this.enqueue(() => this.write(async tx => {
      const history = decode(await this.settings.get(KEY, tx));
      const last = history.filter(row => row.guild === guild).pop();
      if ((action === "ban" || action === "unban") && (last?.action === "ban") !== (action === "ban")) {
        history.push({ guild, actor, action, reason: reason.trim(), at: new Date().toISOString() });
        await this.settings.set(KEY, JSON.stringify(history), tx);
      }
      return history;
    }));
    const recent = rows.filter(row => row.guild === guild).slice(-4);
    return [guild, recent.at(-1)?.action === "ban" ? "blocked" : "allowed",
      ...recent.map(row => `${row.at} ${row.action} by ${row.actor} — ${row.reason}`)].join("\n");
  }
}

/** Authoritative guild decision for a write transaction; process cache is never used at a write boundary. */
export async function platformGuildAllowedInTransaction(guildId: string, tx: Prisma.TransactionClient): Promise<boolean> {
  if (!ID.test(guildId)) return false;
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(721598432)`;
    const rows = await tx.$queryRaw<Array<{ value: string }>>`
      SELECT "value" FROM "BotSetting" WHERE "key" = ${KEY} FOR SHARE
    `;
    const decisions = decode(rows[0]?.value ?? null);
    const last = decisions.filter((row) => row.guild === guildId).at(-1);
    return last?.action !== "ban";
  } catch {
    return false;
  }
}

/** Current platform guild decision for admission before identity mapping or a transaction. */
export async function platformGuildAllowed(guildId: string): Promise<boolean> {
  if (!ID.test(guildId)) return false;
  try {
    const row = await prisma.botSetting.findUnique({ where: { key: KEY }, select: { value: true } });
    const last = decode(row?.value ?? null).filter((entry) => entry.guild === guildId).at(-1);
    return last?.action !== "ban";
  } catch {
    return false;
  }
}

export const platformGuildAccess = new PlatformGuildAccess();

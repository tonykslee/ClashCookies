import {
  ChannelType,
  Collection,
  GatewayIntentBits,
  IntentsBitField,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { vi } from "vitest";

export const GUILD_ID = "100000000000000001";
export const BOT_ID = "100000000000000002";
export const STAFF_ROLE_ID = "200000000000000001";
export const OTHER_ROLE_ID = "200000000000000002";
export const ADMIN_ROLE_ID = "200000000000000003";
export const BOT_ROLE_ID = "200000000000000004";
export const TRANSCRIPT_ID = "300000000000000001";
export const CATEGORY_ID = "300000000000000002";
export const PANEL_CHANNEL_ID = "300000000000000003";

type Role = {
  id: string;
  name: string;
  managed: boolean;
  mentionable: boolean;
  tags: { botId?: string } | null;
  permissions: PermissionsBitField;
};

/** Purpose: build one fake role. */
function role(id: string, name: string, extra: Partial<Role> = {}): Role {
  return {
    id,
    name,
    managed: false,
    mentionable: true,
    tags: null,
    permissions: new PermissionsBitField(),
    ...extra,
  };
}

/** Purpose: build a fake channel whose role visibility and bot permissions are explicit. */
export function fakeChannel(input: {
  id: string;
  type: ChannelType;
  guildId?: string;
  viewerRoleIds?: string[];
  memberViewerIds?: string[];
  botPermissions?: bigint[];
}) {
  const botPermissions = new PermissionsBitField(input.botPermissions ?? PermissionsBitField.All);
  const overwrites = new Collection(
    (input.memberViewerIds ?? []).map((id) => [
      id,
      { id, type: OverwriteType.Member, allow: new PermissionsBitField(PermissionFlagsBits.ViewChannel) },
    ]),
  );
  return {
    id: input.id,
    type: input.type,
    guildId: input.guildId ?? GUILD_ID,
    permissionOverwrites: { cache: overwrites },
    permissionsFor: vi.fn((target: { id: string }) => {
      if (target.id === BOT_ID) return botPermissions;
      // A member can view the channel through any role it holds, or a member overwrite.
      const roles = (target as any).roles?.cache;
      if (roles) {
        const sees =
          (input.memberViewerIds ?? []).includes(target.id) ||
          (input.viewerRoleIds ?? []).some((roleId) => roles.has(roleId));
        return new PermissionsBitField(sees ? PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory : 0n);
      }
      return new PermissionsBitField(
        input.viewerRoleIds?.includes(target.id) ? PermissionFlagsBits.ViewChannel : 0n,
      );
    }),
    isTextBased: () => true,
    messages: {
      fetch: vi.fn(),
      delete: vi.fn(),
    },
    send: vi.fn(),
  };
}

/** Purpose: build the bot's own member with every server permission. */
function botMembers() {
  const me = { id: BOT_ID, permissions: new PermissionsBitField(PermissionsBitField.All) };
  return { me, fetchMe: vi.fn(async () => me) } as any;
}

/** Purpose: apply Prisma-style updates, including numeric increments. */
function assign(row: any, data: any): void {
  for (const [key, value] of Object.entries<any>(data)) {
    row[key] = value && typeof value === "object" && "increment" in value ? row[key] + value.increment : value;
  }
}

/** Purpose: build a fake guild with a restricted transcript channel, a category and a panel channel. */
export function fakeGuild(overrides: Record<string, ReturnType<typeof fakeChannel>> = {}) {
  const roles = new Collection<string, Role>(
    [
      role(GUILD_ID, "@everyone"),
      role(STAFF_ROLE_ID, "Staff"),
      role(OTHER_ROLE_ID, "Members"),
      role(ADMIN_ROLE_ID, "Admins", {
        permissions: new PermissionsBitField(PermissionFlagsBits.Administrator),
      }),
      role(BOT_ROLE_ID, "Dusk", { managed: true, tags: { botId: BOT_ID } }),
    ].map((entry) => [entry.id, entry]),
  );
  const channels: Record<string, ReturnType<typeof fakeChannel>> = {
    [TRANSCRIPT_ID]: fakeChannel({
      id: TRANSCRIPT_ID,
      type: ChannelType.GuildText,
      viewerRoleIds: [STAFF_ROLE_ID, ADMIN_ROLE_ID, BOT_ROLE_ID],
      memberViewerIds: [BOT_ID],
    }),
    [CATEGORY_ID]: fakeChannel({ id: CATEGORY_ID, type: ChannelType.GuildCategory }),
    [PANEL_CHANNEL_ID]: fakeChannel({ id: PANEL_CHANNEL_ID, type: ChannelType.GuildText }),
    ...overrides,
  };
  return {
    id: GUILD_ID,
    client: {
      user: { id: BOT_ID },
      options: { intents: new IntentsBitField([GatewayIntentBits.MessageContent]) },
    },
    members: botMembers(),
    roles: { fetch: vi.fn(async () => roles), cache: roles },
    channels: {
      fetch: vi.fn(async (id: string) => channels[id] ?? null),
    },
    channelMap: channels,
  } as any;
}

let tablesRef: { recruitment: any[] } | null = null;

/** Purpose: match the subset of Prisma filters the ticket services use. */
function matches(row: any, where: any, related: (row: any) => any[] = () => []): boolean {
  return Object.entries(where ?? {}).every(([key, expected]: [string, any]) => {
    if (key === "OR") return (expected as any[]).some((branch) => matches(row, branch, related));
    if (key === "AND") return (expected as any[]).every((branch) => matches(row, branch, related));
    if (["guildId_key", "guildId_trigger", "ticketId_playerTag"].includes(key)) return matches(row, expected);
    if (key === "recruitment") {
      const found = tablesRef?.recruitment.find((entry: any) => entry.ticketId === row.id);
      return Boolean(found) && matches(found, expected.is);
    }
    if (key === "ticket") {
      const found = tablesRef?.ticket.find((entry: any) => entry.id === row.ticketId);
      return Boolean(found) && matches(found, expected.is);
    }
    if (key === "players") return related(row).some((player) => matches(player, expected.some));
    // Compared by value, as the database does.
    if (expected instanceof Date) return row[key] instanceof Date && row[key].getTime() === expected.getTime();
    if (expected && typeof expected === "object") {
      if ("in" in expected) return (expected.in as any[]).includes(row[key]);
      if ("not" in expected) return row[key] !== expected.not;
      if ("hasSome" in expected) return (row[key] ?? []).some((value: string) => (expected.hasSome as string[]).includes(value));
      if ("gt" in expected) return row[key] != null && row[key] > expected.gt;
      if ("lt" in expected) return row[key] !== null && row[key] < expected.lt;
      if ("lte" in expected) return row[key] !== null && row[key] <= expected.lte;
      if ("contains" in expected) {
        // As in PostgreSQL, unescaped `%` and `_` are wildcards.
        const pattern = expected.contains.replace(/\\(.)|(%)|(_)|([.*+?^${}()|[\]\\])/g, (_m: string, escaped: string, any: string, one: string, special: string) =>
          escaped ? escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : any ? ".*" : one ? "." : `\\${special}`,
        );
        return new RegExp(pattern, "i").test(String(row[key] ?? ""));
      }
    }
    return row[key] === expected;
  });
}

/** Purpose: provide an in-memory stand-in for the ticket tables, with serialized transactions. */
export function fakeTicketDb() {
  const tables = {
    config: [] as any[],
    panel: [] as any[],
    type: [] as any[],
    embed: [] as any[],
    ticket: [] as any[],
    command: [] as any[],
    player: [] as any[],
    playerCurrent: [] as any[],
    playerLink: [] as any[],
    catalog: [] as any[],
    recruitment: [] as any[],
    recruitmentAccount: [] as any[],
    recruitmentWelcome: [] as any[],
  };
  tablesRef = tables;
  const playersOf = (ticket: any) => tables.player.filter((player) => player.ticketId === ticket.id);
  let sequence = 0;
  const model = (rows: any[], defaults: () => any, ...constraints: string[][]) => {
    const insert = (data: any) => {
      const violated = constraints.some((keys) =>
        rows.some((row) => keys.every((key) => data[key] != null && row[key] === data[key])),
      );
      if (violated) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      const row = { id: `row${++sequence}`, createdAt: new Date(sequence), updatedAt: new Date(sequence), ...defaults(), ...data };
      rows.push(row);
      return { ...row };
    };
    const withIncludes = (row: any, include: any) => ({
      ...row,
      ...(include?.panel ? { panel: tables.panel.find((p) => p.id === row.panelId) ?? null } : {}),
      ...(include?.players ? { players: playersOf(row) } : {}),
    });
    const find = async ({ where, include }: any) => {
      const row = rows.find((candidate) => matches(candidate, where, playersOf));
      return row ? withIncludes(row, include) : null;
    };
    return {
      findUnique: vi.fn(find),
      findFirst: vi.fn(async ({ where, orderBy }: any) => {
        const found = rows.filter((row) => matches(row, where));
        if (orderBy?.number === "desc") found.sort((a, b) => b.number - a.number);
        return found[0] ? { ...found[0] } : null;
      }),
      findMany: vi.fn(async ({ where, include, orderBy, take }: any) =>
        rows
          .filter((row) => matches(row, where, playersOf))
          .sort((a, b) =>
            orderBy?.number === "desc"
              ? b.number - a.number
              : (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
                (a.position ?? 0) - (b.position ?? 0) ||
                a.createdAt - b.createdAt,
          )
          .slice(0, take)
          .map((row) => withIncludes(row, include)),
      ),
      count: vi.fn(async ({ where }: any) => rows.filter((row) => matches(row, where)).length),
      create: vi.fn(async ({ data }: any) => insert(data)),
      update: vi.fn(async ({ where, data }: any) => {
        const row = rows.find((candidate) => matches(candidate, where));
        if (!row) throw new Error("Record not found");
        assign(row, data);
        // Every write moves the version, as the database's @updatedAt does.
        row.updatedAt = new Date(1e12 + ++sequence);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const found = rows.filter((row) => matches(row, where));
        found.forEach((row) => {
          assign(row, data);
          row.updatedAt = new Date(1e12 + ++sequence);
        });
        return { count: found.length };
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        const kept = rows.filter((row) => !matches(row, where));
        const count = rows.length - kept.length;
        rows.splice(0, rows.length, ...kept);
        return { count };
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const row = rows.find((candidate) => matches(candidate, where));
        if (!row) return insert(create);
        Object.assign(row, update);
        return { ...row };
      }),
    };
  };
  let queue: Promise<unknown> = Promise.resolve();
  const db: any = {
    tables,
    ticketGuildConfig: model(tables.config, () => ({ nextNumber: 1, defaultEmbedColor: null })),
    ticketCommand: model(tables.command, () => ({}), ["guildId", "trigger"]),
    ticketEmbed: model(tables.embed, () => ({ colorHex: null, title: null, description: null, imageUrl: null, thumbnailUrl: null })),
    ticketPlayer: model(tables.player, () => ({})),
    playerCurrent: model(tables.playerCurrent, () => ({})),
    playerLink: model(tables.playerLink, () => ({})),
    fwaPlayerCatalog: model(tables.catalog, () => ({})),
    ticketRecruitment: model(
      tables.recruitment,
      () => ({
        readyAt: null,
        reviewChannelId: null,
        reviewMessageId: null,
        reviewRequestedAt: null,
        reviewNotifiedAt: null,
        reviewDirtyAt: null,
        checklistDirtyAt: null,
        settledAt: null,
        uploadToken: null,
        uploadStartedAt: null,
        preferredType: null,
        familyFriendlyRequired: null,
        preferencesUpdatedAt: null,
      }),
      ["ticketId"],
    ),
    ticketRecruitmentWelcome: model(
      tables.recruitmentWelcome,
      () => ({ clanId: 1, clanTag: "#2QG2C08UP", abbreviation: "RR", messageId: "m1", actorDiscordUserId: "staff", sentAt: new Date() }),
      ["messageId"],
    ),
    ticketRecruitmentAccount: model(
      tables.recruitmentAccount,
      () => ({
        playerName: null,
        claimedWeight: null,
        weightRevision: 0,
        weightStatus: "NONE",
        weightReasons: [],
        weightNote: null,
        weightDecidedByUserId: null,
        weightDecidedAt: null,
        baseRevision: 0,
        baseStatus: "NONE",
        baseReasons: [],
        baseNote: null,
        baseDecidedByUserId: null,
        baseDecidedAt: null,
        baseEvidenceChannelId: null,
        baseEvidenceMessageId: null,
      }),
      ["ticketId", "playerTag"],
    ),
    ticketPanel: model(
      tables.panel,
      () => ({
        imageUrl: null,
        messageId: null,
        messageChannelId: null,
        publishedAt: null,
        publishClaimToken: null,
        publishClaimedAt: null,
        pendingSendAt: null,
        pendingSendChannelId: null,
      }),
      ["guildId", "key"],
    ),
    ticketType: model(
      tables.type,
      () => ({
        panelId: null,
        description: null,
        emoji: null,
        sortOrder: 0,
        enabled: false,
        nameTemplate: "{number}-{type}-{username}",
        mentionRoleIds: [],
        mentionOpener: true,
        mentionHere: false,
        openingTitle: null,
        openingBody: null,
        openingImageUrl: null,
        claimEnabled: true,
        recruitmentEnabled: false,
      }),
      ["guildId", "key"],
    ),
    ticket: model(
      tables.ticket,
      () => ({
        status: "PROVISIONING",
        openKey: null,
        channelId: null,
        openingMessageId: null,
        channelRequestedAt: null,
        openingRequestedAt: null,
        claimedByUserId: null,
        claimedAt: null,
        workClaimToken: null,
        workClaimedAt: null,
        attemptCount: 0,
        lastErrorCode: null,
        closeAt: null,
        closeNoticeMessageId: null,
        closeBlockedNoticeAt: null,
        closeRequestedByUserId: null,
        softClosedAt: null,
        softClosedByUserId: null,
        softAccessVerifiedAt: null,
        softCloseNoticeMessageId: null,
        reopenRequestedAt: null,
        reopenRequestedByUserId: null,
        controlsRestorePendingAt: null,
        closedByUserId: null,
        closedAt: null,
        transcriptChannelId: null,
        transcriptMessageId: null,
      }),
      ["openKey"],
      ["guildId", "number"],
    ),
    $transaction: vi.fn((work: (tx: any) => Promise<unknown>) => {
      const run = queue.then(async () => {
        const saved = Object.values(tables).map((rows) => rows.map((row) => ({ row, copy: { ...row } })));
        try {
          return await work(db);
        } catch (error) {
          // Restore each row in place, so references held by callers stay valid after a rollback.
          Object.values(tables).forEach((rows, index) =>
            rows.splice(
              0,
              rows.length,
              ...saved[index]!.map(({ row, copy }) => {
                Object.keys(row).forEach((key) => delete row[key]);
                return Object.assign(row, copy);
              }),
            ),
          );
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    }),
  };
  return db;
}

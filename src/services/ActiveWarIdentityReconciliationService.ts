import type { Prisma } from "@prisma/client";
import { compareActiveWarIdentities } from "./MatchTypeResolutionService";
import { parseCocApiTime } from "../utils/cocTime";
import { prisma } from "../prisma";

export type ActiveWarIdentityPatch = {
  state: "preparation" | "inWar";
  prepStartTime: Date;
  startTime: Date;
  endTime: Date | null;
  opponentTag: string;
  opponentName: string;
  clanName: string;
  warId: number | null;
  updatedAt: Date;
};

export type ActiveWarIdentityPatchResult = {
  patch: ActiveWarIdentityPatch;
  sameWar: boolean;
};

export type ActiveWarIdentityLiveWarInput = {
  state?: string | null;
  startTime?: string | Date | null;
  preparationStartTime?: string | Date | null;
  endTime?: string | Date | null;
  opponent?: {
    tag?: string | null;
    name?: string | null;
  } | null;
  clan?: {
    name?: string | null;
  } | null;
  warId?: string | number | null;
};

export type ActiveWarIdentityCurrentWarInput = {
  warId?: string | number | null;
  startTime?: Date | null;
  opponentTag?: string | null;
  state?: string | null;
  prepStartTime?: Date | null;
  endTime?: Date | null;
  opponentName?: string | null;
  clanName?: string | null;
  channelId?: string | null;
  notify?: boolean | null;
  pingRole?: boolean | null;
  notifyRole?: string | null;
  matchType?: string | null;
  inferredMatchType?: boolean | null;
  outcome?: string | null;
  fwaPoints?: number | null;
  opponentFwaPoints?: number | null;
  warStartFwaPoints?: number | null;
};

export type ResolveActiveWarIdentityPatchInput = {
  guildId: string;
  clanTag: string;
  liveWar: ActiveWarIdentityLiveWarInput | null | undefined;
  currentWar?: ActiveWarIdentityCurrentWarInput | null;
};

function normalizeTag(input: string | null | undefined): string | null {
  const normalized = String(input ?? "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  return normalized ? normalized : null;
}

function sanitizeClanName(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.length > 80) return null;
  if (/Clan Tag|Point Balance|Sync #|Winner|War State/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseLiveDate(input: string | Date | null | undefined): Date | null {
  if (input instanceof Date) {
    return Number.isFinite(input.getTime()) ? input : null;
  }
  const parsed = parseCocApiTime(typeof input === "string" ? input : null);
  return parsed !== null ? new Date(parsed) : null;
}

/** Purpose: reconcile live active-war identity with the current persisted row without changing ownership. */
export function resolveActiveWarIdentityPatch(
  input: ResolveActiveWarIdentityPatchInput,
): ActiveWarIdentityPatchResult | null {
  const warStateRaw = String(input.liveWar?.state ?? "").trim().toLowerCase();
  const warState =
    warStateRaw === "preparation" || warStateRaw === "inwar"
      ? (warStateRaw === "inwar" ? "inWar" : "preparation")
      : null;
  if (!warState) return null;

  const liveStartTime = parseLiveDate(input.liveWar?.startTime ?? null);
  const liveOpponentTag = normalizeTag(input.liveWar?.opponent?.tag ?? null);
  const liveOpponentName = sanitizeClanName(input.liveWar?.opponent?.name ?? null);
  const liveClanName = sanitizeClanName(input.liveWar?.clan?.name ?? null);
  if (!liveStartTime || !liveOpponentTag || !liveOpponentName || !liveClanName) {
    return null;
  }

  const parsedPrepStartTime = parseLiveDate(
    input.liveWar?.preparationStartTime ?? null,
  );
  const parsedEndTime = parseLiveDate(input.liveWar?.endTime ?? null);
  const prepStartTime =
    parsedPrepStartTime ?? new Date(liveStartTime.getTime() - 24 * 60 * 60 * 1000);
  const persistedEndTime = parseLiveDate(input.currentWar?.endTime ?? null);

  const currentWarId =
    input.currentWar?.warId !== null &&
    input.currentWar?.warId !== undefined &&
    Number.isFinite(Number(input.currentWar.warId))
      ? Math.trunc(Number(input.currentWar.warId))
      : null;
  const comparison = compareActiveWarIdentities({
    persisted: {
      warId: currentWarId,
      warStartTime: input.currentWar?.startTime ?? null,
      opponentTag: input.currentWar?.opponentTag ?? null,
    },
    active: {
      warStartTime: liveStartTime,
      opponentTag: liveOpponentTag,
    },
  });
  // A scheduled duration is not an observed end-time authority. Preserve a
  // persisted end only for the exact same war; never carry it across identity
  // changes. Archival resolution corroborates direct observations separately.
  const endTime =
    parsedEndTime ?? (comparison.sameWar ? persistedEndTime : null);

  return {
    sameWar: comparison.sameWar,
    patch: {
      state: warState,
      prepStartTime,
      startTime: liveStartTime,
      endTime,
      opponentTag: liveOpponentTag,
      opponentName: liveOpponentName,
      clanName: liveClanName,
      warId: comparison.sameWar ? currentWarId : null,
      updatedAt: new Date(),
    },
  };
}

/** The war a CurrentWar row, a live lookup or a rendered view refers to. */
export type CurrentWarIdentity = { startTime: Date; opponentTag: string };

export function toCurrentWarIdentity(
  startTime: string | Date | null | undefined,
  opponentTag: string | null | undefined,
): CurrentWarIdentity | null {
  const parsedStartTime = parseLiveDate(startTime);
  const normalizedOpponentTag = normalizeTag(opponentTag);
  return parsedStartTime && normalizedOpponentTag
    ? { startTime: parsedStartTime, opponentTag: normalizedOpponentTag }
    : null;
}

/** Purpose: compact war identity carried by a view and its action buttons. */
export function encodeCurrentWarToken(
  war: CurrentWarIdentity | null,
): string | null {
  return war
    ? `${Math.floor(war.startTime.getTime() / 1000).toString(36)}-${war.opponentTag}`
    : null;
}

/**
 * Purpose: tell whether a persisted CurrentWar row has not yet been moved to the
 * live war.
 */
export function isCurrentWarRowBehindLiveWar(
  row: { startTime?: Date | null; opponentTag?: string | null } | null | undefined,
  liveWar: ActiveWarIdentityLiveWarInput | null | undefined,
): boolean {
  if (!row) return false;
  const state = String(liveWar?.state ?? "").trim().toLowerCase();
  if (state !== "preparation" && state !== "inwar") return false;
  const live = toCurrentWarIdentity(liveWar?.startTime, liveWar?.opponent?.tag);
  if (!live) return false;
  return !compareActiveWarIdentities({
    persisted: {
      warStartTime: row.startTime ?? null,
      opponentTag: row.opponentTag ?? null,
    },
    active: { warStartTime: live.startTime, opponentTag: live.opponentTag },
  }).sameWar;
}

type CurrentWarWriter = Pick<Prisma.TransactionClient, "currentWar">;

/** Purpose: seed a missing row; a row created concurrently is left untouched. */
export async function createCurrentWarRowIfMissing(
  data: Prisma.CurrentWarCreateManyInput,
  db: CurrentWarWriter = prisma,
): Promise<void> {
  await db.currentWar.createMany({ data: [data], skipDuplicates: true });
}

/**
 * Purpose: save match state only onto the row that still holds `war`. The identity
 * condition is part of the update itself, so a concurrent rollover cannot receive
 * another war's values. Returns false when nothing was saved.
 */
export async function saveCurrentWarMatchState(input: {
  war: CurrentWarIdentity;
  create: Prisma.CurrentWarCreateManyInput;
  update: Prisma.CurrentWarUpdateManyMutationInput;
  db?: CurrentWarWriter;
}): Promise<boolean> {
  const db = input.db ?? prisma;
  await createCurrentWarRowIfMissing(
    {
      opponentTag: `#${input.war.opponentTag}`,
      ...input.create,
      startTime: input.war.startTime,
    },
    db,
  );
  const result = await db.currentWar.updateMany({
    where: {
      guildId: input.create.guildId,
      clanTag: input.create.clanTag,
      startTime: input.war.startTime,
      opponentTag: {
        in: [input.war.opponentTag, `#${input.war.opponentTag}`],
      },
    },
    data: input.update,
  });
  return result.count > 0;
}

/**
 * Project a live active-war identity over CurrentWar before resolving match state.
 * Only a missing row is created here: the war event poller owns every identity and
 * lifecycle change of an existing row, so the old war is archived first.
 */
export async function reconcileActiveWarIdentity(input: {
  guildId: string;
  clanTag: string;
  liveWar: ActiveWarIdentityLiveWarInput | null | undefined;
  currentWar?: ActiveWarIdentityCurrentWarInput | null;
}): Promise<{
  identity: ActiveWarIdentityPatchResult | null;
  currentWar: (ActiveWarIdentityCurrentWarInput & { clanTag: string }) | null;
  persisted: boolean;
}> {
  const identity = resolveActiveWarIdentityPatch(input);
  const currentWar = input.currentWar ?? null;
  if (!identity) {
    return {
      identity: null,
      currentWar: currentWar
        ? { ...currentWar, clanTag: `#${normalizeTag(input.clanTag) ?? input.clanTag}` }
        : null,
      persisted: false,
    };
  }

  const matchType = (identity.sameWar ? (currentWar?.matchType ?? null) : null) as any;
  const inferredMatchType = identity.sameWar ? (currentWar?.inferredMatchType ?? true) : true;
  const outcome = identity.sameWar ? (currentWar?.outcome ?? null) : null;
  const fwaPoints = identity.sameWar ? (currentWar?.fwaPoints ?? null) : null;
  const opponentFwaPoints = identity.sameWar
    ? (currentWar?.opponentFwaPoints ?? null)
    : null;
  const warStartFwaPoints = identity.sameWar
    ? (currentWar?.warStartFwaPoints ?? null)
    : null;
  const reconciledCurrentWar = {
    ...(currentWar ?? {}),
    clanTag: `#${normalizeTag(input.clanTag) ?? input.clanTag}`,
    state: identity.patch.state,
    prepStartTime: identity.patch.prepStartTime,
    startTime: identity.patch.startTime,
    endTime: identity.patch.endTime,
    opponentTag: identity.patch.opponentTag,
    opponentName: identity.patch.opponentName,
    clanName: identity.patch.clanName,
    warId: identity.patch.warId,
    matchType,
    inferredMatchType,
    outcome,
    fwaPoints,
    opponentFwaPoints,
    warStartFwaPoints,
    // A sync number belongs to the war it was resolved for.
    ...(identity.sameWar ? {} : { syncNumber: null, syncNum: null }),
  };
  const projection = {
    identity,
    currentWar: reconciledCurrentWar,
    persisted: false,
  };
  if (currentWar) {
    if (!identity.sameWar) {
      console.info(
        `[fwa-match-identity] action=awaiting_poller guild=${input.guildId} clan=#${normalizeTag(input.clanTag) ?? input.clanTag} warStart=${identity.patch.startTime.toISOString()} opponent=#${identity.patch.opponentTag} source=live_coc`,
      );
    }
    return projection;
  }
  try {
    await createCurrentWarRowIfMissing({
      guildId: input.guildId,
      clanTag: `#${normalizeTag(input.clanTag) ?? input.clanTag}`,
      channelId: "",
      notify: false,
      notifyRole: null,
      state: identity.patch.state,
      prepStartTime: identity.patch.prepStartTime,
      startTime: identity.patch.startTime,
      endTime: identity.patch.endTime,
      opponentTag: identity.patch.opponentTag,
      opponentName: identity.patch.opponentName,
      clanName: identity.patch.clanName,
      warId: identity.patch.warId,
      matchType,
      inferredMatchType,
      outcome,
    });
    const persisted = await prisma.currentWar.findUnique({
      where: {
        clanTag_guildId: {
          guildId: input.guildId,
          clanTag: `#${normalizeTag(input.clanTag) ?? input.clanTag}`,
        },
      },
    });
    if (
      persisted &&
      isCurrentWarRowBehindLiveWar(persisted, input.liveWar)
    ) {
      return projection;
    }
    return {
      identity,
      currentWar: (persisted as any) ?? reconciledCurrentWar,
      persisted: true,
    };
  } catch (err) {
    console.error(
      `[fwa-match-identity] action=reconcile_persist_failed guild=${input.guildId} clan=#${normalizeTag(input.clanTag) ?? input.clanTag} source=live_coc error=${String(err instanceof Error ? err.message : err)}`,
    );
    throw err;
  }
}

export const resolveActiveWarIdentityPatchForTest =
  resolveActiveWarIdentityPatch;

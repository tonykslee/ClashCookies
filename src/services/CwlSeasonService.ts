import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { parseCwlClanTagsInput } from "./CwlRegistryService";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { resolveRosterCurrentWeightRecords } from "./RosterWeightService";
import { normalizeSyncTimeZone } from "./syncTimeZone";
import {
  BLANK_PRESET,
  classifyWarLeague,
  clanRules,
  DEFAULT_SEASON_SETTINGS,
  DEFAULT_SEED_TARGET,
  defaultTargetSeason,
  evaluateSeedPool,
  EXPECTED_NEW_SEEDS,
  LEAGUE_KEY_LABELS,
  leagueKeyFromRosterTitle,
  nextSeason,
  planRosters,
  presetKey,
  presetLabel,
  presetRules,
  proposedDecision,
  SEASON_CLAN_TYPES,
  SEASON_LEAGUE_KEYS,
  seasonOf,
  type PlannedRoster,
  type RosterPreset,
  type ClanOverrides,
  type ClanRoles,
  type SeasonClan,
  type SeasonClanType,
  type SeasonDecision,
  type SeasonLeague,
  type SeasonLeagueKey,
  type SeasonPresets,
  type SeasonSettings,
  type SeedPoolLine,
  type SeedTarget,
} from "./CwlSeasonPlan";
import {
  applySettings,
  assertRuleBounds,
  CwlSeasonError,
  parseRules,
  ruleConflicts,
  type RulesInput,
  type SettingsInput,
} from "./CwlSeasonEdits";
import {
  describePublication,
  isPublishing,
  loadSeasonRosters,
  publishKey,
  publishSeason,
  readProgress,
  type DraftRow,
  type Publication,
  type PublishInput,
  type PublishPorts,
  type PublishResult,
} from "./CwlSeasonPublish";

export type { Publication, PublishInput, PublishProgressUpdate, PublishResult } from "./CwlSeasonPublish";

/** Upper bound on new seed tags in one draft; five are expected. */
const MAX_NEW_SEEDS = 25;

/** Live clan facts from the Clash API. A rejection or null means the clan could not be read. */
export type LoadSeasonClan = (clanTag: string) => Promise<{ name: string | null; leagueName: string | null } | null>;

export type SeasonClanView = SeasonClan & {
  league: SeasonLeague;
  proposed: SeasonDecision;
  /** Publishing made this clan's roster, so its choices are fixed. */
  started: boolean;
  /** The explicit choice, otherwise the proposal. */
  effectiveDecision: SeasonDecision;
  /** This clan's preset, own roles and override together; the season still fills in blank timing. */
  rules: RosterPreset;
};

export type SeasonDraftView = {
  draftId: string;
  season: string;
  state: string;
  /** The months that may be drafted now: the current and the next one. */
  selectableSeasons: string[];
  settings: SeasonSettings;
  presets: SeasonPresets;
  clans: SeasonClanView[];
  rosters: PlannedRoster[];
  warnings: string[];
};

export type SeasonPreview = SeasonDraftView & { pool: SeedPoolLine[]; publication: Publication };

export type SeasonDraftChange =
  | { kind: "setNewSeeds"; normal: string; lazy: string }
  | { kind: "setSeedTarget"; clanTag: string; target: SeedTarget }
  | { kind: "setClanType"; clanTag: string; clanType: SeasonClanType }
  | { kind: "setDecision"; clanTag: string; decision: SeasonDecision }
  | { kind: "setRules"; scope: SeasonRulesScope; rules: RulesInput }
  | { kind: "setPresetSource"; clanTag: string; source: { league: SeasonLeagueKey; clanType: SeasonClanType } | null }
  | { kind: "clearOverrides"; clanTag: string }
  | { kind: "setSettings"; values: SettingsInput }
  /** Of the earlier rosters shown, the ones publishing must leave open. */
  | { kind: "setKeptOpen"; shown: string[]; kept: string[] };

/** A preset changes every clan using it; a clan scope changes one clan. */
export type SeasonRulesScope =
  | { kind: "preset"; league: SeasonLeagueKey; clanType: SeasonClanType }
  | { kind: "clan"; clanTag: string };

type NewSeedsChange = Extract<SeasonDraftChange, { kind: "setNewSeeds" }>;
type SavedChange = Exclude<SeasonDraftChange, NewSeedsChange>;

export { CwlSeasonError };

type DraftWithClans = DraftRow;

export class CwlSeasonService {
  /** Purpose: keep the Clash API and the clock injectable. */
  constructor(
    private readonly ports: { loadClan: LoadSeasonClan; now?: () => Date; afterStep?: PublishPorts["afterStep"] },
  ) {}

  /** Purpose: create or resume one month's draft and bring its clan list and live leagues up to date. */
  async open(input: { guildId: string; userId: string; season?: string }): Promise<SeasonDraftView> {
    const now = this.now();
    const season = input.season ?? (await this.defaultSeason(input.guildId, now));
    this.assertSelectable(season, now);
    let draft = await loadDraft({ guildId_season: { guildId: input.guildId, season } });
    draft ??= await createDraft(input.guildId, season, input.userId, now);
    if (!isPublishing(draft, now)) {
      await reconcileClanList(draft, now);
      await inheritClanRoles(draft);
      await this.refreshLiveClans(draft);
    }
    return this.view({ guildId: input.guildId, draftId: draft.id });
  }

  /** Purpose: record one organiser choice; rosters already published are not changed by it. */
  async apply(input: {
    guildId: string;
    draftId: string;
    userId: string;
    change: SeasonDraftChange;
  }): Promise<{ view: SeasonDraftView; notices: string[] }> {
    const draft = await requireDraft(input.guildId, input.draftId);
    assertNotPublishing(draft, this.now());
    this.assertSelectable(draft.season, this.now());
    const notices =
      input.change.kind === "setNewSeeds"
        ? await this.setNewSeeds(draft, input.change)
        : await applySavedChange(input.guildId, input.draftId, input.change, this.now());
    await prisma.cwlSeasonDraft.update({ where: { id: draft.id }, data: { updatedByDiscordUserId: input.userId } });
    return { view: await this.view(input), notices };
  }

  /** Purpose: read the saved draft and its planned rosters without calling the Clash API. */
  async view(input: { guildId: string; draftId: string }): Promise<SeasonDraftView> {
    const draft = await requireDraft(input.guildId, input.draftId);
    const settings = readSettings(draft.settings);
    const presets = draft.presets as unknown as SeasonPresets;
    const existing = await loadSeasonRosters(draft.guildId, draft.season);
    const keys = new Set(existing.map((roster) => roster.seasonPublishKey));
    const clans = draft.clans
      .map(toClanView)
      .map((clan) => ({
        ...clan,
        started: keys.has(publishKey(draft.guildId, draft.season, clan.tag)),
        rules: clanRules(presets, settings, clan),
      }))
      .sort(compareClans);
    const rosters = planRosters({ season: draft.season, settings, presets, clans, existing });
    const current = seasonOf(this.now());
    return {
      draftId: draft.id,
      season: draft.season,
      state: draft.state,
      selectableSeasons: [current, nextSeason(current)],
      settings,
      presets,
      clans,
      rosters,
      warnings: buildWarnings(settings, presets, clans, rosters),
    };
  }

  /**
   * Purpose: the planned rosters, what confirming would do, and how many distinct linked accounts could qualify
   * the seeds. `showsPool` lets a caller skip reading every linked account when the pool will not be shown.
   */
  async preview(input: {
    guildId: string;
    draftId: string;
    showsPool?: (view: SeasonDraftView) => boolean;
  }): Promise<SeasonPreview> {
    const view = await this.view(input);
    const publication = await describePublication(await this.publishPlan(input, view), this.now());
    if (input.showsPool && !input.showsPool(view)) return { ...view, pool: [], publication };
    const seedTargets = view.rosters.flatMap((roster) => (roster.isNewSeed ? [roster.league as SeedTarget] : []));
    const pool = evaluateSeedPool({
      settings: view.settings,
      seedTargets,
      weights: seedTargets.length > 0 ? await loadLinkedAccountWeights(input.guildId) : [],
    });
    return { ...view, pool, publication };
  }

  /**
   * Purpose: publish what the preview showed: registry rows, rosters and posts for the target month, then close
   * earlier rosters. Repeating it only completes what is missing.
   */
  async publish(input: PublishInput): Promise<PublishResult> {
    const draft = await requireDraft(input.guildId, input.draftId);
    this.assertSelectable(draft.season, this.now());
    return publishSeason(input, { now: () => this.now(), afterStep: this.ports.afterStep }, async () =>
      this.publishPlan(input, await this.view(input)),
    );
  }

  private async publishPlan(input: { guildId: string; draftId: string }, view: SeasonDraftView) {
    const draft = await requireDraft(input.guildId, input.draftId);
    const retired = view.clans.filter((clan) => clan.effectiveDecision === "RETIRE").map((clan) => clan.tag);
    return {
      draft,
      rosters: view.rosters,
      retired: new Set(retired),
      channelId: view.settings.channelId ?? draft.publishChannelId,
    };
  }

  private now(): Date {
    return this.ports.now?.() ?? new Date();
  }

  /** Purpose: apply the latest saved closing time, or the default one, to pick the target month. */
  private async defaultSeason(guildId: string, now: Date): Promise<string> {
    const latest = await prisma.cwlSeasonDraft.findFirst({
      where: { guildId, season: { lte: seasonOf(now) } },
      orderBy: { season: "desc" },
      select: { settings: true },
    });
    return defaultTargetSeason(now, readSettings(latest?.settings));
  }

  private assertSelectable(season: string, now: Date): void {
    const current = seasonOf(now);
    if (season !== current && season !== nextSeason(current)) {
      throw new CwlSeasonError("Only the current or next month can be drafted. Run `/roster season` again.");
    }
  }

  /** Purpose: read one clan, treating any failure as unreadable. */
  private async readClan(clanTag: string): Promise<{ name: string | null; leagueName: string | null }> {
    try {
      const clan = await this.ports.loadClan(clanTag);
      return { name: clan?.name?.trim() || null, leagueName: clan?.leagueName?.trim() || null };
    } catch (error) {
      console.warn(`[cwl-season] stage=clan_read_failed tag=${clanTag} error=${formatError(error)}`);
      return { name: null, leagueName: null };
    }
  }

  /** Purpose: store live names and leagues; a failed read keeps what this draft already read. */
  private async refreshLiveClans(draft: DraftWithClans): Promise<void> {
    const rows = await prisma.cwlSeasonDraftClan.findMany({ where: { draftId: draft.id, rosterId: null } });
    await Promise.all(
      rows.map(async (row) => {
        const live = await this.readClan(row.clanTag);
        if (!live.name && !live.leagueName) return;
        await prisma.cwlSeasonDraftClan.updateMany({
          where: { id: row.id },
          data: { name: live.name ?? row.name, leagueName: live.leagueName ?? row.leagueName },
        });
      }),
    );
  }

  /** Purpose: replace the draft's new seed tags; a tag no longer entered stops being a seed. */
  private async setNewSeeds(draft: DraftWithClans, input: { normal: string; lazy: string }): Promise<string[]> {
    const normal = parseCwlClanTagsInput(input.normal);
    const lazy = parseCwlClanTagsInput(input.lazy);
    const wanted = new Map<string, SeasonClanType>();
    for (const tag of lazy.validTags) wanted.set(tag, "LAZY");
    for (const tag of normal.validTags) wanted.set(tag, "NORMAL");
    if (wanted.size > MAX_NEW_SEEDS) throw new CwlSeasonError(`Enter at most ${MAX_NEW_SEEDS} new seed tags.`);

    const notices: string[] = [];
    const invalid = [...normal.invalidTags, ...lazy.invalidTags];
    if (invalid.length > 0) notices.push(`Ignored invalid tags: ${invalid.join(", ").slice(0, 200)}`);
    const both = lazy.validTags.filter((tag) => normal.validTags.includes(tag));
    if (both.length > 0) notices.push(`Entered as both, kept as normal: ${both.join(", ")}`);

    const existing = new Map(draft.clans.map((row) => [row.clanTag, row]));
    const listed = await listedBefore(draft.season);
    const live = new Map(
      await Promise.all(
        [...wanted.keys()].map(async (tag) => [tag, await this.readClan(tag)] as const),
      ),
    );
    const started = await startedClanTags(draft);
    await prisma.$transaction(async (tx) => {
      await lockDraft(tx, draft.guildId, draft.id, this.now());
      const before = await effectiveConflicts(tx, draft.id);
      for (const row of draft.clans) {
        if (!row.isNewSeed || wanted.has(row.clanTag)) continue;
        if (started.has(row.clanTag)) {
          notices.push(`${row.clanTag} is already published and stays.`);
          continue;
        }
        if (listed.has(row.clanTag)) {
          await tx.cwlSeasonDraftClan.update({ where: { id: row.id }, data: { isNewSeed: false, seedTarget: null } });
        } else {
          await tx.cwlSeasonDraftClan.delete({ where: { id: row.id } });
          // Publishing wrote this row and can no longer reach it once the draft row is gone.
          if (readProgress(row.publishProgress).registered) {
            await tx.cwlTrackedClan.deleteMany({ where: { season: draft.season, tag: row.clanTag } });
          }
        }
      }
      for (const [clanTag, clanType] of wanted) {
        const row = existing.get(clanTag);
        if (started.has(clanTag)) continue;
        if (row && !row.isNewSeed) notices.push(`${clanTag} was already listed and is now a new seed.`);
        const read = live.get(clanTag)!;
        const data = {
          clanType,
          isNewSeed: true,
          seedTarget: row?.seedTarget ?? DEFAULT_SEED_TARGET,
          decision: row?.isNewSeed ? row.decision : null,
          name: read.name ?? row?.name ?? null,
          leagueName: read.leagueName ?? row?.leagueName ?? null,
        };
        if (!data.name && !data.leagueName) notices.push(`${clanTag} could not be read; check the tag.`);
        await tx.cwlSeasonDraftClan.upsert({
          where: { draftId_clanTag: { draftId: draft.id, clanTag } },
          create: { draftId: draft.id, clanTag, ...data },
          // Not published yet, so the clan list is written again on the next publish.
          update: { ...data, publishProgress: Prisma.DbNull },
        });
      }
      await assertNoNewConflicts(tx, draft.id, before);
    });
    return notices;
  }
}

/** Purpose: stored settings, with defaults for anything an older draft did not hold. */
function readSettings(stored: unknown): SeasonSettings {
  return { ...DEFAULT_SEASON_SETTINGS, ...(stored as Partial<SeasonSettings> | undefined) };
}

/** Purpose: load one draft with its clan rows. */
function loadDraft(where: Prisma.CwlSeasonDraftWhereUniqueInput) {
  return prisma.cwlSeasonDraft.findUnique({ where, include: { clans: true } });
}

/** Purpose: load a draft by id only for the guild that owns it. */
async function requireDraft(guildId: string, draftId: string): Promise<DraftWithClans> {
  const draft = await loadDraft({ id: draftId });
  if (!draft || draft.guildId !== guildId) {
    throw new CwlSeasonError("This season draft was not found. Run `/roster season` again.");
  }
  return draft;
}

/** Purpose: the current CWL clan list, read without rolling over or writing the registry. */
async function loadSourceRegistry(now: Date) {
  const latest = await prisma.cwlTrackedClan.findFirst({
    where: { season: { lte: seasonOf(now) } },
    orderBy: { season: "desc" },
    select: { season: true },
  });
  if (!latest) return { season: null, clans: [] };
  const rows = await prisma.cwlTrackedClan.findMany({
    where: { season: latest.season },
    orderBy: [{ createdAt: "asc" }, { tag: "asc" }],
    select: { tag: true, name: true, leagueLabel: true },
  });
  return {
    season: latest.season,
    clans: rows.map((row) => ({ ...row, tag: normalizeClanTag(row.tag) || row.tag })),
  };
}

/**
 * Purpose: the clans listed before a month. The month's own list is left out, as publishing writes new seeds to it.
 */
async function listedBefore(season: string): Promise<Set<string>> {
  const latest = await prisma.cwlTrackedClan.findFirst({
    where: { season: { lt: season } },
    orderBy: { season: "desc" },
    select: { season: true },
  });
  if (!latest) return new Set();
  const rows = await prisma.cwlTrackedClan.findMany({ where: { season: latest.season }, select: { tag: true } });
  return new Set(rows.map((row) => normalizeClanTag(row.tag) || row.tag));
}

/** Purpose: start a draft from the latest earlier one, or from last month's roster settings. */
async function createDraft(guildId: string, season: string, userId: string, now: Date): Promise<DraftWithClans> {
  const earlier = await prisma.cwlSeasonDraft.findFirst({
    where: { guildId, season: { lt: season } },
    orderBy: { season: "desc" },
    include: { clans: true },
  });
  const source = await loadSourceRegistry(now);
  const derived = earlier ? null : await deriveFromRosters(guildId, source);
  const settings = readSettings(earlier?.settings ?? derived?.settings) as unknown as Prisma.InputJsonValue;
  const presets = (earlier?.presets ?? derived!.presets) as unknown as Prisma.InputJsonValue;
  const types = new Map(earlier?.clans.map((row) => [row.clanTag, row.clanType]));
  try {
    return await prisma.cwlSeasonDraft.create({
      data: {
        guildId,
        season,
        settings,
        presets,
        createdByDiscordUserId: userId,
        updatedByDiscordUserId: userId,
        clans: {
          create: source.clans.map((clan) => ({
            clanTag: clan.tag,
            name: clan.name,
            clanType: types.get(clan.tag) ?? "LAZY",
          })),
        },
      },
      include: { clans: true },
    });
  } catch (error) {
    // Another open created the same guild and month first.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    const draft = await loadDraft({ guildId_season: { guildId, season } });
    if (!draft) throw error;
    return draft;
  }
}

/** Purpose: the clans whose roster publishing already made. */
async function startedClanTags(draft: DraftWithClans): Promise<Set<string>> {
  const rosters = await loadSeasonRosters(draft.guildId, draft.season);
  const keys = new Set(rosters.map((roster) => roster.seasonPublishKey));
  return new Set(
    draft.clans.map((row) => row.clanTag).filter((tag) => keys.has(publishKey(draft.guildId, draft.season, tag))),
  );
}

function assertNotPublishing(draft: { publishLeaseExpiresAt: Date | null }, now: Date): void {
  if (isPublishing(draft, now)) throw new CwlSeasonError("This season is being published. Try again when it is done.");
}

/** Purpose: lock the draft row for one edit, refusing while a publisher holds it. */
async function lockDraft(
  tx: Prisma.TransactionClient,
  guildId: string,
  draftId: string,
  now: Date,
): Promise<DraftWithClans> {
  await tx.$queryRaw`SELECT "id" FROM "CwlSeasonDraft" WHERE "id" = ${draftId} FOR UPDATE`;
  const draft = await tx.cwlSeasonDraft.findUnique({ where: { id: draftId }, include: { clans: true } });
  if (!draft || draft.guildId !== guildId) {
    throw new CwlSeasonError("This season draft was not found. Run `/roster season` again.");
  }
  assertNotPublishing(draft, now);
  return draft;
}

/**
 * Purpose: match a resumed draft to the current clan list without touching the registry. Once publishing has
 * started, clans are only added.
 */
async function reconcileClanList(draft: DraftWithClans, now: Date): Promise<void> {
  const source = await loadSourceRegistry(now);
  if (!source.season) return;
  const listed = new Set(source.clans.map((clan) => clan.tag));
  const known = new Set(draft.clans.map((row) => row.clanTag));
  await prisma.cwlSeasonDraftClan.createMany({
    data: source.clans
      .filter((clan) => !known.has(clan.tag))
      .map((clan) => ({ draftId: draft.id, clanTag: clan.tag, name: clan.name })),
    skipDuplicates: true,
  });
  if (draft.state !== "DRAFT") return;
  await prisma.cwlSeasonDraftClan.deleteMany({
    where: { draftId: draft.id, isNewSeed: false, clanTag: { notIn: [...listed] } },
  });
}

/** Purpose: apply one change under a row lock, so two organisers cannot overwrite each other's edit. */
async function applySavedChange(
  guildId: string,
  draftId: string,
  change: SavedChange,
  now: Date,
): Promise<string[]> {
  await prisma.$transaction(async (tx) => {
    const draft = await lockDraft(tx, guildId, draftId, now);
    const scope = change.kind === "setRules" && change.scope.kind === "clan" ? change.scope : null;
    const clanTag = "clanTag" in change ? change.clanTag : scope?.clanTag;
    if (clanTag && (await startedClanTags(draft)).has(clanTag)) {
      throw new CwlSeasonError("That clan's roster is already published; change it with /roster edit.");
    }
    const before = await effectiveConflicts(tx, draftId);
    if (change.kind === "setRules") await setRules(tx, draft, change);
    else if (change.kind === "setSettings") {
      const settings = applySettings(readSettings(draft.settings), change.values);
      // A posted index may show the old thresholds until it is redrawn.
      await tx.cwlSeasonDraft.update({
        where: { id: draft.id },
        data: { settings: settings as unknown as Prisma.InputJsonValue, indexStale: Boolean(draft.indexRefs) },
      });
    } else if (change.kind === "setKeptOpen") {
      const others = draft.keepOpenRosterIds.filter((id) => !change.shown.includes(id));
      const kept = change.kept.filter((id) => change.shown.includes(id));
      await tx.cwlSeasonDraft.update({ where: { id: draft.id }, data: { keepOpenRosterIds: [...others, ...kept] } });
    } else await setClanChoice(tx, draft, change);
    await assertNoNewConflicts(tx, draftId, before);
  });
  return [];
}

/** Purpose: the contradicting limits in what each clan's roster would actually get. */
async function effectiveConflicts(tx: Prisma.TransactionClient, draftId: string): Promise<string[]> {
  const draft = await tx.cwlSeasonDraft.findUniqueOrThrow({ where: { id: draftId }, include: { clans: true } });
  const settings = readSettings(draft.settings);
  const presets = draft.presets as unknown as SeasonPresets;
  return draft.clans.flatMap((row) => {
    const clan = toClanView(row);
    return ruleConflicts(clanRules(presets, settings, clan)).map((conflict) => `${clan.name ?? clan.tag}: ${conflict}`);
  });
}

/**
 * Purpose: roll back a change that would leave some clan with contradicting limits. A conflict that was already
 * there, such as after a league change, does not block unrelated edits.
 */
async function assertNoNewConflicts(tx: Prisma.TransactionClient, draftId: string, before: string[]): Promise<void> {
  const conflict = (await effectiveConflicts(tx, draftId)).find((entry) => !before.includes(entry));
  if (conflict) throw new CwlSeasonError(conflict);
}

/**
 * Purpose: give each listed clan the roles it has of its own: those of its latest CWL roster where they differ
 * from what the earlier draft gave it, otherwise those the earlier draft held. A missing role follows the preset;
 * a stored null is the organiser's "no role". A clan that already has its own roles keeps them.
 */
async function inheritClanRoles(draft: DraftWithClans): Promise<void> {
  const missing = await prisma.cwlSeasonDraftClan.findMany({
    where: { draftId: draft.id, isNewSeed: false, clanRoles: { equals: Prisma.DbNull } },
    select: { id: true, clanTag: true },
  });
  if (missing.length === 0) return;
  const earlier = await prisma.cwlSeasonDraft.findFirst({
    where: { guildId: draft.guildId, season: { lt: draft.season } },
    orderBy: { season: "desc" },
    include: { clans: true },
  });
  const rosters = await prisma.roster.findMany({
    where: {
      guildId: draft.guildId,
      rosterType: "CWL",
      rosterCategory: "signup",
      clanTag: { in: missing.map((row) => row.clanTag) },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { clanTag: true, createdAt: true, rosterRoleId: true, requiredSignupRoleId: true, seasonPublishKey: true },
  });
  // Rosters this season published carry its own roles, so reopening it must not read them back.
  const ownKeys = new Set(draft.clans.map((row) => publishKey(draft.guildId, draft.season, row.clanTag)));
  const earlierRosters = rosters.filter((entry) => !ownKeys.has(entry.seasonPublishKey ?? ""));
  for (const row of missing) {
    const earlierRow = earlier?.clans.find((entry) => entry.clanTag === row.clanTag);
    const clanRoles: ClanRoles = { ...(earlierRow?.clanRoles as ClanRoles | null) };
    const roster = earlierRosters.find((entry) => entry.clanTag === row.clanTag);
    if (roster && (!earlierRow?.clanRoles || roster.createdAt > earlier!.createdAt)) {
      // A role the earlier draft already gave, by preset or choice, is not newly the clan's own. What publishing
      // recorded counts first, as the preset may have changed since.
      const given =
        earlierRow &&
        (readProgress(earlierRow.publishProgress).roles ??
          clanRules(earlier!.presets as unknown as SeasonPresets, readSettings(earlier!.settings), toClanView(earlierRow)));
      for (const field of ["rosterRoleId", "requiredSignupRoleId"] as const) {
        const role = roster[field];
        if (given && role === given[field]) continue;
        if (role) clanRoles[field] = role;
        else delete clanRoles[field];
      }
    }
    if (Object.keys(clanRoles).length === 0) continue;
    await prisma.cwlSeasonDraftClan.updateMany({
      where: { id: row.id, clanRoles: { equals: Prisma.DbNull } },
      data: { clanRoles },
    });
  }
}

/** Purpose: the draft row of one listed clan. */
function requireClan(draft: DraftWithClans, clanTag: string): DraftWithClans["clans"][number] {
  const row = draft.clans.find((entry) => entry.clanTag === clanTag);
  if (!row) throw new CwlSeasonError("That clan is no longer in this draft.");
  return row;
}

/**
 * Purpose: store edited rules on a preset, or as this month's override for one clan. A clan value equal to its
 * preset is not stored, so it keeps following the preset.
 */
async function setRules(
  tx: Prisma.TransactionClient,
  draft: DraftWithClans,
  change: Extract<SavedChange, { kind: "setRules" }>,
): Promise<void> {
  const presets = draft.presets as unknown as SeasonPresets;
  const rules = parseRules(change.rules);
  if (change.scope.kind === "preset") {
    const key = presetKey(change.scope.league, change.scope.clanType);
    const preset = { ...BLANK_PRESET, ...presets[key], ...rules };
    assertRuleBounds(preset, `${presetLabel(key)} preset`);
    await tx.cwlSeasonDraft.update({
      where: { id: draft.id },
      data: { presets: { ...presets, [key]: preset } as unknown as Prisma.InputJsonValue },
    });
    return;
  }

  const row = requireClan(draft, change.scope.clanTag);
  const clan = toClanView(row);
  const base = presetRules(presets, readSettings(draft.settings), clan);
  const { rosterRoleId, requiredSignupRoleId, ...monthly } = rules;
  const picked = Object.fromEntries(
    Object.entries({ rosterRoleId, requiredSignupRoleId }).filter(([, value]) => value !== undefined),
  ) as ClanRoles;
  const clanRoles = { ...clan.clanRoles, ...picked };
  const overrides: Record<string, unknown> = { ...clan.overrides };
  for (const [field, value] of Object.entries(monthly)) {
    if (JSON.stringify(value) === JSON.stringify(base[field as keyof RosterPreset])) delete overrides[field];
    else overrides[field] = value;
  }
  await saveOverrides(tx, row.id, overrides);
  if (Object.keys(picked).length > 0) {
    await tx.cwlSeasonDraftClan.update({ where: { id: row.id }, data: { clanRoles } });
  }
}

/** Purpose: write one clan's override, storing nothing when it is empty. */
async function saveOverrides(
  tx: Prisma.TransactionClient,
  rowId: string,
  overrides: Record<string, unknown>,
): Promise<void> {
  await tx.cwlSeasonDraftClan.update({
    where: { id: rowId },
    data: {
      overrides: Object.keys(overrides).length > 0 ? (overrides as Prisma.InputJsonValue) : Prisma.DbNull,
    },
  });
}

/** Purpose: record a type, decision, seed target or preset choice on one listed clan. */
async function setClanChoice(
  tx: Prisma.TransactionClient,
  draft: DraftWithClans,
  change: Exclude<SavedChange, { kind: "setRules" | "setSettings" | "setKeptOpen" }>,
): Promise<void> {
  const row = requireClan(draft, change.clanTag);
  if (change.kind === "setSeedTarget" && !row.isNewSeed) {
    throw new CwlSeasonError("Only a new seed has a seed target.");
  }
  if (change.kind === "setDecision" && change.decision === "RETIRE" && row.isNewSeed) {
    throw new CwlSeasonError("A new seed cannot be retired; remove its tag under New seeds instead.");
  }
  if (change.kind === "clearOverrides") {
    await saveOverrides(tx, row.id, {});
    // Empty, not unset, so last season's roles are not inherited back: the clan follows the preset.
    await tx.cwlSeasonDraftClan.update({ where: { id: row.id }, data: { clanRoles: {} } });
    return;
  }
  if (change.kind === "setPresetSource") {
    const overrides = { ...toClanView(row).overrides };
    if (change.source) overrides.presetKey = presetKey(change.source.league, change.source.clanType);
    else delete overrides.presetKey;
    await saveOverrides(tx, row.id, overrides);
    return;
  }
  await tx.cwlSeasonDraftClan.update({
    where: { id: row.id },
    data:
      change.kind === "setSeedTarget"
        ? { seedTarget: change.target }
        : change.kind === "setClanType"
          ? { clanType: change.clanType }
          : { decision: change.decision, publishProgress: Prisma.DbNull },
  });
}

type RosterRow = Prisma.RosterGetPayload<object>;

/** Purpose: the most frequent value; ties go to the first one seen. */
function mostCommon<T>(values: T[]): T | undefined {
  const counts = new Map<string, { value: T; count: number }>();
  for (const value of values) {
    const signature = JSON.stringify(value);
    counts.set(signature, { value, count: (counts.get(signature)?.count ?? 0) + 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count)[0]?.value;
}

/**
 * Purpose: rebuild season settings and league presets from the settings, never the signups, of the latest CWL
 * roster of each listed clan.
 */
async function deriveFromRosters(
  guildId: string,
  source: Awaited<ReturnType<typeof loadSourceRegistry>>,
): Promise<{ settings: Partial<SeasonSettings>; presets: SeasonPresets }> {
  if (!source.season) return { settings: {}, presets: {} };
  const rosters = await prisma.roster.findMany({
    where: {
      guildId,
      rosterType: "CWL",
      rosterCategory: "signup",
      clanTag: { in: source.clans.map((clan) => clan.tag) },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const latest = source.clans.flatMap((clan) => {
    const own = rosters.filter((roster) => roster.clanTag === clan.tag);
    const roster = own.find((entry) => entry.title.includes(source.season!)) ?? own[0];
    return roster ? [{ clan, roster }] : [];
  });
  const settings = deriveSettings(source.season, latest.map((entry) => entry.roster));

  const byLeague = new Map<SeasonLeagueKey, RosterPreset[]>();
  for (const { clan, roster } of latest) {
    const listedLeague = classifyWarLeague(clan.leagueLabel);
    const league =
      leagueKeyFromRosterTitle(roster.title) ?? SEASON_LEAGUE_KEYS.find((key) => key === listedLeague);
    if (!league) continue;
    byLeague.set(league, [...(byLeague.get(league) ?? []), toPreset(roster, readSettings(settings))]);
  }

  const presets: SeasonPresets = {};
  for (const [league, candidates] of byLeague) {
    // A role only some of the league's clans have stays with those clans; the preset must not hand it to the rest.
    const agreed = (field: "rosterRoleId" | "requiredSignupRoleId") =>
      candidates.every((entry) => entry[field] === candidates[0][field]) ? candidates[0][field] : null;
    const preset = {
      ...mostCommon(candidates)!,
      rosterRoleId: agreed("rosterRoleId"),
      requiredSignupRoleId: agreed("requiredSignupRoleId"),
    };
    for (const clanType of SEASON_CLAN_TYPES) presets[presetKey(league, clanType)] = preset;
  }
  return { settings, presets };
}

/** Purpose: minutes before close that a roster let visitors in, or null when it did not say. */
function visitorLead(roster: RosterRow): number | null {
  if (!roster.endsAt || !roster.visitorSignupOpensAt) return null;
  const lead = Math.round((roster.endsAt.getTime() - roster.visitorSignupOpensAt.getTime()) / 60_000);
  return lead > 0 ? lead : null;
}

/** Purpose: the timezone, closing day and time, visitor opening and channel last season mostly used. */
function deriveSettings(season: string, rosters: RosterRow[]): Partial<SeasonSettings> {
  const settings: Partial<SeasonSettings> = {};
  const timezone = mostCommon(
    rosters.flatMap((roster) => normalizeSyncTimeZone(roster.displayTimezone ?? roster.timezone) ?? []),
  );
  if (timezone) settings.timezone = timezone;
  const close = mostCommon(rosters.flatMap((roster) => (roster.endsAt ? [wallClock(roster.endsAt, timezone)] : [])));
  if (close) {
    settings.closeTime = close.time;
    // A close outside the CWL month says nothing about which day of that month to use.
    if (close.month === season && close.day <= 28) settings.closeDay = close.day;
  }
  const lead = mostCommon(rosters.flatMap((roster) => visitorLead(roster) ?? []));
  if (lead) settings.visitorSignupLeadMinutes = lead;
  const channelId = mostCommon(rosters.flatMap((roster) => roster.postedChannelId ?? []));
  if (channelId) settings.channelId = channelId;
  return settings;
}

/** Purpose: the month, day and time an instant shows in one timezone. */
function wallClock(at: Date, timeZone = "UTC"): { month: string; day: number; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return { month: `${parts.year}-${parts.month}`, day: Number(parts.day), time: `${parts.hour}:${parts.minute}` };
}

/**
 * Purpose: copy one roster's reusable settings; members, clan, title and dates are never copied. A timezone or
 * visitor opening that matches the season is left to the season.
 */
function toPreset(roster: RosterRow, season: SeasonSettings): RosterPreset {
  const timezone = normalizeSyncTimeZone(roster.displayTimezone ?? roster.timezone);
  const lead = roster.endsAt ? (visitorLead(roster) ?? 0) : null;
  return {
    ...BLANK_PRESET,
    maxMembers: roster.maxMembers,
    maxAccountsPerUser: roster.maxAccountsPerUser,
    minTownhall: roster.minTownhall,
    maxTownhall: roster.maxTownhall,
    minimumWeight: roster.minimumWeight,
    maximumWeight: roster.maximumWeight,
    requiredSignupRoleId: roster.requiredSignupRoleId,
    noRoleSignupLimit: roster.noRoleSignupLimit,
    rosterRoleId: roster.rosterRoleId,
    allowMultiSignup: roster.allowMultiSignup,
    importMembers: roster.importMembers,
    sortBy: roster.sortBy,
    displayColumns: parseColumns(roster.displayColumns),
    timezone: timezone === season.timezone ? null : timezone,
    visitorSignupLeadMinutes: lead === (season.visitorSignupLeadMinutes ?? 0) ? null : lead,
  };
}

/** Purpose: read the stored column list, ignoring an unreadable value. */
function parseColumns(value: string | null): string[] | null {
  try {
    const columns: unknown = value ? JSON.parse(value) : null;
    return Array.isArray(columns) ? columns.map(String) : null;
  } catch {
    return null;
  }
}

/** Purpose: one known weight per distinct linked account; unknown weights are left out. */
async function loadLinkedAccountWeights(guildId: string): Promise<number[]> {
  const links = await prisma.playerLink.findMany({
    where: { discordUserId: { not: null } },
    select: { playerTag: true },
  });
  const tags = [...new Set(links.map((link) => normalizePlayerTag(link.playerTag)).filter(Boolean))];
  const records = await resolveRosterCurrentWeightRecords({ playerTags: tags, guildId });
  return [...records.values()].flatMap((record) => (record.weight === null ? [] : [record.weight]));
}

/** Purpose: turn a stored row into the planning shape with its proposal. */
function toClanView(row: DraftWithClans["clans"][number]): Omit<SeasonClanView, "rules" | "started"> {
  const clan: SeasonClan = {
    tag: row.clanTag,
    name: row.name,
    leagueName: row.leagueName,
    clanType: row.clanType as SeasonClanType,
    isNewSeed: row.isNewSeed,
    seedTarget: row.seedTarget as SeedTarget | null,
    decision: row.decision as SeasonDecision | null,
    clanRoles: row.clanRoles as ClanRoles | null,
    overrides: row.overrides as ClanOverrides | null,
  };
  const proposed = proposedDecision(clan);
  return { ...clan, league: classifyWarLeague(clan.leagueName), proposed, effectiveDecision: clan.decision ?? proposed };
}

/** Purpose: listed clans by league then name, with new seeds last. */
function compareClans(a: SeasonClanView, b: SeasonClanView): number {
  const rank = (clan: SeasonClanView) =>
    clan.isNewSeed ? 100 : [...SEASON_LEAGUE_KEYS, "BELOW", "UNRANKED", "UNKNOWN"].indexOf(clan.league);
  return rank(a) - rank(b) || (a.name ?? a.tag).localeCompare(b.name ?? b.tag) || a.tag.localeCompare(b.tag);
}

/** Purpose: everything the organiser should check; none of these blocks the draft. */
function buildWarnings(
  settings: SeasonSettings,
  presets: SeasonPresets,
  clans: SeasonClanView[],
  rosters: PlannedRoster[],
): string[] {
  const warnings: string[] = [];
  const names = (list: SeasonClanView[]) => list.map((clan) => clan.name ?? clan.tag).join(", ");
  for (const clanType of SEASON_CLAN_TYPES) {
    const count = clans.filter((clan) => clan.isNewSeed && clan.clanType === clanType).length;
    const expected = EXPECTED_NEW_SEEDS[clanType];
    if (count !== expected) {
      warnings.push(`${count} new ${clanType.toLowerCase()} seed(s) entered; ${expected} expected.`);
    }
  }
  const unreadable = clans.filter((clan) => clan.league === "UNKNOWN");
  if (unreadable.length > 0) warnings.push(`League could not be read: ${names(unreadable)}.`);
  const unranked = clans.filter((clan) => clan.league === "UNRANKED" && !clan.isNewSeed);
  if (unranked.length > 0) warnings.push(`Unranked, not retired and no roster planned: ${names(unranked)}.`);
  const keptBelow = clans.filter(
    (clan) => !clan.isNewSeed && clan.league === "BELOW" && clan.effectiveDecision === "CARRY",
  );
  if (keptBelow.length > 0) warnings.push(`Kept below Masters 3, using Masters 3 rules: ${names(keptBelow)}.`);
  const missing = new Set(
    rosters.flatMap((roster) => {
      const borrowed = clans.find((clan) => clan.tag === roster.clanTag)?.overrides?.presetKey;
      const key = borrowed ?? presetKey(roster.league, roster.clanType);
      return presets[key] ? [] : [presetLabel(key)];
    }),
  );
  if (missing.size > 0) warnings.push(`No saved preset, so rules are blank: ${[...missing].join(", ")}.`);
  for (const target of new Set(rosters.filter((roster) => roster.isNewSeed).map((roster) => roster.league))) {
    const threshold = settings.seedThresholds[target as SeedTarget];
    if (threshold && threshold.status !== "required") {
      warnings.push(`The ${LEAGUE_KEY_LABELS[target]} seed threshold (${threshold.weight}) is ${threshold.status}.`);
    }
  }
  for (const clan of clans) {
    for (const conflict of ruleConflicts(clan.rules)) warnings.push(`${clan.name ?? clan.tag}: ${conflict}`);
  }
  return warnings;
}

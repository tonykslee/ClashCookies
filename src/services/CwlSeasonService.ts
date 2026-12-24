import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import { parseCwlClanTagsInput } from "./CwlRegistryService";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { resolveRosterCurrentWeightRecords } from "./RosterWeightService";
import {
  BLANK_PRESET,
  classifyWarLeague,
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
  proposedDecision,
  SEASON_CLAN_TYPES,
  SEASON_LEAGUE_KEYS,
  seasonOf,
  type PlannedRoster,
  type RosterPreset,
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

/** Upper bound on new seed tags in one draft; five are expected. */
const MAX_NEW_SEEDS = 25;

/** Live clan facts from the Clash API. A rejection or null means the clan could not be read. */
export type LoadSeasonClan = (clanTag: string) => Promise<{ name: string | null; leagueName: string | null } | null>;

export type SeasonClanView = SeasonClan & {
  league: SeasonLeague;
  proposed: SeasonDecision;
  /** The explicit choice, otherwise the proposal. */
  effectiveDecision: SeasonDecision;
};

export type SeasonDraftView = {
  draftId: string;
  season: string;
  state: string;
  /** The months that may be drafted now: the current and the next one. */
  selectableSeasons: string[];
  settings: SeasonSettings;
  clans: SeasonClanView[];
  rosters: PlannedRoster[];
  warnings: string[];
};

export type SeasonPreview = SeasonDraftView & { pool: SeedPoolLine[] };

export type SeasonDraftChange =
  | { kind: "setNewSeeds"; normal: string; lazy: string }
  | { kind: "setSeedTarget"; clanTag: string; target: SeedTarget }
  | { kind: "setClanType"; clanTag: string; clanType: SeasonClanType }
  | { kind: "setDecision"; clanTag: string; decision: SeasonDecision };

/** A refusal whose message is safe and useful to show the organiser. */
export class CwlSeasonError extends Error {}

type DraftWithClans = Prisma.CwlSeasonDraftGetPayload<{ include: { clans: true } }>;

export class CwlSeasonService {
  /** Purpose: keep the Clash API and the clock injectable. */
  constructor(private readonly ports: { loadClan: LoadSeasonClan; now?: () => Date }) {}

  /** Purpose: create or resume one month's draft and bring its clan list and live leagues up to date. */
  async open(input: { guildId: string; userId: string; season?: string }): Promise<SeasonDraftView> {
    const now = this.now();
    const season = input.season ?? (await this.defaultSeason(input.guildId, now));
    this.assertSelectable(season, now);
    let draft = await loadDraft({ guildId_season: { guildId: input.guildId, season } });
    draft ??= await createDraft(input.guildId, season, input.userId, now);
    if (draft.state === "DRAFT") {
      await reconcileClanList(draft, now);
      await this.refreshLiveClans(draft.id);
    }
    return this.view({ guildId: input.guildId, draftId: draft.id });
  }

  /** Purpose: record one organiser choice on an unpublished draft. */
  async apply(input: {
    guildId: string;
    draftId: string;
    userId: string;
    change: SeasonDraftChange;
  }): Promise<{ view: SeasonDraftView; notices: string[] }> {
    const draft = await requireDraft(input.guildId, input.draftId);
    if (draft.state !== "DRAFT") throw new CwlSeasonError("This season can no longer be edited.");
    this.assertSelectable(draft.season, this.now());
    const notices =
      input.change.kind === "setNewSeeds"
        ? await this.setNewSeeds(draft, input.change)
        : await setClanChoice(draft, input.change);
    await prisma.cwlSeasonDraft.update({ where: { id: draft.id }, data: { updatedByDiscordUserId: input.userId } });
    return { view: await this.view(input), notices };
  }

  /** Purpose: read the saved draft and its planned rosters without calling the Clash API. */
  async view(input: { guildId: string; draftId: string }): Promise<SeasonDraftView> {
    const draft = await requireDraft(input.guildId, input.draftId);
    const settings = draft.settings as unknown as SeasonSettings;
    const presets = draft.presets as unknown as SeasonPresets;
    const clans = draft.clans.map(toClanView).sort(compareClans);
    const rosters = planRosters({ season: draft.season, settings, presets, clans });
    const current = seasonOf(this.now());
    return {
      draftId: draft.id,
      season: draft.season,
      state: draft.state,
      selectableSeasons: [current, nextSeason(current)],
      settings,
      clans,
      rosters,
      warnings: buildWarnings(settings, presets, clans, rosters),
    };
  }

  /**
   * Purpose: the planned rosters plus how many distinct linked accounts could qualify the seeds.
   * `showsPool` lets a caller skip reading every linked account when the pool will not be shown.
   */
  async preview(input: {
    guildId: string;
    draftId: string;
    showsPool?: (view: SeasonDraftView) => boolean;
  }): Promise<SeasonPreview> {
    const view = await this.view(input);
    if (input.showsPool && !input.showsPool(view)) return { ...view, pool: [] };
    const seedTargets = view.rosters.flatMap((roster) => (roster.isNewSeed ? [roster.league as SeedTarget] : []));
    const pool = evaluateSeedPool({
      settings: view.settings,
      seedTargets,
      weights: seedTargets.length > 0 ? await loadLinkedAccountWeights(input.guildId) : [],
    });
    return { ...view, pool };
  }

  private now(): Date {
    return this.ports.now?.() ?? new Date();
  }

  /** Purpose: apply this month's saved closing time, or the default one, to pick the target month. */
  private async defaultSeason(guildId: string, now: Date): Promise<string> {
    const current = await prisma.cwlSeasonDraft.findUnique({
      where: { guildId_season: { guildId, season: seasonOf(now) } },
      select: { settings: true },
    });
    return defaultTargetSeason(now, (current?.settings as unknown as SeasonSettings) ?? DEFAULT_SEASON_SETTINGS);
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
  private async refreshLiveClans(draftId: string): Promise<void> {
    const rows = await prisma.cwlSeasonDraftClan.findMany({ where: { draftId } });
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
    const listed = new Set((await loadSourceRegistry(this.now())).clans.map((row) => row.tag));
    const live = new Map(
      await Promise.all(
        [...wanted.keys()].map(async (tag) => [tag, await this.readClan(tag)] as const),
      ),
    );
    await prisma.$transaction(async (tx) => {
      for (const row of draft.clans) {
        if (!row.isNewSeed || wanted.has(row.clanTag)) continue;
        if (listed.has(row.clanTag)) {
          await tx.cwlSeasonDraftClan.update({ where: { id: row.id }, data: { isNewSeed: false, seedTarget: null } });
        } else {
          await tx.cwlSeasonDraftClan.delete({ where: { id: row.id } });
        }
      }
      for (const [clanTag, clanType] of wanted) {
        const row = existing.get(clanTag);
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
          update: data,
        });
      }
    });
    return notices;
  }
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

/** Purpose: start a draft from the latest earlier one, or from last month's roster settings. */
async function createDraft(guildId: string, season: string, userId: string, now: Date): Promise<DraftWithClans> {
  const earlier = await prisma.cwlSeasonDraft.findFirst({
    where: { guildId, season: { lt: season } },
    orderBy: { season: "desc" },
    include: { clans: true },
  });
  const source = await loadSourceRegistry(now);
  const settings = (earlier?.settings ?? DEFAULT_SEASON_SETTINGS) as unknown as Prisma.InputJsonValue;
  const presets = (earlier?.presets ??
    (await derivePresetsFromRosters(guildId, source))) as unknown as Prisma.InputJsonValue;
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

/** Purpose: match a resumed draft to the current clan list without touching the registry. */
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
  await prisma.cwlSeasonDraftClan.deleteMany({
    where: { draftId: draft.id, isNewSeed: false, clanTag: { notIn: [...listed] } },
  });
}

/** Purpose: record a type, decision or seed target on one listed clan. */
async function setClanChoice(
  draft: DraftWithClans,
  change: Exclude<SeasonDraftChange, { kind: "setNewSeeds" }>,
): Promise<string[]> {
  const row = draft.clans.find((entry) => entry.clanTag === change.clanTag);
  if (!row) throw new CwlSeasonError("That clan is no longer in this draft.");
  if (change.kind === "setSeedTarget" && !row.isNewSeed) {
    throw new CwlSeasonError("Only a new seed has a seed target.");
  }
  if (change.kind === "setDecision" && change.decision === "RETIRE" && row.isNewSeed) {
    throw new CwlSeasonError("A new seed cannot be retired; remove its tag under New seeds instead.");
  }
  await prisma.cwlSeasonDraftClan.update({
    where: { id: row.id },
    data:
      change.kind === "setSeedTarget"
        ? { seedTarget: change.target }
        : change.kind === "setClanType"
          ? { clanType: change.clanType }
          : { decision: change.decision },
  });
  return [];
}

/** Purpose: rebuild league presets from the settings, never the signups, of the latest CWL rosters. */
async function derivePresetsFromRosters(
  guildId: string,
  source: Awaited<ReturnType<typeof loadSourceRegistry>>,
): Promise<SeasonPresets> {
  if (!source.season) return {};
  const rosters = await prisma.roster.findMany({
    where: {
      guildId,
      rosterType: "CWL",
      rosterCategory: "signup",
      clanTag: { in: source.clans.map((clan) => clan.tag) },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });

  const byLeague = new Map<SeasonLeagueKey, RosterPreset[]>();
  for (const clan of source.clans) {
    const own = rosters.filter((roster) => roster.clanTag === clan.tag);
    const roster = own.find((entry) => entry.title.includes(source.season!)) ?? own[0];
    if (!roster) continue;
    const listedLeague = classifyWarLeague(clan.leagueLabel);
    const league =
      leagueKeyFromRosterTitle(roster.title) ??
      SEASON_LEAGUE_KEYS.find((key) => key === listedLeague);
    if (!league) continue;
    byLeague.set(league, [...(byLeague.get(league) ?? []), toPreset(roster)]);
  }

  const presets: SeasonPresets = {};
  for (const [league, candidates] of byLeague) {
    const counts = new Map<string, number>();
    for (const preset of candidates) {
      const signature = JSON.stringify(preset);
      counts.set(signature, (counts.get(signature) ?? 0) + 1);
    }
    const [signature] = [...counts].sort((a, b) => b[1] - a[1])[0];
    for (const clanType of SEASON_CLAN_TYPES) presets[presetKey(league, clanType)] = JSON.parse(signature);
  }
  return presets;
}

/** Purpose: copy one roster's reusable settings; members, clan, title and dates are never copied. */
function toPreset(roster: Prisma.RosterGetPayload<object>): RosterPreset {
  const lead =
    roster.endsAt && roster.visitorSignupOpensAt
      ? Math.round((roster.endsAt.getTime() - roster.visitorSignupOpensAt.getTime()) / 60_000)
      : null;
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
    sortBy: roster.sortBy,
    displayColumns: parseColumns(roster.displayColumns),
    timezone: roster.displayTimezone ?? roster.timezone,
    visitorSignupLeadMinutes: lead !== null && lead > 0 ? lead : null,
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
function toClanView(row: DraftWithClans["clans"][number]): SeasonClanView {
  const clan: SeasonClan = {
    tag: row.clanTag,
    name: row.name,
    leagueName: row.leagueName,
    clanType: row.clanType as SeasonClanType,
    isNewSeed: row.isNewSeed,
    seedTarget: row.seedTarget as SeedTarget | null,
    decision: row.decision as SeasonDecision | null,
    overrides: row.overrides as Partial<RosterPreset> | null,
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
    rosters
      .filter((roster) => !presets[presetKey(roster.league, roster.clanType)])
      .map((roster) => `${LEAGUE_KEY_LABELS[roster.league]} ${roster.clanType.toLowerCase()}`),
  );
  if (missing.size > 0) warnings.push(`No saved preset, so rules are blank: ${[...missing].join(", ")}.`);
  for (const target of new Set(rosters.filter((roster) => roster.isNewSeed).map((roster) => roster.league))) {
    const threshold = settings.seedThresholds[target as SeedTarget];
    if (threshold && threshold.status !== "required") {
      warnings.push(`The ${LEAGUE_KEY_LABELS[target]} seed threshold (${threshold.weight}) is ${threshold.status}.`);
    }
  }
  return warnings;
}

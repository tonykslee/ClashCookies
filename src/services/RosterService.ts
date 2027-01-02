import { guildClanService } from "./GuildClanService";
import { isHomeRosterGuild, visibleRosterLinks, type VisibleRosterHolders } from "./RosterHomeGuild";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  UserSelectMenuBuilder,
  StringSelectMenuBuilder,
} from "discord.js";
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { CoCService } from "./CoCService";
import { prisma } from "../prisma";
import { truncateDiscordContent } from "../helper/discordContent";
import { splitDiscordDescriptionLines } from "../helper/discordMessagePacker";
import {
  createRosterMessageOperationId,
  findRosterOperationPages,
  orderRosterOperationPages,
  packRosterMessagePages,
  rosterPageMarkersFromMessage,
} from "../helper/rosterMessageMarker";
import { reconcilePersistentDiscordMessagePages, withPersistentDiscordMessageLock } from "./DiscordPersistentMessagePages";
import { TOWN_HALL_EMOJI_MAX_LEVEL } from "../helper/townHallEmoji";
import { emojiResolverService } from "./emoji/EmojiResolverService";
import {
  listPlayerLinksForClanMembers,
  listPlayerLinksForDiscordUser,
  backfillMissingDiscordUsernamesForClanMembers,
  normalizeClanTag,
  normalizeDiscordUserId,
  normalizePlayerTag,
} from "./PlayerLinkService";
import {
  ensureAndHydrateCwlTrackedClanMetadataForSeason,
  refreshCwlTrackedClanMetadataForSeason,
  resolveCurrentCwlSeasonKey,
} from "./CwlRegistryService";
import { cwlStateService } from "./CwlStateService";
import { FwaClanMembersSyncService } from "./fwa-feeds/FwaClanMembersSyncService";
import { refreshSeasonIndexForRoster } from "./CwlSeasonIndex";
import {
  formatRosterWeightAge,
  resolveRosterCurrentWeightRecords,
  type ResolvedRosterCurrentWeightRecord,
  type RosterWeightSource,
} from "./RosterWeightService";
import { loadCwlRosterSignupConflictLookup } from "./RosterSignupConflictService";
import {
  formatRosterSignupWeightGateDescription,
  loadRosterSignupWeightLookup,
  type RosterSignupWeightGateRecord,
} from "./RosterSignupWeightService";
import {
  PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
  playerCurrentService,
} from "./PlayerCurrentService";
import { todoSnapshotService } from "./TodoSnapshotService";
import { normalizeSyncTimeZone } from "./syncTimeZone";
import { toEpochSeconds } from "../helper/zonedDateTime";
import { formatTopWarWeightNoteField, formatTopWarWeightSummary, listTopWarWeightNoteGroups, summarizeTopWarWeights } from "../helper/topWarWeightAverage";

/** A guarded roster edit found the stored values already changed. */
export class RosterStaleWriteError extends Error {}

export const ROSTER_LIFECYCLE_STATE = {
  ACTIVE: "ACTIVE",
  OPEN: "OPEN",
  CLOSED: "CLOSED",
  ARCHIVED: "ARCHIVED",
} as const;

export const ROSTER_TOP_WAR_WEIGHT_SIZES = [15, 30] as const;

export type RosterLifecycleState =
  (typeof ROSTER_LIFECYCLE_STATE)[keyof typeof ROSTER_LIFECYCLE_STATE];

export const ROSTER_DEFAULT_GROUPS = [
  {
    key: "confirmed",
    name: "Confirmed",
    description: "Primary roster members",
    sortOrder: 0,
  },
  {
    key: "substitute",
    name: "Substitute",
    description: "Reserve roster members",
    sortOrder: 1,
  },
] as const;

export const ROSTER_SIGNUP_BUTTON_PREFIX = "roster-signup";
export const ROSTER_REMOVE_BUTTON_PREFIX = "roster-remove";
export const ROSTER_SELECTION_PREFIX = "roster-selection";
export const ROSTER_POST_ACTION_PREFIX = "roster-post-action";
export const ROSTER_POST_SETTINGS_PREFIX = "roster-post-settings";
export const ROSTER_POST_USERS_PREFIX = "roster-post-users";
export const ROSTER_POST_CHANGE_GROUP_PREFIX = "roster-post-change-group";
export const ROSTER_POST_CHANGE_ROSTER_PREFIX = "roster-post-change-roster";
export const ROSTER_PING_PREFIX = "roster-ping";
export const ROSTER_MANAGE_PREFIX = "roster-manage";
const ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT = 3;
const ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT = 25;
const ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT = 25;
const ROSTER_SELECTION_SESSION_TTL_MS = 15 * 60 * 1000;
const ROSTER_CONFLICT_LIFECYCLE_STATES: readonly RosterLifecycleState[] = [
  ROSTER_LIFECYCLE_STATE.ACTIVE,
  ROSTER_LIFECYCLE_STATE.OPEN,
  ROSTER_LIFECYCLE_STATE.CLOSED,
];

const fwaClanMembersSyncService = new FwaClanMembersSyncService();

export type RosterGroupSeed = {
  key: string;
  name: string;
  description?: string | null;
  sortOrder?: number | null;
};

export type RosterGroupRecord = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  sortOrder: number;
};

export type RosterRecord = {
  id: string;
  guildId: string;
  rosterType: string;
  rosterCategory: string | null;
  title: string;
  clanTag: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
  visitorSignupOpensAt: Date | null;
  timezone: string;
  displayTimezone: string | null;
  maxMembers: number | null;
  maxAccountsPerUser: number | null;
  minTownhall: number | null;
  maxTownhall: number | null;
  minimumWeight: number | null;
  maximumWeight: number | null;
  requiredSignupRoleId: string | null;
  noRoleSignupLimit: number;
  rosterRoleId: string | null;
  allowMultiSignup: boolean;
  sortBy: string | null;
  displayColumns: string[] | null;
  topWarWeightSize: number | null;
  importMembers: boolean;
  postButtonMode: string;
  lifecycleState: RosterLifecycleState;
  postedChannelId: string | null;
  postedMessageId: string | null;
  postedContinuationMessageIds: string[];
  postedMessageUrl: string | null;
  postedAt: Date | null;
  createdByDiscordUserId: string | null;
  updatedByDiscordUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type RosterSignupRecord = {
  id: string;
  rosterId: string;
  groupId: string | null;
  playerTag: string;
  playerName: string | null;
  discordUserId: string;
  signedUpAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export type RosterSignupViewRecord = RosterSignupRecord & {
  group: RosterGroupRecord | null;
  townHall: number | null;
  trophies: number | null;
  weight: number | null;
  weightSource: RosterWeightSource;
  weightMeasuredAt: Date | null;
  weightRecordedAt?: Date;
  discordDisplayName: string | null;
  discordUsername: string | null;
  clanTag: string | null;
  clanName: string | null;
};

export type RosterSignupPayload = {
  embed: EmbedBuilder;
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
};

export type RosterSelectionMode = "signup" | "remove" | "add_user" | "remove_user";
export type RosterManageAction = "add" | "remove" | "move" | "change_roster" | "set_weight";
export type RosterManageStep = "accounts" | "group" | "target_roster" | "target_group" | "weight";

type RosterPostButtonMode = "standard" | "hidden" | "archived";

type RosterSignupPayloadBuildOptions = RosterViewLoadOptions & {
  emojiClient?: Client | null;
  refreshButtonDisabled?: boolean;
  now?: Date;
};

export type RosterSelectionOption = {
  value: string;
  label: string;
  description: string | null;
  selectable?: boolean;
};

export type RosterAccountIdentity = {
  playerTag: string;
  playerName: string | null;
};

type RosterConflictWarning = {
  playerTag: string;
  playerName: string | null;
  conflictingRosterTitle: string;
};

export type RosterSignupEligibilityIssueReason =
  | "townhall_unavailable"
  | "townhall_out_of_range"
  | "minimum_weight_unavailable"
  | "minimum_weight_below_minimum"
  | "maximum_weight_exceeded"
  | "cwl_roster_conflict"
  | "roster_conflict";

export type RosterSignupEligibilityIssue = {
  playerTag: string;
  playerName: string | null;
  reason: RosterSignupEligibilityIssueReason;
  rosterId?: string | null;
  rosterTitle?: string | null;
};

export type RosterDelayedSignupPolicyReason =
  | "no_opening_time"
  | "opening_reached"
  | "no_delayed_roles"
  | "manager_bypass"
  | "alliance_member"
  | "not_delayed_role"
  | "delayed_signup_not_open";

export type RosterDelayedSignupPolicyInput = {
  visitorSignupOpensAt: Date | null;
  delayedSignupRoleIds: readonly string[];
  actorRoleIds: readonly string[];
  allianceMemberRoleIds: readonly string[];
  hasManagerBypass: boolean;
  now?: Date;
};

export type RosterDelayedSignupPolicyResult =
  | {
      allowed: true;
      reason: Exclude<RosterDelayedSignupPolicyReason, "delayed_signup_not_open">;
    }
  | {
      allowed: false;
      reason: "delayed_signup_not_open";
      visitorSignupOpensAt: Date;
    };

export type RosterSelectionPanel = {
  sessionId: string;
  mode: RosterSelectionMode;
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder | UserSelectMenuBuilder>[];
  selectedTags: string[];
};

export type RosterManagePanel = {
  sessionId: string;
  action: RosterManageAction;
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[];
};

export type RosterManageOpenResult =
  | { outcome: "ready"; panel: RosterManagePanel }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "roster_archived"; rosterId: string }
  | { outcome: "no_linked_accounts"; rosterId: string }
  | { outcome: "no_eligible_accounts"; rosterId: string }
  | { outcome: "no_current_roster_accounts"; rosterId: string };

export type RosterPingOption = "unregistered" | "missing" | "everyone";

export type RosterPingTargetRecord = {
  playerTag: string;
  playerName: string;
  discordUserId: string;
  discordMention: string;
};

export type RosterPingSelectionPanel = {
  sessionId: string;
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
  targetCount: number;
};

export type RosterReportPingOpenResult =
  | { outcome: "ready"; panel: RosterPingSelectionPanel }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "group_not_found"; rosterId: string; groupKey: string }
  | { outcome: "no_targets"; rosterId: string; pingOption: RosterPingOption; groupKey: string | null };

export type RosterSelectionOpenResult =
  | { outcome: "ready"; panel: RosterSelectionPanel }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "roster_closed"; rosterId: string }
  | { outcome: "roster_archived"; rosterId: string }
  | { outcome: "group_not_found"; rosterId: string; groupKey: string }
  | { outcome: "no_linked_accounts"; rosterId: string }
  | { outcome: "no_owned_entries"; rosterId: string };

export type RosterDueClosureResult = {
  dueCount: number;
  closedRosters: RosterRecord[];
  failedCount: number;
};

export type RosterPostedMessageRefreshResult =
  | { outcome: "refreshed"; rosterId: string }
  | { outcome: "not_posted" | "roster_not_found" | "channel_unavailable" | "message_not_found" | "payload_unavailable" | "reconciliation_failed"; rosterId: string };

type RosterSelectionLoadErrorResult =
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "roster_closed"; rosterId: string }
  | { outcome: "roster_archived"; rosterId: string }
  | { outcome: "group_not_found"; rosterId: string; groupKey: string }
  | { outcome: "no_linked_accounts"; rosterId: string }
  | { outcome: "no_owned_entries"; rosterId: string };

type RosterSelectionSignupLoadReadyResult = {
  outcome: "ready";
  roster: RosterRecord;
  group: RosterGroupRecord | null;
  groups: RosterGroupRecord[];
  selectedGroupKey: string | null;
  options: RosterSelectionOption[];
  emptyStateMessage: string | null;
};

type RosterSelectionRemoveLoadReadyResult = {
  outcome: "ready";
  roster: RosterRecord;
  group: null;
  options: RosterSelectionOption[];
};

type RosterSelectionSignupLoadResult =
  | RosterSelectionSignupLoadReadyResult
  | RosterSelectionLoadErrorResult;

type RosterSelectionRemoveLoadResult =
  | RosterSelectionRemoveLoadReadyResult
  | RosterSelectionLoadErrorResult;

export type RosterPingOpenResult =
  | { outcome: "ready"; panel: RosterPingSelectionPanel }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "group_not_found"; rosterId: string; groupKey: string }
  | { outcome: "no_targets"; rosterId: string; pingOption: RosterPingOption; groupKey: string | null };

export type RosterPingConfirmResult =
  | {
      outcome: "posted";
      rosterId: string;
      targetCount: number;
      messageContents: string[];
    }
  | { outcome: "session_not_found"; sessionId: string }
  | { outcome: "forbidden"; sessionId: string };

export type RosterSelectionUpdateResult =
  | { outcome: "updated"; panel: RosterSelectionPanel }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterManageUpdateResult =
  | { outcome: "updated"; panel: RosterManagePanel }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterSelectionCommitResult =
  | { outcome: "signup"; result: SignupLinkedAccountsResult }
  | { outcome: "remove"; result: RemoveRosterSignupsResult }
  | { outcome: "add_user"; result: SignupLinkedAccountsResult }
  | { outcome: "remove_user"; result: RemoveRosterSignupsResult }
  | { outcome: "missing_user" }
  | { outcome: "missing_players" }
  | { outcome: "missing_group" }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterSelectionSessionSummary = {
  sessionId: string;
  mode: RosterSelectionMode;
  rosterId: string;
  ownerDiscordUserId: string;
  selectedDiscordUserId: string | null;
  selectedGroupKey: string | null;
};

export type RosterManageCommitResult =
  | {
      outcome: "completed";
      action: RosterManageAction;
      rosterId: string;
      targetRosterId: string | null;
      summary: string;
    }
  | { outcome: "missing_user" }
  | { outcome: "missing_players" }
  | { outcome: "missing_group" }
  | { outcome: "missing_target_roster" }
  | { outcome: "missing_target_group" }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterPostChangeGroupOpenResult =
  | { outcome: "ready"; panel: RosterManagePanel }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "roster_archived"; rosterId: string };

export type RosterPostChangeGroupCommitResult =
  | {
      outcome: "completed";
      rosterId: string;
      currentGroupKey: string | null;
      targetGroupKey: string | null;
      selectedCount: number;
      moveResult: RosterManagerMoveSignupsResult;
      summary: string;
    }
  | { outcome: "missing_roster" }
  | { outcome: "missing_current_group" }
  | { outcome: "missing_target_group" }
  | { outcome: "missing_players" }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterPostChangeGroupCancelResult =
  | { outcome: "cancelled" }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterPostChangeRosterOpenResult =
  | { outcome: "ready"; panel: RosterManagePanel }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "roster_archived"; rosterId: string };

export type RosterPostChangeRosterCommitResult =
  | {
      outcome: "completed";
      sourceRosterId: string;
      targetRosterId: string;
      targetGroupKey: string | null;
      selectedCount: number;
      changeResult: ChangeRosterSignupsResult;
      summary: string;
    }
  | { outcome: "missing_source_roster" }
  | { outcome: "missing_target_roster" }
  | { outcome: "missing_target_group" }
  | { outcome: "missing_players" }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterPostChangeRosterCancelResult =
  | { outcome: "cancelled" }
  | { outcome: "session_not_found" }
  | { outcome: "forbidden" };

export type RosterSignupView = {
  roster: RosterRecord;
  guildDisplayColumns?: string[] | null;
  clanDisplayName: string | null;
  clanLeagueLabel: string | null;
  groups: Array<
    RosterGroupRecord & {
      signupCount: number;
    }
  >;
  signups: RosterSignupViewRecord[];
  totalSignupCount: number;
};

export type RosterSummaryRecord = RosterRecord & {
  groupCount: number;
  signupCount: number;
};

export type RosterUserSignupListSignupRecord = {
  playerTag: string;
  playerName: string | null;
  townHall: number | null;
  signedUpAt: Date;
};

export type RosterUserSignupListGroupRecord = RosterGroupRecord & {
  signups: RosterUserSignupListSignupRecord[];
};

export type RosterUserSignupListSectionRecord = {
  roster: RosterRecord;
  clanName: string | null;
  groups: RosterUserSignupListGroupRecord[];
};

export type RosterUserSignupListResult = {
  discordUserId: string;
  linkedAccountCount: number;
  signupCount: number;
  sections: RosterUserSignupListSectionRecord[];
};

const ROSTER_RECORD_SELECT = {
  id: true,
  guildId: true,
  rosterType: true,
  rosterCategory: true,
  title: true,
  clanTag: true,
  startsAt: true,
  endsAt: true,
  visitorSignupOpensAt: true,
  timezone: true,
  displayTimezone: true,
  maxMembers: true,
  maxAccountsPerUser: true,
  minTownhall: true,
  maxTownhall: true,
  minimumWeight: true,
  maximumWeight: true,
  requiredSignupRoleId: true,
  noRoleSignupLimit: true,
  rosterRoleId: true,
  allowMultiSignup: true,
  sortBy: true,
  displayColumns: true,
  topWarWeightSize: true,
  importMembers: true,
  postButtonMode: true,
  lifecycleState: true,
  postedChannelId: true,
  postedMessageId: true,
  postedContinuationMessageIds: true,
  postedMessageUrl: true,
  postedAt: true,
  createdByDiscordUserId: true,
  updatedByDiscordUserId: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type CreateRosterInput = {
  guildId: string;
  rosterType: string;
  title?: string | null;
  name?: string | null;
  clanTag?: string | null;
  rosterCategory?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  visitorSignupOpensAt?: Date | null;
  timezone?: string | null;
  displayTimezone?: string | null;
  maxMembers?: number | null;
  maxAccountsPerUser?: number | null;
  minTownhall?: number | null;
  maxTownhall?: number | null;
  minimumWeight?: number | null;
  maximumWeight?: number | null;
  requiredSignupRoleId?: string | null;
  noRoleSignupLimit?: number | null;
  rosterRoleId?: string | null;
  allowMultiSignup?: boolean | null;
  sortBy?: string | null;
  displayColumns?: string[] | null;
  topWarWeightSize?: number | null;
  importMembers?: boolean | null;
  lifecycleState?: RosterLifecycleState;
  createdByDiscordUserId?: string | null;
  updatedByDiscordUserId?: string | null;
  groups?: RosterGroupSeed[];
  cocService?: CoCService | null;
  /** Unique per season publication; a second create with the same key fails. */
  seasonPublishKey?: string | null;
};

export type SignupLinkedAccountsResult = (
  | {
      outcome: "created";
      rosterId: string;
      groupKey: string;
      groupName: string;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "roster_full";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "account_limit_exceeded";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "townhall_unavailable";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "townhall_out_of_range";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "minimum_weight_unavailable";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      minimumWeight: number;
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "minimum_weight_below_minimum";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      minimumWeight: number;
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "maximum_weight_exceeded";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      maximumWeight: number;
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "roster_settings_changed";
      rosterId: string;
      groupKey: string;
      groupName: string;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
    }
  | {
      outcome: "roster_conflict";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      conflictingRosterIds: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "cwl_roster_conflict";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      conflictingAccounts: Array<RosterAccountIdentity & { conflictingRosterId: string; conflictingRosterTitle: string }>;
      conflictingRosterIds: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "no_linked_accounts";
      rosterId: string;
      groupKey: string;
      groupName: string;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "already_signed_up";
      rosterId: string;
      groupKey: string;
      groupName: string;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "roster_not_found";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "roster_closed";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "signup_role_required";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
      requiredSignupRoleId: string;
      noRoleSignupLimit: number;
      currentNoRoleSignupCount: number;
      remainingNoRoleSignupSlots: number;
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "roster_archived";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
  | {
      outcome: "group_not_found";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      linkedTags: string[];
      createdTags: string[];
      createdAccounts: RosterAccountIdentity[];
      duplicateTags: string[];
      missingLinkedTags: string[];
      eligibilityIssues?: RosterSignupEligibilityIssue[];
    }
) & { warnings?: string[] };

export type RemoveRosterSignupsResult =
  | {
      outcome: "removed";
      rosterId: string;
      removedTags: string[];
      removedAccounts: RosterAccountIdentity[];
      ignoredTags: string[];
      notOwnedTags: string[];
    }
  | {
      outcome: "nothing_removed";
      rosterId: string;
      removedTags: string[];
      removedAccounts: RosterAccountIdentity[];
      ignoredTags: string[];
      notOwnedTags: string[];
    }
  | {
      outcome: "roster_not_found";
      rosterId: string;
      removedTags: string[];
      removedAccounts: RosterAccountIdentity[];
      ignoredTags: string[];
      notOwnedTags: string[];
    }
  | {
      outcome: "roster_archived";
      rosterId: string;
      removedTags: string[];
      removedAccounts: RosterAccountIdentity[];
      ignoredTags: string[];
      notOwnedTags: string[];
    };

export type RosterChangeRosterIdentity = RosterAccountIdentity & {
  targetGroupKey: string;
  targetGroupName: string;
};

export type ChangeRosterSignupsResult = (
  | {
      outcome: "changed";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "nothing_changed";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "roster_not_found";
      sourceRosterId: string;
      targetRosterId: string;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "target_roster_not_found";
      sourceRosterId: string;
      targetRosterId: string;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "same_roster";
      sourceRosterId: string;
      targetRosterId: string;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "source_roster_archived";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "target_roster_archived";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "target_group_not_found";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetGroupKey: string;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "roster_full";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "account_limit_exceeded";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "townhall_unavailable";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "townhall_out_of_range";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
  | {
      outcome: "roster_conflict";
      sourceRosterId: string;
      sourceRosterTitle: string;
      targetRosterId: string;
      targetRosterTitle: string;
      targetRosterClanTag: string | null;
      targetRosterClanName: string | null;
      targetGroupKey: string | null;
      targetGroupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      movedAccounts: RosterChangeRosterIdentity[];
      duplicateTags: string[];
      missingTags: string[];
      blockedTags: string[];
      blockedAccounts: RosterAccountIdentity[];
    }
) & { warnings?: string[] };

export type RosterLifecycleUpdateResult =
  | {
      outcome: "updated";
      rosterId: string;
      lifecycleState: RosterLifecycleState;
    }
  | {
      outcome: "roster_not_found";
      rosterId: string;
    };

export type RosterManagerMoveSignupsResult =
  | {
      outcome: "moved";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      duplicateTags: string[];
      missingTags: string[];
    }
  | {
      outcome: "nothing_moved";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      duplicateTags: string[];
      missingTags: string[];
    }
  | {
      outcome: "roster_not_found";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      duplicateTags: string[];
      missingTags: string[];
    }
  | {
      outcome: "roster_archived";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      duplicateTags: string[];
      missingTags: string[];
    }
  | {
      outcome: "group_not_found";
      rosterId: string;
      groupKey: string;
      groupName: string | null;
      requestedTags: string[];
      movedTags: string[];
      duplicateTags: string[];
      missingTags: string[];
    };

export type RosterManagerReadinessView = {
  roster: RosterRecord;
  trackedClanRoster: RosterManagerTrackedClanMemberRecord[];
  signupView: RosterSignupView;
  signedUpButUntracked: RosterSignupViewRecord[];
  unsignedTrackedMembers: RosterManagerTrackedClanMemberRecord[];
};

type RosterManagerTrackedClanMemberRecord = {
  playerTag: string;
  playerName: string;
  townHall: number | null;
  linkedDiscordUserId: string | null;
  linkedDiscordUsername: string | null;
};

function normalizeRosterType(input: string): string {
  return String(input ?? "")
    .trim()
    .toUpperCase();
}

function isSupportedRosterType(input: string): boolean {
  return input === "CWL" || input === "FWA";
}

function normalizeRosterCategory(input: string | null | undefined): string | null {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizeRosterTitle(input: string): string {
  return String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeRosterText(input: string | null | undefined): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

function formatRosterSignupConflictTitle(input: string | null | undefined): string {
  const normalized = normalizeRosterText(input ?? null);
  if (!normalized) {
    return "Another CWL roster";
  }
  const maxLength = 56;
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1).trimEnd()}…` : normalized;
}

function isTagLikeRosterPlayerName(input: string | null | undefined): boolean {
  const normalized = normalizeRosterText(input ?? null);
  if (!normalized) {
    return false;
  }
  return Boolean(normalizePlayerTag(normalized));
}

function isUsableRosterPlayerName(input: string | null | undefined): boolean {
  const normalized = normalizeRosterText(input ?? null);
  return normalized !== null && !isTagLikeRosterPlayerName(normalized);
}

function resolveBestRosterPlayerName(input: {
  playerTag: string;
  rosterPlayerName?: string | null;
  playerCurrentName?: string | null;
  fwaPlayerName?: string | null;
  snapshotPlayerName?: string | null;
  playerLinkPlayerName?: string | null;
}): string {
  const candidates = [
    input.rosterPlayerName,
    input.playerCurrentName,
    input.fwaPlayerName,
    input.snapshotPlayerName,
    input.playerLinkPlayerName,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeRosterText(candidate ?? null);
    if (!normalized) {
      continue;
    }
    if (isTagLikeRosterPlayerName(normalized)) {
      continue;
    }
    return normalized;
  }
  return normalizeRosterText(input.playerTag) ?? input.playerTag;
}

function normalizeRosterInt(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Purpose: validate the explicit top-weight display size; null keeps the display off. */
function normalizeRosterTopWarWeightSize(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Number(input);
  if (!ROSTER_TOP_WAR_WEIGHT_SIZES.includes(value as (typeof ROSTER_TOP_WAR_WEIGHT_SIZES)[number])) {
    throw new Error("Top war weight display size must be Off, 15, or 30.");
  }
  return value;
}

/** Purpose: validate a configured account-weight bound without silently coercing invalid values. */
function normalizeRosterWeightBound(input: unknown, fieldName: string): number | null {
  if (input === null || input === undefined) return null;
  const value = Number(input);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${fieldName} must be a whole account weight from 1 to 2147483647.`);
  }
  return value;
}

/** Purpose: enforce the inclusive minimum/maximum range invariant for roster settings. */
function validateRosterWeightBounds(minimumWeight: number | null, maximumWeight: number | null): void {
  if (minimumWeight !== null && maximumWeight !== null && minimumWeight > maximumWeight) {
    throw new Error("Minimum account weight cannot be greater than maximum account weight.");
  }
}

/** Purpose: normalize a delayed-signup role id list while preserving stable order. */
function normalizeRosterDelayedSignupRoleIds(input: readonly string[] | null | undefined): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const value of Array.isArray(input) ? input : []) {
    const roleId = String(value ?? "").trim();
    if (!roleId || seen.has(roleId)) {
      continue;
    }
    seen.add(roleId);
    normalized.push(roleId);
  }

  return normalized;
}

/** Purpose: validate a policy date and keep the original Date object for comparisons. */
function normalizeRosterPolicyDate(input: Date | null | undefined, fieldName: string): Date | null {
  if (input === null || input === undefined) {
    return null;
  }
  if (!(input instanceof Date) || Number.isNaN(input.getTime())) {
    throw new Error(`${fieldName} must be a valid Date.`);
  }
  return input;
}

/** Purpose: evaluate the delayed-signup eligibility policy from already-resolved facts. */
export function evaluateRosterDelayedSignupPolicy(
  input: RosterDelayedSignupPolicyInput,
): RosterDelayedSignupPolicyResult {
  const openingTime = normalizeRosterPolicyDate(
    input.visitorSignupOpensAt,
    "visitorSignupOpensAt",
  );
  if (!openingTime) {
    return {
      allowed: true,
      reason: "no_opening_time",
    };
  }

  const currentTime = normalizeRosterPolicyDate(
    input.now ?? new Date(),
    "now",
  );
  if (!currentTime) {
    throw new Error("now must be a valid Date.");
  }

  if (currentTime.getTime() >= openingTime.getTime()) {
    return {
      allowed: true,
      reason: "opening_reached",
    };
  }

  const delayedSignupRoleIds = normalizeRosterDelayedSignupRoleIds(input.delayedSignupRoleIds);
  const actorRoleIds = normalizeRosterDelayedSignupRoleIds(input.actorRoleIds);
  const allianceMemberRoleIds = normalizeRosterDelayedSignupRoleIds(input.allianceMemberRoleIds);

  if (delayedSignupRoleIds.length === 0) {
    return {
      allowed: true,
      reason: "no_delayed_roles",
    };
  }

  if (input.hasManagerBypass) {
    return {
      allowed: true,
      reason: "manager_bypass",
    };
  }

  if (allianceMemberRoleIds.some((roleId) => actorRoleIds.includes(roleId))) {
    return {
      allowed: true,
      reason: "alliance_member",
    };
  }

  if (!delayedSignupRoleIds.some((roleId) => actorRoleIds.includes(roleId))) {
    return {
      allowed: true,
      reason: "not_delayed_role",
    };
  }

  return {
    allowed: false,
    reason: "delayed_signup_not_open",
    visitorSignupOpensAt: openingTime,
  };
}

function isRosterTownHallGated(roster: { minTownhall: number | null; maxTownhall: number | null }): boolean {
  return normalizeRosterInt(roster.minTownhall) !== null || normalizeRosterInt(roster.maxTownhall) !== null;
}

export const ROSTER_SORT_BY = {
  SIGNED_UP_AT: "signed_up_at",
  PLAYER_NAME: "player_name",
  PLAYER_TAG: "player_tag",
  DISCORD_USER: "discord_user",
  DISCORD_NAME: "discord_name",
  DISCORD_USERNAME: "discord_username",
  TOWNHALL: "townhall",
  TOWNHALL_LEVEL: "townhall_level",
  WEIGHT: "weight",
  CLAN_NAME: "clan_name",
  TROPHIES: "trophies",
} as const;

export type RosterSortBy = (typeof ROSTER_SORT_BY)[keyof typeof ROSTER_SORT_BY];

function normalizeRosterSortBy(input: string | null | undefined): RosterSortBy | null {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  if (
    normalized === ROSTER_SORT_BY.SIGNED_UP_AT ||
    normalized === ROSTER_SORT_BY.PLAYER_NAME ||
    normalized === ROSTER_SORT_BY.PLAYER_TAG ||
    normalized === ROSTER_SORT_BY.DISCORD_USER ||
    normalized === ROSTER_SORT_BY.DISCORD_NAME ||
    normalized === ROSTER_SORT_BY.DISCORD_USERNAME ||
    normalized === ROSTER_SORT_BY.TOWNHALL ||
    normalized === ROSTER_SORT_BY.TOWNHALL_LEVEL ||
    normalized === ROSTER_SORT_BY.WEIGHT ||
    normalized === ROSTER_SORT_BY.CLAN_NAME ||
    normalized === ROSTER_SORT_BY.TROPHIES
  ) {
    return normalized;
  }
  return null;
}

export const ROSTER_DISPLAY_COLUMNS = {
  TH_LEVEL: "th_level",
  TOWNHALL_ICONS: "townhall_icons",
  INDEX: "index",
  DISCORD_NAME: "discord_name",
  DISCORD_USERNAME: "discord_username",
  DISCORD_USER_ID: "discord_user_id",
  PLAYER_NAME: "player_name",
  PLAYER_TAG: "player_tag",
  CLAN_NAME: "clan_name",
  TROPHIES: "trophies",
  WEIGHT: "weight",
  WEIGHT_SOURCE: "weight_source",
  WEIGHT_AGE: "weight_age",
} as const;

export type RosterDisplayColumn = (typeof ROSTER_DISPLAY_COLUMNS)[keyof typeof ROSTER_DISPLAY_COLUMNS];

export const ROSTER_DISPLAY_COLUMN_ORDER: readonly RosterDisplayColumn[] = [
  ROSTER_DISPLAY_COLUMNS.TH_LEVEL,
  ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS,
  ROSTER_DISPLAY_COLUMNS.INDEX,
  ROSTER_DISPLAY_COLUMNS.DISCORD_NAME,
  ROSTER_DISPLAY_COLUMNS.DISCORD_USERNAME,
  ROSTER_DISPLAY_COLUMNS.DISCORD_USER_ID,
  ROSTER_DISPLAY_COLUMNS.PLAYER_NAME,
  ROSTER_DISPLAY_COLUMNS.PLAYER_TAG,
  ROSTER_DISPLAY_COLUMNS.CLAN_NAME,
  ROSTER_DISPLAY_COLUMNS.TROPHIES,
  ROSTER_DISPLAY_COLUMNS.WEIGHT,
  ROSTER_DISPLAY_COLUMNS.WEIGHT_SOURCE,
  ROSTER_DISPLAY_COLUMNS.WEIGHT_AGE,
] as const;

export const ROSTER_DEFAULT_DISPLAY_COLUMNS: readonly RosterDisplayColumn[] = [
  ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS,
  ROSTER_DISPLAY_COLUMNS.DISCORD_USERNAME,
  ROSTER_DISPLAY_COLUMNS.PLAYER_NAME,
  ROSTER_DISPLAY_COLUMNS.PLAYER_TAG,
];

const ROSTER_DISPLAY_COLUMN_SET = new Set<string>(ROSTER_DISPLAY_COLUMN_ORDER);

export type RosterDisplayColumnsResolutionSource =
  | "roster_override"
  | "server_override"
  | "built_in";

export type RosterDisplayColumnsResolution = {
  columns: RosterDisplayColumn[];
  source: RosterDisplayColumnsResolutionSource;
};

function normalizeRosterDisplayColumn(input: string | null | undefined): RosterDisplayColumn | null {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  return ROSTER_DISPLAY_COLUMN_SET.has(normalized) ? (normalized as RosterDisplayColumn) : null;
}

function normalizeRosterDisplayColumns(input: string[] | null | undefined): RosterDisplayColumn[] | null {
  const normalized: RosterDisplayColumn[] = [];
  const seen = new Set<RosterDisplayColumn>();
  for (const value of Array.isArray(input) ? input : []) {
    const column = normalizeRosterDisplayColumn(value);
    if (!column || seen.has(column)) {
      return null;
    }
    seen.add(column);
    normalized.push(column);
  }
  if (normalized.length <= 0) {
    return null;
  }
  return normalized;
}

function parseRosterDisplayColumns(input: string | null | undefined): RosterDisplayColumn[] | null {
  const raw = normalizeRosterText(input ?? null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return normalizeRosterDisplayColumns(parsed.map((value) => String(value ?? "")));
  } catch {
    return null;
  }
}

function serializeRosterDisplayColumns(input: string[] | null | undefined): string | null {
  const normalized = normalizeRosterDisplayColumns(input);
  return normalized ? JSON.stringify(normalized) : null;
}

export function parseRosterDisplayColumnsInput(
  input: string | null | undefined,
): { ok: true; columns: RosterDisplayColumn[] } | { ok: false; error: string } {
  const raw = normalizeRosterText(input ?? null);
  if (!raw) {
    return {
      ok: false,
      error: "Columns cannot be empty. Use /roster show to view the valid column keys.",
    };
  }

  const seen = new Set<RosterDisplayColumn>();
  const columns: RosterDisplayColumn[] = [];
  for (const token of raw.split(",")) {
    const normalizedToken = String(token ?? "")
      .trim()
      .toLowerCase();
    if (!normalizedToken) {
      return {
        ok: false,
        error: "Columns cannot contain empty entries. Use /roster show to view the valid column keys.",
      };
    }
    const column = normalizeRosterDisplayColumn(normalizedToken);
    if (!column) {
      return {
        ok: false,
        error: `Unknown roster column key "${normalizedToken}". Use /roster show to view the valid column keys.`,
      };
    }
    if (seen.has(column)) {
      return {
        ok: false,
        error: `Duplicate roster column key "${column}". Use /roster show to view the valid column keys.`,
      };
    }
    seen.add(column);
    columns.push(column);
  }

  if (columns.length <= 0) {
    return {
      ok: false,
      error: "Columns cannot be empty. Use /roster show to view the valid column keys.",
    };
  }

  return {
    ok: true,
    columns,
  };
}

export function resolveRosterDisplayColumns(input: {
  rosterDisplayColumns?: string[] | null;
  guildDisplayColumns?: string[] | null;
}): RosterDisplayColumnsResolution {
  const rosterColumns = normalizeRosterDisplayColumns(input.rosterDisplayColumns ?? null);
  if (rosterColumns) {
    return {
      columns: rosterColumns,
      source: "roster_override",
    };
  }

  const guildColumns = normalizeRosterDisplayColumns(input.guildDisplayColumns ?? null);
  if (guildColumns) {
    return {
      columns: guildColumns,
      source: "server_override",
    };
  }

  return {
    columns: [...ROSTER_DEFAULT_DISPLAY_COLUMNS],
    source: "built_in",
  };
}

function normalizeRosterRoleId(input: string | null | undefined): string | null {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return null;
  const raw = trimmed
    .replace(/^<@&/, "")
    .replace(/>$/, "")
    .trim();
  return /^\d{15,22}$/.test(raw) ? raw : null;
}

function normalizeRosterNonNegativeInt(input: number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  const parsed = Math.trunc(Number(input));
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

/** Purpose: accept only valid roster timestamp values while preserving explicit null clears. */
function normalizeRosterDate(input: Date | null | undefined, fieldName: string): Date | null {
  if (input === null || input === undefined) {
    return null;
  }
  if (!(input instanceof Date) || Number.isNaN(input.getTime())) {
    throw new Error(`${fieldName} must be a valid Date.`);
  }
  return input;
}

export function buildRosterSignupRoleRequirementLines(input: {
  requiredSignupRoleId: string | null;
  noRoleSignupLimit: number | null | undefined;
}): string[] {
  const requiredRoleId = normalizeRosterRoleId(input.requiredSignupRoleId);
  if (!requiredRoleId) {
    return ["Required role: none"];
  }
  const limit = Math.max(0, Math.trunc(Number(input.noRoleSignupLimit ?? 0)) || 0);
  return [
    `Required role: <@&${requiredRoleId}>`,
    `No-role allowance: ${limit}`,
  ];
}

async function resolveDiscordMemberRoleIds(input: {
  discordClient?: Client | null;
  guildId: string;
  userId: string;
}): Promise<string[]> {
  const client = input.discordClient ?? null;
  if (!client) return [];
  const guild = await client.guilds.fetch(input.guildId).catch(() => null);
  if (!guild) return [];
  const member = await guild.members.fetch(input.userId).catch(() => null);
  if (!member) return [];
  return [...member.roles.cache.keys()];
}

async function countRosterSignupRowsWithoutRequiredRole(input: {
  rosterId: string;
  guildId: string;
  requiredSignupRoleId: string;
  discordClient?: Client | null;
}): Promise<number> {
  const rosterSignups = await prisma.rosterSignup.findMany({
    where: {
      rosterId: input.rosterId,
    },
    select: {
      discordUserId: true,
    },
  });
  if (rosterSignups.length <= 0) {
    return 0;
  }

  const countsByUserId = new Map<string, number>();
  for (const signup of rosterSignups) {
    const discordUserId = normalizeDiscordUserId(signup.discordUserId);
    if (!discordUserId) continue;
    countsByUserId.set(discordUserId, (countsByUserId.get(discordUserId) ?? 0) + 1);
  }
  if (countsByUserId.size <= 0) {
    return 0;
  }

  const memberRoleCache = new Map<string, boolean>();
  let noRoleCount = 0;
  for (const [discordUserId, signupCount] of countsByUserId.entries()) {
    let memberHasRequiredRole = memberRoleCache.get(discordUserId);
    if (memberHasRequiredRole === undefined) {
      const roleIds = await resolveDiscordMemberRoleIds({
        discordClient: input.discordClient ?? null,
        guildId: input.guildId,
        userId: discordUserId,
      });
      memberHasRequiredRole = roleIds.includes(input.requiredSignupRoleId);
      memberRoleCache.set(discordUserId, memberHasRequiredRole);
    }
    if (!memberHasRequiredRole) {
      noRoleCount += signupCount;
    }
  }

  return noRoleCount;
}

const ROSTER_CREATE_EDIT_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/;

export function parseRosterDateTimeInTimeZone(input: string, timeZone: string): Date | null {
  const normalizedTimeZone = normalizeRosterDisplayTimezone(timeZone);
  if (!normalizedTimeZone) return null;
  const normalizedInput = String(input ?? "").trim();
  if (!ROSTER_CREATE_EDIT_DATE_TIME_PATTERN.test(normalizedInput)) return null;

  const [datePart, timePart] = normalizedInput.split(/\s+/g);
  const [year, month, day] = datePart.split("-").map((value) => Number(value));
  const [hour, minute] = timePart.split(":").map((value) => Number(value));
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute)
  ) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  const epochSeconds = toEpochSeconds(year, month, day, hour, minute, normalizedTimeZone);
  const parsed = new Date(epochSeconds * 1000);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed;
}

function normalizeRosterGroupKey(input: string): string {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeRosterDisplayTimezone(input: string | null | undefined): string | null {
  const normalized = normalizeSyncTimeZone(input ?? null);
  return normalized;
}

function buildRosterStateLabel(state: RosterLifecycleState): string {
  if (state === ROSTER_LIFECYCLE_STATE.ACTIVE) return "Active";
  if (state === ROSTER_LIFECYCLE_STATE.CLOSED) return "Closed";
  if (state === ROSTER_LIFECYCLE_STATE.ARCHIVED) return "Archived";
  return "Open";
}

function isRosterAcceptingSignups(state: RosterLifecycleState): boolean {
  return state === ROSTER_LIFECYCLE_STATE.OPEN || state === ROSTER_LIFECYCLE_STATE.ACTIVE;
}

/** Purpose: determine whether a roster currently accepts public self-service signups. */
export function isRosterSignupWindowOpen(
  roster: Pick<RosterRecord, "lifecycleState" | "endsAt">,
  now: Date = new Date(),
): boolean {
  if (!isRosterAcceptingSignups(roster.lifecycleState)) {
    return false;
  }

  const currentTime = normalizeRosterPolicyDate(now, "now");
  if (!currentTime) {
    throw new Error("now must be a valid Date.");
  }
  const endsAt = normalizeRosterPolicyDate(roster.endsAt, "endsAt");
  return !endsAt || endsAt.getTime() > currentTime.getTime();
}

function isRosterArchived(state: RosterLifecycleState): boolean {
  return state === ROSTER_LIFECYCLE_STATE.ARCHIVED;
}

function isRosterConflictEligible(state: RosterLifecycleState): boolean {
  return ROSTER_CONFLICT_LIFECYCLE_STATES.includes(state);
}

function canManagerMutateRoster(state: RosterLifecycleState): boolean {
  return !isRosterArchived(state);
}

function sortRosterSignupsForRoster(
  signups: RosterSignupViewRecord[],
  sortBy: string | null | undefined,
): RosterSignupViewRecord[] {
  const normalizedSortBy = normalizeRosterSortBy(sortBy) ?? ROSTER_SORT_BY.SIGNED_UP_AT;
  const signupsCopy = [...signups];
  signupsCopy.sort((left, right) => {
    if (normalizedSortBy === ROSTER_SORT_BY.PLAYER_NAME) {
      return (
        String(left.playerName ?? left.playerTag).localeCompare(String(right.playerName ?? right.playerTag)) ||
        left.playerTag.localeCompare(right.playerTag)
      );
    }
    if (normalizedSortBy === ROSTER_SORT_BY.PLAYER_TAG) {
      return left.playerTag.localeCompare(right.playerTag);
    }
    if (normalizedSortBy === ROSTER_SORT_BY.DISCORD_USER) {
      return (
        String(left.discordUserId ?? "").localeCompare(String(right.discordUserId ?? "")) ||
        left.playerTag.localeCompare(right.playerTag)
      );
    }
    if (normalizedSortBy === ROSTER_SORT_BY.DISCORD_NAME) {
      return (
        String(left.discordDisplayName ?? left.discordUsername ?? left.discordUserId ?? "").localeCompare(
          String(right.discordDisplayName ?? right.discordUsername ?? right.discordUserId ?? ""),
        ) || left.playerTag.localeCompare(right.playerTag)
      );
    }
    if (normalizedSortBy === ROSTER_SORT_BY.DISCORD_USERNAME) {
      return (
        String(left.discordUsername ?? left.discordUserId ?? "").localeCompare(
          String(right.discordUsername ?? right.discordUserId ?? ""),
        ) || left.playerTag.localeCompare(right.playerTag)
      );
    }
    if (normalizedSortBy === ROSTER_SORT_BY.TOWNHALL || normalizedSortBy === ROSTER_SORT_BY.TOWNHALL_LEVEL) {
      const leftTownHall = Number(left.townHall ?? 0);
      const rightTownHall = Number(right.townHall ?? 0);
      return rightTownHall - leftTownHall || left.playerTag.localeCompare(right.playerTag);
    }
    if (normalizedSortBy === ROSTER_SORT_BY.WEIGHT) {
      const leftWeight = Number(left.weight ?? -1);
      const rightWeight = Number(right.weight ?? -1);
      return rightWeight - leftWeight || left.playerTag.localeCompare(right.playerTag);
    }
    if (normalizedSortBy === ROSTER_SORT_BY.CLAN_NAME) {
      return (
        String(left.clanName ?? left.clanTag ?? "").localeCompare(String(right.clanName ?? right.clanTag ?? "")) ||
        left.playerTag.localeCompare(right.playerTag)
      );
    }
    if (normalizedSortBy === ROSTER_SORT_BY.TROPHIES) {
      const leftTrophies = Number(left.trophies ?? -1);
      const rightTrophies = Number(right.trophies ?? -1);
      return rightTrophies - leftTrophies || left.playerTag.localeCompare(right.playerTag);
    }
    return (
      left.signedUpAt.getTime() - right.signedUpAt.getTime() ||
      left.playerTag.localeCompare(right.playerTag)
    );
  });
  return signupsCopy;
}

type RosterRecordLike = {
  id: string;
  guildId: string;
  rosterType: string;
  rosterCategory: string | null;
  title: string;
  clanTag: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
  visitorSignupOpensAt: Date | null;
  timezone: string;
  displayTimezone: string | null;
  maxMembers: number | null;
  maxAccountsPerUser: number | null;
  minTownhall: number | null;
  maxTownhall: number | null;
  minimumWeight: number | null;
  maximumWeight: number | null;
  requiredSignupRoleId: string | null;
  noRoleSignupLimit: number;
  rosterRoleId: string | null;
  allowMultiSignup: boolean;
  sortBy: string | null;
  displayColumns: string | null;
  topWarWeightSize?: number | null;
  importMembers: boolean;
  postButtonMode: string;
  lifecycleState: string;
  postedChannelId: string | null;
  postedMessageId: string | null;
  postedContinuationMessageIds?: string[];
  postedMessageUrl: string | null;
  postedAt: Date | null;
  createdByDiscordUserId: string | null;
  updatedByDiscordUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function mapRosterRecord(row: RosterRecordLike): RosterRecord {
  return {
    id: row.id,
    guildId: row.guildId,
    rosterType: row.rosterType,
    rosterCategory: row.rosterCategory,
    title: row.title,
    clanTag: row.clanTag,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    visitorSignupOpensAt: row.visitorSignupOpensAt ?? null,
    timezone: row.timezone,
    displayTimezone: row.displayTimezone,
    maxMembers: row.maxMembers,
    maxAccountsPerUser: row.maxAccountsPerUser,
    minTownhall: row.minTownhall,
    maxTownhall: row.maxTownhall,
    minimumWeight: normalizeRosterInt((row as { minimumWeight?: unknown }).minimumWeight ?? null),
    maximumWeight: normalizeRosterInt((row as { maximumWeight?: unknown }).maximumWeight ?? null),
    requiredSignupRoleId: row.requiredSignupRoleId,
    noRoleSignupLimit: Number.isFinite(Number(row.noRoleSignupLimit)) ? Math.max(0, Math.trunc(Number(row.noRoleSignupLimit))) : 0,
    rosterRoleId: row.rosterRoleId,
    allowMultiSignup: row.allowMultiSignup,
    sortBy: row.sortBy,
    displayColumns: parseRosterDisplayColumns(row.displayColumns),
    topWarWeightSize: normalizeRosterTopWarWeightSize(row.topWarWeightSize ?? null),
    importMembers: row.importMembers,
    postButtonMode: row.postButtonMode,
    lifecycleState: row.lifecycleState as RosterLifecycleState,
    postedChannelId: row.postedChannelId,
    postedMessageId: row.postedMessageId,
    postedContinuationMessageIds: Array.isArray((row as { postedContinuationMessageIds?: unknown }).postedContinuationMessageIds)
      ? (row as { postedContinuationMessageIds: unknown[] }).postedContinuationMessageIds.map(String)
      : [],
    postedMessageUrl: row.postedMessageUrl,
    postedAt: row.postedAt,
    createdByDiscordUserId: row.createdByDiscordUserId,
    updatedByDiscordUserId: row.updatedByDiscordUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRosterSummaryRecord(
  row: RosterRecordLike & { _count: { groups: number; signups: number } },
): RosterSummaryRecord {
  const roster = mapRosterRecord(row);
  return {
    ...roster,
    groupCount: row._count.groups,
    signupCount: row._count.signups,
  };
}

function compareRosterUserSignupSections(
  left: RosterUserSignupListSectionRecord,
  right: RosterUserSignupListSectionRecord,
): number {
  const leftStart = left.roster.startsAt ? left.roster.startsAt.getTime() : Number.MAX_SAFE_INTEGER;
  const rightStart = right.roster.startsAt ? right.roster.startsAt.getTime() : Number.MAX_SAFE_INTEGER;
  if (leftStart !== rightStart) {
    return leftStart - rightStart;
  }

  const titleCompare = left.roster.title.localeCompare(right.roster.title, undefined, { sensitivity: "base" });
  if (titleCompare !== 0) {
    return titleCompare;
  }

  const leftClanLabel = normalizeRosterText(left.clanName ?? null) ?? normalizeClanTag(left.roster.clanTag ?? "") ?? "";
  const rightClanLabel = normalizeRosterText(right.clanName ?? null) ?? normalizeClanTag(right.roster.clanTag ?? "") ?? "";
  const clanCompare = leftClanLabel.localeCompare(rightClanLabel, undefined, { sensitivity: "base" });
  if (clanCompare !== 0) {
    return clanCompare;
  }

  return left.roster.id.localeCompare(right.roster.id);
}

async function resolveRosterClanNameMap(clanTags: string[]): Promise<Map<string, string>> {
  const normalizedTags = [...new Set(clanTags.map((tag) => normalizeClanTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0) {
    return new Map();
  }

  const [trackedRows, raidRows, cwlRows] = await Promise.all([
    prisma.trackedClan.findMany({
      where: { tag: { in: normalizedTags } },
      orderBy: [{ createdAt: "asc" }, { tag: "asc" }],
      select: { tag: true, name: true },
    }),
    prisma.raidTrackedClan.findMany({
      where: {
        clanTag: {
          in: normalizedTags.map((tag) => tag.replace(/^#/, "")),
        },
      },
      orderBy: [{ createdAt: "asc" }, { clanTag: "asc" }],
      select: { clanTag: true, name: true },
    }),
    prisma.cwlTrackedClan.findMany({
      where: { tag: { in: normalizedTags } },
      orderBy: [{ createdAt: "asc" }, { tag: "asc" }],
      select: { tag: true, name: true },
    }),
  ]);

  const clanNameByTag = new Map<string, string>();
  for (const row of trackedRows) {
    const tag = normalizeClanTag(row.tag);
    const name = normalizeRosterText(row.name ?? null);
    if (tag && name && !clanNameByTag.has(tag)) {
      clanNameByTag.set(tag, name);
    }
  }
  for (const row of raidRows) {
    const tag = normalizeClanTag(row.clanTag);
    const name = normalizeRosterText(row.name ?? null);
    if (tag && name && !clanNameByTag.has(tag)) {
      clanNameByTag.set(tag, name);
    }
  }
  for (const row of cwlRows) {
    const tag = normalizeClanTag(row.tag);
    const name = normalizeRosterText(row.name ?? null);
    if (tag && name && !clanNameByTag.has(tag)) {
      clanNameByTag.set(tag, name);
    }
  }

  return clanNameByTag;
}

export async function listRosterSignupsForDiscordUser(input: {
  guildId: string;
  discordUserId: string;
}): Promise<RosterUserSignupListResult> {
  const guildId = String(input.guildId ?? "").trim();
  const discordUserId = normalizeDiscordUserId(input.discordUserId);
  if (!guildId || !discordUserId) {
    return {
      discordUserId: discordUserId ?? "",
      linkedAccountCount: 0,
      signupCount: 0,
      sections: [],
    };
  }

  const linkedAccounts = await listPlayerLinksForDiscordUser({ discordUserId });
  const linkedTags = [...new Set(linkedAccounts.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean))];
  if (linkedTags.length <= 0) {
    return {
      discordUserId,
      linkedAccountCount: 0,
      signupCount: 0,
      sections: [],
    };
  }

  const currentRosterSignups = (await prisma.rosterSignup.findMany({
    where: {
      playerTag: { in: linkedTags },
      roster: {
        guildId,
        lifecycleState: {
          in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.ACTIVE, ROSTER_LIFECYCLE_STATE.CLOSED],
        },
      },
    },
    orderBy: [{ signedUpAt: "asc" }, { playerTag: "asc" }],
    select: {
      id: true,
      rosterId: true,
      groupId: true,
      playerTag: true,
      playerName: true,
      signedUpAt: true,
      roster: {
        select: ROSTER_RECORD_SELECT,
      },
      group: {
        select: {
          id: true,
          key: true,
          name: true,
          description: true,
          sortOrder: true,
        },
      },
    },
  })) as Array<{
    rosterId: string;
    playerTag: string;
    playerName: string | null;
    signedUpAt: Date;
    roster: RosterRecordLike;
    group: {
      id: string;
      key: string;
      name: string;
      description: string | null;
      sortOrder: number;
    } | null;
  }>;

  if (currentRosterSignups.length <= 0) {
    return {
      discordUserId,
      linkedAccountCount: linkedAccounts.length,
      signupCount: 0,
      sections: [],
    };
  }

  const townHallByTag = await loadRosterDisplayTownHallMap({
    clanTag: null,
    playerTags: currentRosterSignups.map((row) => row.playerTag),
  });

  const clanNameByTag = await resolveRosterClanNameMap(
    currentRosterSignups.map((row) => normalizeClanTag(row.roster.clanTag ?? "")).filter(Boolean),
  );

  const sectionByRosterId = new Map<string, RosterUserSignupListSectionRecord>();
  for (const row of currentRosterSignups) {
    const roster = mapRosterRecord(row.roster);
    let section = sectionByRosterId.get(roster.id);
    if (!section) {
      const clanTag = normalizeClanTag(roster.clanTag ?? "") || null;
      section = {
        roster,
        clanName: clanTag ? clanNameByTag.get(clanTag) ?? null : null,
        groups: [],
      };
      sectionByRosterId.set(roster.id, section);
    }

    const groupKey = row.group?.id ?? "__ungrouped__";
    let group = section.groups.find((entry) => entry.id === groupKey) ?? null;
    if (!group) {
      if (row.group) {
        group = {
          id: row.group.id,
          key: row.group.key,
          name: row.group.name,
          description: row.group.description,
          sortOrder: row.group.sortOrder,
          signups: [],
        };
      } else {
        group = {
          id: "__ungrouped__",
          key: "__ungrouped__",
          name: "Ungrouped",
          description: null,
          sortOrder: Number.MAX_SAFE_INTEGER,
          signups: [],
        };
      }
      section.groups.push(group);
    }

    group.signups.push({
      playerTag: normalizePlayerTag(row.playerTag),
      playerName: normalizeRosterText(row.playerName ?? null),
      townHall: townHallByTag.get(normalizePlayerTag(row.playerTag)) ?? null,
      signedUpAt: row.signedUpAt,
    });
  }

  const sections = [...sectionByRosterId.values()]
    .sort(compareRosterUserSignupSections)
    .map((section) => {
      const groups = [...section.groups]
        .sort((left, right) => {
          if (left.sortOrder !== right.sortOrder) {
            return left.sortOrder - right.sortOrder;
          }
          const leftName = normalizeRosterText(left.name ?? null) ?? left.key;
          const rightName = normalizeRosterText(right.name ?? null) ?? right.key;
          const byName = leftName.localeCompare(rightName, undefined, { sensitivity: "base" });
          if (byName !== 0) {
            return byName;
          }
          return left.key.localeCompare(right.key);
        })
        .map((group) => ({
          ...group,
          signups: [...group.signups].sort((left, right) => {
            const leftTime = left.signedUpAt.getTime();
            const rightTime = right.signedUpAt.getTime();
            if (leftTime !== rightTime) {
              return leftTime - rightTime;
            }
            const leftName = normalizeRosterText(left.playerName ?? null) ?? left.playerTag;
            const rightName = normalizeRosterText(right.playerName ?? null) ?? right.playerTag;
            const byName = leftName.localeCompare(rightName, undefined, { sensitivity: "base" });
            if (byName !== 0) {
              return byName;
            }
            return left.playerTag.localeCompare(right.playerTag);
          }),
        }));

      return {
        ...section,
        groups,
      };
    });

  return {
    discordUserId,
    linkedAccountCount: linkedAccounts.length,
    signupCount: currentRosterSignups.length,
    sections,
  };
}

function buildRosterSignupEntryLine(signup: {
  playerName: string | null;
  playerTag: string;
  discordUserId: string | null;
  townHall?: number | null;
}): string {
  const playerLabel = signup.playerName ? `${signup.playerName} \`${signup.playerTag}\`` : `\`${signup.playerTag}\``;
  const userLabel = signup.discordUserId ? ` <@${signup.discordUserId}>` : "";
  const townHallLabel = signup.townHall !== undefined && signup.townHall !== null ? ` TH${signup.townHall}` : "";
  return `- ${playerLabel}${townHallLabel}${userLabel}`;
}

function buildRosterSelectionMenuCustomId(sessionId: string): string {
  return `${ROSTER_SELECTION_PREFIX}:account:${String(sessionId ?? "").trim()}`;
}

function buildRosterSelectionGroupMenuCustomId(sessionId: string): string {
  return `${ROSTER_SELECTION_PREFIX}:group:${String(sessionId ?? "").trim()}`;
}

function buildRosterSelectionActionButtonCustomId(action: "confirm" | "cancel", sessionId: string): string {
  return `${ROSTER_SELECTION_PREFIX}:action:${action}:${String(sessionId ?? "").trim()}`;
}

function buildRosterPostUsersUserSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_USERS_PREFIX}:user:${String(sessionId ?? "").trim()}`;
}

function buildRosterPostUsersPlayerSelectMenuCustomId(sessionId: string, pageIndex: number): string {
  return `${ROSTER_POST_USERS_PREFIX}:players:${Math.max(0, Math.trunc(Number(pageIndex) || 0))}:${String(sessionId ?? "").trim()}`;
}

function buildRosterPostUsersGroupSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_USERS_PREFIX}:group:${String(sessionId ?? "").trim()}`;
}

function buildRosterPostUsersActionButtonCustomId(
  action: "confirm" | "cancel" | "select_group" | "previous_page" | "next_page",
  sessionId: string,
): string {
  return `${ROSTER_POST_USERS_PREFIX}:action:${action}:${String(sessionId ?? "").trim()}`;
}

function buildRosterManageAccountSelectMenuCustomId(sessionId: string, pageIndex: number): string {
  return `${ROSTER_MANAGE_PREFIX}:accounts:${Math.max(0, Math.trunc(Number(pageIndex) || 0))}:${String(sessionId ?? "").trim()}`;
}

function buildRosterManageGroupSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_MANAGE_PREFIX}:group:${String(sessionId ?? "").trim()}`;
}

function buildRosterManageRosterSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_MANAGE_PREFIX}:roster:${String(sessionId ?? "").trim()}`;
}

function buildRosterManageActionButtonCustomId(
  action: "confirm" | "cancel" | "back" | "open_weight",
  sessionId: string,
): string {
  return `${ROSTER_MANAGE_PREFIX}:action:${action}:${String(sessionId ?? "").trim()}`;
}

function buildRosterPingActionButtonCustomId(sessionId: string): string {
  return `${ROSTER_PING_PREFIX}:confirm:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostActionButtonCustomId(action: "refresh" | "signup" | "optout" | "settings", rosterId: string): string {
  return `${ROSTER_POST_ACTION_PREFIX}:${action}:${String(rosterId ?? "").trim()}`;
}

export function buildRosterPostSettingsMenuCustomId(rosterId: string): string {
  return `${ROSTER_POST_SETTINGS_PREFIX}:${String(rosterId ?? "").trim()}`;
}

export function buildRosterPostChangeGroupRosterSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_CHANGE_GROUP_PREFIX}:roster:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeGroupCurrentGroupSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_CHANGE_GROUP_PREFIX}:current_group:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeGroupTargetGroupSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_CHANGE_GROUP_PREFIX}:target_group:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeGroupPlayerSelectMenuCustomId(sessionId: string, pageIndex: number): string {
  return `${ROSTER_POST_CHANGE_GROUP_PREFIX}:players:${String(sessionId ?? "").trim()}:${String(Math.max(0, Math.trunc(pageIndex || 0)))}`;
}

export function buildRosterPostChangeGroupActionButtonCustomId(
  action: "confirm" | "cancel" | "previous_page" | "next_page",
  sessionId: string,
): string {
  return `${ROSTER_POST_CHANGE_GROUP_PREFIX}:action:${action}:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeRosterCurrentRosterSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_CHANGE_ROSTER_PREFIX}:current_roster:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeRosterTargetRosterSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_CHANGE_ROSTER_PREFIX}:target_roster:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeRosterTargetGroupSelectMenuCustomId(sessionId: string): string {
  return `${ROSTER_POST_CHANGE_ROSTER_PREFIX}:target_group:${String(sessionId ?? "").trim()}`;
}

export function buildRosterPostChangeRosterPlayerSelectMenuCustomId(sessionId: string, pageIndex: number): string {
  return `${ROSTER_POST_CHANGE_ROSTER_PREFIX}:players:${String(sessionId ?? "").trim()}:${String(Math.max(0, Math.trunc(pageIndex || 0)))}`;
}

export function buildRosterPostChangeRosterActionButtonCustomId(
  action: "confirm" | "cancel" | "previous_page" | "next_page",
  sessionId: string,
): string {
  return `${ROSTER_POST_CHANGE_ROSTER_PREFIX}:action:${action}:${String(sessionId ?? "").trim()}`;
}

type RosterSelectionSession = {
  sessionId: string;
  mode: RosterSelectionMode;
  rosterId: string;
  rosterTitle: string;
  groupKey: string | null;
  groupName: string | null;
  selectedGroupKey: string | null;
  groupOptions: RosterSelectionOption[];
  ownerDiscordUserId: string;
  createdAtMs: number;
  options: RosterSelectionOption[];
  selectedTags: string[];
  selectedDiscordUserId: string | null;
  selectedDiscordUserLabel: string | null;
  groupPickerVisible: boolean;
  playerPageWindowStart: number;
  emptyStateMessage: string | null;
};

const rosterSelectionSessions = new Map<string, RosterSelectionSession>();

type RosterManageSession = {
  sessionId: string;
  action: RosterManageAction;
  guildId: string;
  rosterId: string;
  rosterTitle: string;
  rosterLifecycleState: RosterLifecycleState;
  rosterClanTag: string | null;
  rosterClanName: string | null;
  ownerDiscordUserId: string;
  selectedDiscordUserId: string;
  selectedDiscordUserLabel: string;
  rosterSignups: RosterSignupViewRecord[];
  selectedPlayerTags: string[];
  selectedGroupKey: string | null;
  selectedTargetRosterId: string | null;
  selectedTargetGroupKey: string | null;
  playerOptions: RosterSelectionOption[];
  blockedPlayerOptions: Array<{ value: string; label: string; reason: string }>;
  groupOptions: RosterSelectionOption[];
  targetRosterOptions: RosterSelectionOption[];
  targetGroupOptions: RosterSelectionOption[];
  playerPageWindowStart: number;
  createdAtMs: number;
};

const rosterManageSessions = new Map<string, RosterManageSession>();

type RosterPostChangeGroupSession = {
  sessionId: string;
  ownerDiscordUserId: string;
  guildId: string;
  currentRosterId: string;
  selectedCurrentRosterId: string;
  selectedCurrentGroupKey: string | null;
  selectedTargetGroupKey: string | null;
  selectedPlayerTags: string[];
  rosterOptions: RosterSelectionOption[];
  groupOptions: RosterSelectionOption[];
  playerOptions: RosterSelectionOption[];
  playerPageWindowStart: number;
  createdAtMs: number;
};

const rosterPostChangeGroupSessions = new Map<string, RosterPostChangeGroupSession>();

type RosterPostChangeRosterBlockedPlayerOption = {
  value: string;
  label: string;
  reason: string;
};

type RosterPostChangeRosterSession = {
  sessionId: string;
  ownerDiscordUserId: string;
  guildId: string;
  sourceRosterId: string;
  selectedCurrentRosterId: string;
  selectedTargetRosterId: string | null;
  selectedTargetGroupKey: string | null;
  selectedPlayerTags: string[];
  currentRosterOptions: RosterSelectionOption[];
  targetRosterOptions: RosterSelectionOption[];
  targetGroupOptions: RosterSelectionOption[];
  eligiblePlayerOptions: RosterSelectionOption[];
  blockedPlayerOptions: RosterPostChangeRosterBlockedPlayerOption[];
  playerPageWindowStart: number;
  createdAtMs: number;
};

const rosterPostChangeRosterSessions = new Map<string, RosterPostChangeRosterSession>();

function pruneExpiredRosterSelectionSessions(nowMs = Date.now()): void {
  for (const [sessionId, session] of rosterSelectionSessions.entries()) {
    if (session.createdAtMs + ROSTER_SELECTION_SESSION_TTL_MS <= nowMs) {
      rosterSelectionSessions.delete(sessionId);
    }
  }
}

function createRosterSelectionSession(input: Omit<RosterSelectionSession, "sessionId" | "createdAtMs">): RosterSelectionSession {
  const session: RosterSelectionSession = {
    ...input,
    sessionId: randomUUID().replace(/-/g, "").slice(0, 18),
    createdAtMs: Date.now(),
  };
  rosterSelectionSessions.set(session.sessionId, session);
  pruneExpiredRosterSelectionSessions();
  return session;
}

function getRosterSelectionSession(sessionId: string): RosterSelectionSession | null {
  pruneExpiredRosterSelectionSessions();
  return rosterSelectionSessions.get(sessionId) ?? null;
}

function deleteRosterSelectionSession(sessionId: string): void {
  rosterSelectionSessions.delete(sessionId);
}

function pruneExpiredRosterManageSessions(nowMs = Date.now()): void {
  for (const [sessionId, session] of rosterManageSessions.entries()) {
    if (session.createdAtMs + ROSTER_SELECTION_SESSION_TTL_MS <= nowMs) {
      rosterManageSessions.delete(sessionId);
    }
  }
}

function createRosterManageSession(input: Omit<RosterManageSession, "sessionId" | "createdAtMs">): RosterManageSession {
  const session: RosterManageSession = {
    ...input,
    sessionId: randomUUID().replace(/-/g, "").slice(0, 18),
    createdAtMs: Date.now(),
  };
  rosterManageSessions.set(session.sessionId, session);
  pruneExpiredRosterManageSessions();
  return session;
}

export function getRosterManageSession(sessionId: string): RosterManageSession | null {
  pruneExpiredRosterManageSessions();
  return rosterManageSessions.get(sessionId) ?? null;
}

function deleteRosterManageSession(sessionId: string): void {
  rosterManageSessions.delete(sessionId);
}

function pruneExpiredRosterPostChangeGroupSessions(nowMs = Date.now()): void {
  for (const [sessionId, session] of rosterPostChangeGroupSessions.entries()) {
    if (session.createdAtMs + ROSTER_SELECTION_SESSION_TTL_MS <= nowMs) {
      rosterPostChangeGroupSessions.delete(sessionId);
    }
  }
}

function createRosterPostChangeGroupSession(
  input: Omit<RosterPostChangeGroupSession, "sessionId" | "createdAtMs">,
): RosterPostChangeGroupSession {
  const session: RosterPostChangeGroupSession = {
    ...input,
    sessionId: randomUUID().replace(/-/g, "").slice(0, 18),
    createdAtMs: Date.now(),
  };
  rosterPostChangeGroupSessions.set(session.sessionId, session);
  pruneExpiredRosterPostChangeGroupSessions();
  return session;
}

function getRosterPostChangeGroupSession(sessionId: string): RosterPostChangeGroupSession | null {
  pruneExpiredRosterPostChangeGroupSessions();
  return rosterPostChangeGroupSessions.get(sessionId) ?? null;
}

function deleteRosterPostChangeGroupSession(sessionId: string): void {
  rosterPostChangeGroupSessions.delete(sessionId);
}

function pruneExpiredRosterPostChangeRosterSessions(nowMs = Date.now()): void {
  for (const [sessionId, session] of rosterPostChangeRosterSessions.entries()) {
    if (session.createdAtMs + ROSTER_SELECTION_SESSION_TTL_MS <= nowMs) {
      rosterPostChangeRosterSessions.delete(sessionId);
    }
  }
}

function createRosterPostChangeRosterSession(
  input: Omit<RosterPostChangeRosterSession, "sessionId" | "createdAtMs">,
): RosterPostChangeRosterSession {
  const session: RosterPostChangeRosterSession = {
    ...input,
    sessionId: randomUUID().replace(/-/g, "").slice(0, 18),
    createdAtMs: Date.now(),
  };
  rosterPostChangeRosterSessions.set(session.sessionId, session);
  pruneExpiredRosterPostChangeRosterSessions();
  return session;
}

function getRosterPostChangeRosterSession(sessionId: string): RosterPostChangeRosterSession | null {
  pruneExpiredRosterPostChangeRosterSessions();
  return rosterPostChangeRosterSessions.get(sessionId) ?? null;
}

function deleteRosterPostChangeRosterSession(sessionId: string): void {
  rosterPostChangeRosterSessions.delete(sessionId);
}

type RosterPingSession = {
  sessionId: string;
  rosterId: string;
  rosterTitle: string;
  clanName: string;
  clanTag: string;
  pingOption: RosterPingOption;
  groupKey: string | null;
  groupName: string | null;
  message: string | null;
  ownerDiscordUserId: string;
  createdAtMs: number;
  targets: RosterPingTargetRecord[];
};

const rosterPingSessions = new Map<string, RosterPingSession>();

function pruneExpiredRosterPingSessions(nowMs = Date.now()): void {
  for (const [sessionId, session] of rosterPingSessions.entries()) {
    if (session.createdAtMs + ROSTER_SELECTION_SESSION_TTL_MS <= nowMs) {
      rosterPingSessions.delete(sessionId);
    }
  }
}

function createRosterPingSession(input: Omit<RosterPingSession, "sessionId" | "createdAtMs">): RosterPingSession {
  const session: RosterPingSession = {
    ...input,
    sessionId: randomUUID().replace(/-/g, "").slice(0, 18),
    createdAtMs: Date.now(),
  };
  rosterPingSessions.set(session.sessionId, session);
  pruneExpiredRosterPingSessions();
  return session;
}

function getRosterPingSession(sessionId: string): RosterPingSession | null {
  pruneExpiredRosterPingSessions();
  return rosterPingSessions.get(sessionId) ?? null;
}

function deleteRosterPingSession(sessionId: string): void {
  rosterPingSessions.delete(sessionId);
}

function buildRosterSelectionDescription(input: {
  mode: RosterSelectionMode;
  rosterTitle: string;
  groupName: string | null;
  selectedTags: string[];
  options: RosterSelectionOption[];
  emptyStateMessage?: string | null;
}): string[] {
  const lines: string[] = [];
  if (input.mode === "signup") {
    lines.push(`Choose a group and linked accounts for ${input.groupName ?? input.rosterTitle}.`);
  } else {
    lines.push(`Select your signup entries to remove from ${input.rosterTitle}.`);
  }
  const selectableCount = input.options.filter((option) => option.selectable !== false).length;
  lines.push(`Selected: ${input.selectedTags.length} / ${selectableCount}`);
  if (input.options.length > 25) {
    lines.push("Showing the first 25 options Discord can display in one select menu.");
  }
  const selectedLines = input.options.filter((option) => input.selectedTags.includes(option.value));
  if (selectedLines.length > 0) {
    lines.push("");
    lines.push("Currently selected:");
    lines.push(
      ...selectedLines.map((option) => `- ${option.label}${option.description ? ` - ${option.description}` : ""}`),
    );
  }
  if (input.emptyStateMessage) {
    lines.push("");
    lines.push(input.emptyStateMessage);
  }
  return lines;
}

function buildRosterManagerSelectionDescription(session: RosterSelectionSession): string[] {
  const lines: string[] = [];
  const isAddMode = session.mode === "add_user";
  const totalPlayerChunks = Math.max(1, Math.ceil(session.options.length / 25));
  const maxWindowStart = Math.max(0, totalPlayerChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const windowEnd = Math.min(totalPlayerChunks, windowStart + ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  lines.push(
    isAddMode ? `Adding Roster Users to ${session.rosterTitle}.` : `Removing Roster Users from ${session.rosterTitle}.`,
  );
  lines.push("1. Select a Discord user.");
  lines.push(
    isAddMode
      ? "2. Select one or more linked players, then choose a roster group."
      : "2. Select one or more linked players to remove.",
  );
  lines.push("3. Confirm when the selection looks right.");
  lines.push("");
  if (session.options.length > 0) {
    const startPlayerIndex = windowStart * 25 + 1;
    const endPlayerIndex = Math.min(session.options.length, windowEnd * 25);
    lines.push(`Showing players ${startPlayerIndex} - ${endPlayerIndex} of ${session.options.length}.`);
    if (totalPlayerChunks > ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT) {
      lines.push("Use Previous and Next to page through linked players.");
    }
  }
  if (session.groupPickerVisible && isAddMode) {
    lines.push("Select a roster group to continue.");
    lines.push(`Selected group: ${session.groupName ?? "none"}`);
    return lines;
  }

  lines.push(`Selected user: ${session.selectedDiscordUserLabel ?? "none"}`);
  lines.push(`Selected group: ${isAddMode ? session.groupName ?? "none" : "n/a"}`);
  lines.push(`Selected players: ${session.selectedTags.length}`);
  if (session.selectedDiscordUserId && session.options.length <= 0) {
    lines.push("No linked player accounts were found for that Discord user.");
    return lines;
  }

  const selectedOptions = session.options.filter((option) => session.selectedTags.includes(option.value));
  if (selectedOptions.length > 0) {
    lines.push("Selected player identities:");
    const visibleSelected = selectedOptions.slice(0, 5);
    for (const option of visibleSelected) {
      lines.push(`- ${option.label}`);
    }
    if (selectedOptions.length > visibleSelected.length) {
      lines.push(`- ...and ${selectedOptions.length - visibleSelected.length} more`);
    }
  } else {
    lines.push("Selected player identities: none");
  }

  if (isAddMode && session.groupOptions.length <= 0) {
    lines.push("No roster groups are available for this roster.");
  }

  return lines;
}

function buildRosterManagerSelectionPlayerSelectRows(session: RosterSelectionSession): ActionRowBuilder<StringSelectMenuBuilder>[] {
  const chunks: Array<RosterSelectionOption[]> = [];
  for (let index = 0; index < session.options.length; index += 25) {
    chunks.push(session.options.slice(index, index + 25));
  }
  const totalChunks = chunks.length;
  const maxWindowStart = Math.max(0, totalChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const visibleChunks = chunks.slice(windowStart, windowStart + ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  const selectedTags = new Set(session.selectedTags);
  if (visibleChunks.length <= 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(buildRosterPostUsersPlayerSelectMenuCustomId(session.sessionId, 0))
      .setPlaceholder("No linked players found")
      .setMinValues(0)
      .setMaxValues(1)
      .setDisabled(true)
      .addOptions([
        {
          label: "No linked players found",
          value: "none",
          description: "Select a different Discord user",
        },
      ]);
    return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)];
  }

  return visibleChunks.map((chunk, pageIndex) => {
    const actualPageIndex = windowStart + pageIndex;
    const start = actualPageIndex * 25 + 1;
    const end = start + chunk.length - 1;
    const select = new StringSelectMenuBuilder()
      .setCustomId(buildRosterPostUsersPlayerSelectMenuCustomId(session.sessionId, actualPageIndex))
      .setPlaceholder(`Select Players [${start} - ${end}]`)
      .setMinValues(0)
      .setMaxValues(Math.max(1, chunk.length))
      .addOptions(
        chunk.map((option) => ({
          label: option.label.slice(0, 100),
          value: option.value,
          description: option.description ? option.description.slice(0, 100) : undefined,
          default: selectedTags.has(option.value),
        })),
      );
    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
  });
}

function isRosterSelectionOptionSelectable(option: RosterSelectionOption): boolean {
  return option.selectable !== false;
}

function buildRosterSelectionInfoSelectRow(
  session: RosterSelectionSession,
  infoOptions: RosterSelectionOption[],
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  if (infoOptions.length <= 0) {
    return null;
  }
  const visibleOptions = infoOptions.slice(0, 25);
  const select = new StringSelectMenuBuilder()
    .setCustomId(`roster-selection:weight-info:${String(session.sessionId ?? "").trim()}`)
    .setPlaceholder("Minimum weight status")
    .setMinValues(0)
    .setMaxValues(Math.max(1, visibleOptions.length))
    .setDisabled(true)
    .addOptions(
      visibleOptions.map((option) => ({
        label: option.label.slice(0, 100),
        value: option.value,
        description: option.description ? option.description.slice(0, 100) : undefined,
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterManagerSelectionGroupSelectRow(
  session: RosterSelectionSession,
): ActionRowBuilder<StringSelectMenuBuilder> {
  const groups = session.groupOptions.slice(0, 25);
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostUsersGroupSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select roster group")
    .setMinValues(1)
    .setMaxValues(1)
    .setDisabled(groups.length <= 0)
    .addOptions(
      groups.length > 0
        ? groups.map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: session.selectedGroupKey === option.value,
          }))
        : [
            {
              label: "No groups available",
              value: "none",
              description: "Nothing to select",
            },
          ],
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterManagerSelectionPagingButtons(session: RosterSelectionSession): ButtonBuilder[] {
  const totalChunks = Math.max(1, Math.ceil(session.options.length / 25));
  const maxWindowStart = Math.max(0, totalChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  return [
    new ButtonBuilder()
      .setCustomId(buildRosterPostUsersActionButtonCustomId("previous_page", session.sessionId))
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart <= 0),
    new ButtonBuilder()
      .setCustomId(buildRosterPostUsersActionButtonCustomId("next_page", session.sessionId))
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart >= maxWindowStart),
  ];
}

function buildRosterManagerSelectionPayload(session: RosterSelectionSession): RosterSelectionPanel {
  const isAddMode = session.mode === "add_user";
  const selectedTags = [...new Set(session.selectedTags)];
  const userSelect = new UserSelectMenuBuilder()
    .setCustomId(buildRosterPostUsersUserSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select Discord user")
    .setMinValues(1)
    .setMaxValues(1);

  const embed = new EmbedBuilder()
    .setColor(isAddMode ? 0xfee75c : 0xed4245)
    .setTitle(isAddMode ? "Adding Roster Users" : "Removing Roster Users")
    .setDescription(
      buildRosterManagerSelectionDescription({
        ...session,
        selectedTags,
      }).join("\n"),
    );

  const components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder | UserSelectMenuBuilder>[] = [];

    if (session.groupPickerVisible && isAddMode) {
      components.push(buildRosterManagerSelectionGroupSelectRow(session));
      return {
        sessionId: session.sessionId,
        mode: session.mode,
      embed,
      components,
      selectedTags,
    };
  }

  components.push(new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(userSelect));
  components.push(...buildRosterManagerSelectionPlayerSelectRows(session));

  if (isAddMode) {
    const actionButtons = [
      ...buildRosterManagerSelectionPagingButtons(session),
      new ButtonBuilder()
        .setCustomId(buildRosterPostUsersActionButtonCustomId("select_group", session.sessionId))
        .setLabel("Select Group")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(session.groupOptions.length <= 0),
      new ButtonBuilder()
        .setCustomId(buildRosterPostUsersActionButtonCustomId("confirm", session.sessionId))
        .setLabel("Confirm")
        .setStyle(ButtonStyle.Success)
        .setDisabled(
          !session.selectedDiscordUserId ||
            selectedTags.length <= 0 ||
            session.groupOptions.length <= 0 ||
            !session.selectedGroupKey,
        ),
      new ButtonBuilder()
        .setCustomId(buildRosterPostUsersActionButtonCustomId("cancel", session.sessionId))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ];
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...actionButtons,
      ),
    );
  } else {
    const actionButtons = [
      ...buildRosterManagerSelectionPagingButtons(session),
      new ButtonBuilder()
        .setCustomId(buildRosterPostUsersActionButtonCustomId("confirm", session.sessionId))
        .setLabel("Confirm")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!session.selectedDiscordUserId || selectedTags.length <= 0),
      new ButtonBuilder()
        .setCustomId(buildRosterPostUsersActionButtonCustomId("cancel", session.sessionId))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ];
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...actionButtons,
      ),
    );
  }

  return {
    sessionId: session.sessionId,
    mode: session.mode,
    embed,
    components,
    selectedTags,
  };
}

function buildRosterSelectionPayload(session: RosterSelectionSession): RosterSelectionPanel {
  if (session.mode === "add_user" || session.mode === "remove_user") {
    return buildRosterManagerSelectionPayload(session);
  }
  const selectedTags = [...new Set(session.selectedTags)];
  const visibleOptions = session.options.slice(0, 25);
  const selectableOptions = visibleOptions.filter(isRosterSelectionOptionSelectable);
  const blockedWeightOptions = visibleOptions.filter((option) => !isRosterSelectionOptionSelectable(option));
  const accountSelect = new StringSelectMenuBuilder()
    .setCustomId(buildRosterSelectionMenuCustomId(session.sessionId))
    .setPlaceholder(
      session.mode === "signup" ? "Select linked accounts" : "Select signups to remove",
    )
    .setMinValues(0)
    .setMaxValues(Math.max(1, selectableOptions.length))
    .setDisabled(selectableOptions.length <= 0)
    .addOptions(
      selectableOptions.length > 0
        ? selectableOptions.map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: selectedTags.includes(option.value),
          }))
        : [
            {
              label: "No options available",
              value: "none",
              description: "Nothing to select",
              },
          ],
    );

  const infoSelect = buildRosterSelectionInfoSelectRow(session, blockedWeightOptions);

  const groupSelect =
    session.mode === "signup"
      ? new StringSelectMenuBuilder()
          .setCustomId(buildRosterSelectionGroupMenuCustomId(session.sessionId))
          .setPlaceholder("Select roster group")
          .setMinValues(1)
          .setMaxValues(1)
          .setDisabled(session.groupOptions.length <= 0)
          .addOptions(
            session.groupOptions.length > 0
              ? session.groupOptions.map((option) => ({
                  label: option.label.slice(0, 100),
                  value: option.value,
                  description: option.description ? option.description.slice(0, 100) : undefined,
                  default: session.selectedGroupKey === option.value,
                }))
              : [
                  {
                    label: "No groups available",
                    value: "none",
                    description: "Nothing to select",
                  },
                ],
          )
      : null;

  const confirmStyle = session.mode === "signup" ? ButtonStyle.Success : ButtonStyle.Danger;
  const embed = new EmbedBuilder()
    .setColor(session.mode === "signup" ? 0xfee75c : 0xed4245)
    .setTitle(
      session.mode === "signup"
        ? `Choose accounts for ${session.groupName ?? session.rosterTitle}`
        : `Remove signup entries from ${session.rosterTitle}`,
    )
    .setDescription(
      buildRosterSelectionDescription({
        mode: session.mode,
        rosterTitle: session.rosterTitle,
        groupName: session.groupName,
        selectedTags,
        options: visibleOptions,
        emptyStateMessage: session.emptyStateMessage,
      }).join("\n"),
    );

  const components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [
    ...(groupSelect ? [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(groupSelect)] : []),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(accountSelect),
    ...(infoSelect ? [infoSelect] : []),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildRosterSelectionActionButtonCustomId("confirm", session.sessionId))
        .setLabel(session.mode === "signup" ? "Confirm Signup" : "Confirm Remove")
        .setStyle(confirmStyle)
        .setDisabled(selectedTags.length <= 0 || selectableOptions.length <= 0),
      new ButtonBuilder()
        .setCustomId(buildRosterSelectionActionButtonCustomId("cancel", session.sessionId))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];

  return {
    sessionId: session.sessionId,
    mode: session.mode,
    embed,
    components,
    selectedTags,
  };
}

function buildRosterManageActionTitle(action: RosterManageAction): string {
  if (action === "add") return "Add Player";
  if (action === "remove") return "Remove Player";
  if (action === "move") return "Change Group";
  if (action === "change_roster") return "Change Roster";
  return "Set Weight";
}

export function buildRosterMoveResultSummary(
  result: RosterManagerMoveSignupsResult,
  destinationGroupLabel: string | null = null,
): string {
  if (result.outcome === "roster_not_found") {
    return "That roster is no longer available.";
  }
  if (result.outcome === "roster_archived") {
    return "That roster is archived and can no longer be modified.";
  }
  if (result.outcome === "group_not_found") {
    return "That roster group is no longer available.";
  }

  const destinationLabel =
    normalizeRosterText(destinationGroupLabel ?? result.groupName ?? null) ?? result.groupKey;
  const lines: string[] = [];
  if (result.movedTags.length > 0) {
    lines.push(`Changed group for ${result.movedTags.join(", ")} to ${destinationLabel}.`);
  }
  if (result.duplicateTags.length > 0) {
    lines.push(`Selected signup(s) are already in ${destinationLabel}: ${result.duplicateTags.join(", ")}.`);
  }
  if (result.missingTags.length > 0) {
    lines.push(
      result.movedTags.length <= 0 && result.duplicateTags.length <= 0
        ? "None of the selected signups were found on that roster."
        : `Not found on that roster: ${result.missingTags.join(", ")}.`,
    );
  }

  return lines.length > 0 ? lines.join("\n") : `No roster signups were changed to ${destinationLabel}.`;
}

function formatRosterAccountIdentity(account: { playerName: string | null; playerTag: string }): string {
  return account.playerName ? `${account.playerName} (${account.playerTag})` : account.playerTag;
}

function formatRosterAccountIdentityList(
  accounts: Array<{ playerName: string | null; playerTag: string }>,
): string {
  return accounts.map((account) => formatRosterAccountIdentity(account)).join(", ");
}

function formatRosterSignupEligibilityIssueReason(issue: RosterSignupEligibilityIssue): string {
  if (issue.reason === "townhall_unavailable") {
    return "town hall data unavailable";
  }
  if (issue.reason === "townhall_out_of_range") {
    return "town hall out of range";
  }
  if (issue.reason === "minimum_weight_unavailable") {
    return "weight unavailable";
  }
  if (issue.reason === "minimum_weight_below_minimum") {
    return "below minimum weight";
  }
  if (issue.reason === "maximum_weight_exceeded") {
    return "above maximum weight";
  }
  if (issue.reason === "cwl_roster_conflict") {
    const rosterTitle = normalizeRosterText(issue.rosterTitle ?? null);
    return rosterTitle ? `already signed up on ${rosterTitle}` : "already signed up on another CWL roster";
  }
  return "already signed up on another roster of this type";
}

function formatRosterSignupEligibilityIssueLines(issues: RosterSignupEligibilityIssue[]): string[] {
  const groupedByTag = new Map<
    string,
    { playerTag: string; playerName: string | null; reasons: string[]; reasonSet: Set<string> }
  >();
  for (const issue of issues) {
    const playerTag = String(issue.playerTag ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!playerTag) continue;
    const entry =
      groupedByTag.get(playerTag) ??
      {
        playerTag,
        playerName: normalizeRosterText(issue.playerName ?? null),
        reasons: [],
        reasonSet: new Set<string>(),
      };
    const reason = formatRosterSignupEligibilityIssueReason(issue);
    if (!entry.reasonSet.has(reason)) {
      entry.reasonSet.add(reason);
      entry.reasons.push(reason);
    }
    if (!entry.playerName && normalizeRosterText(issue.playerName ?? null)) {
      entry.playerName = normalizeRosterText(issue.playerName ?? null);
    }
    groupedByTag.set(playerTag, entry);
  }
  return [...groupedByTag.values()].map((entry) => {
    const identity = formatRosterAccountIdentity({ playerTag: entry.playerTag, playerName: entry.playerName });
    return `- ${identity} → ${entry.reasons.join("; ")}`;
  });
}

export function formatRosterSignupEligibilityIssueBlock(issues: RosterSignupEligibilityIssue[]): string {
  const lines = formatRosterSignupEligibilityIssueLines(issues);
  return lines.length > 0 ? `Unable to sign up some accounts:\n${lines.join("\n")}` : "";
}

function formatRosterOverrideWarning(account: RosterConflictWarning): string {
  const resolvedRosterTitle = normalizeRosterText(account.conflictingRosterTitle) ?? "Unknown Roster";
  return `Override: ${formatRosterAccountIdentity(account)} was already signed up on ${resolvedRosterTitle}.`;
}

function appendRosterWarnings(summary: string, warnings: string[] | null | undefined): string {
  if (!warnings || warnings.length <= 0) {
    return summary;
  }
  return `${summary}\n${warnings.join("\n")}`;
}

export function buildRosterChangeResultSummary(result: ChangeRosterSignupsResult): string {
  if (result.outcome === "roster_not_found") {
    return "That source roster is no longer available.";
  }
  if (result.outcome === "target_roster_not_found") {
    return "That target roster is no longer available.";
  }
  if (result.outcome === "same_roster") {
    return "Source and target rosters must be different.";
  }
  if (result.outcome === "source_roster_archived") {
    return "That source roster is archived and can no longer be modified.";
  }
  if (result.outcome === "target_roster_archived") {
    return "That target roster is archived and can no longer be modified.";
  }
  if (result.outcome === "target_group_not_found") {
    return "That target roster group is no longer available.";
  }

  const destinationForAccount = (account: { targetGroupName: string | null; targetGroupKey: string }) =>
    account.targetGroupName ?? account.targetGroupKey;
  const lines = result.movedAccounts.map((account) => {
    const destination = destinationForAccount(account);
    const destinationLabel = destination ? `${result.targetRosterTitle} - ${destination}` : result.targetRosterTitle;
    return `Moved ${formatRosterAccountIdentity(account)} to ${destinationLabel}.`;
  });

  if (result.duplicateTags.length > 0) {
    lines.push(`Already on the target roster: ${result.duplicateTags.join(", ")}.`);
  }
  if (result.missingTags.length > 0) {
    lines.push(`Not found on the source roster: ${result.missingTags.join(", ")}.`);
  }
  if (result.blockedAccounts.length > 0) {
    const reason =
      result.outcome === "roster_full"
        ? "Roster full"
        : result.outcome === "account_limit_exceeded"
          ? "Account limit exceeded"
          : result.outcome === "townhall_unavailable"
            ? "Town hall data unavailable"
            : result.outcome === "townhall_out_of_range"
              ? "Town hall out of range"
              : result.outcome === "roster_conflict"
                ? "Roster conflict"
              : "Blocked";
    lines.push(`${reason}: ${formatRosterAccountIdentityList(result.blockedAccounts)}.`);
  }
  return appendRosterWarnings(
    lines.length > 0 ? lines.join("\n") : `No roster signups were changed to ${result.targetRosterTitle}.`,
    result.warnings,
  );
}

function buildRosterManageStateLabel(state: RosterLifecycleState): string {
  if (state === ROSTER_LIFECYCLE_STATE.ACTIVE) return "Active";
  if (state === ROSTER_LIFECYCLE_STATE.CLOSED) return "Closed";
  if (state === ROSTER_LIFECYCLE_STATE.ARCHIVED) return "Archived";
  return "Open";
}

function buildRosterManageClanLabel(roster: { clanTag: string | null }, clanName: string | null): string {
  const tag = normalizeClanTag(roster.clanTag ?? "");
  if (!tag) {
    return clanName ? clanName : "-";
  }
  if (clanName) {
    return `[${clanName}](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${encodeURIComponent(tag.replace(/^#/, ""))}>)`;
  }
  return `\`${tag}\``;
}

function buildRosterManagePlayerLabel(input: { playerName: string | null; playerTag: string }): string {
  return input.playerName ? `${input.playerName} \`${input.playerTag}\`` : `\`${input.playerTag}\``;
}

function resolveRosterManageMoveDestinationGroupKey(session: RosterManageSession): string | null {
  const confirmedGroupKey = normalizeRosterGroupKey("confirmed");
  const selectedGroupKey = normalizeRosterGroupKey(session.selectedGroupKey ?? "");
  if (selectedGroupKey) {
    return selectedGroupKey;
  }
  return session.groupOptions.find((option) => option.value === confirmedGroupKey)?.value ?? session.groupOptions[0]?.value ?? null;
}

function buildRosterManageGroupedRosterLines(signups: RosterSignupViewRecord[]): string[] {
  const groups = new Map<string, RosterSignupViewRecord[]>();
  for (const signup of signups) {
    const key = normalizeRosterGroupKey(signup.group?.key ?? "") || "ungrouped";
    const existing = groups.get(key) ?? [];
    existing.push(signup);
    groups.set(key, existing);
  }

  const lines: string[] = [];
  for (const [groupKey, groupSignups] of groups.entries()) {
    const groupName = groupSignups[0]?.group?.name ?? null;
    lines.push(groupName ?? groupKey.charAt(0).toUpperCase() + groupKey.slice(1));
    const sorted = [...groupSignups].sort((left, right) => {
      const leftOrder = left.signedUpAt?.getTime?.() ?? left.createdAt.getTime();
      const rightOrder = right.signedUpAt?.getTime?.() ?? right.createdAt.getTime();
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      const leftName = normalizeRosterText(left.playerName ?? null) ?? left.playerTag;
      const rightName = normalizeRosterText(right.playerName ?? null) ?? right.playerTag;
      const byName = leftName.localeCompare(rightName, undefined, { sensitivity: "base" });
      if (byName !== 0) return byName;
      return left.playerTag.localeCompare(right.playerTag);
    });
    for (const signup of sorted) {
      lines.push(`  - ${buildRosterManagePlayerLabel({ playerName: signup.playerName ?? null, playerTag: signup.playerTag })}`);
    }
  }
  if (lines.length <= 0) {
    lines.push("No linked accounts are signed up on this roster.");
  }
  return lines;
}

function buildRosterManageDescription(session: RosterManageSession): string[] {
  const lines: string[] = [
    `Roster: ${session.rosterTitle}`,
    `Clan: ${buildRosterManageClanLabel({ clanTag: session.rosterClanTag }, session.rosterClanName)}`,
    `State: ${buildRosterManageStateLabel(session.rosterLifecycleState)}`,
    `User: <@${session.selectedDiscordUserId}>`,
    `Action: ${buildRosterManageActionTitle(session.action)}`,
    "",
    "User accounts on this roster",
    ...buildRosterManageGroupedRosterLines(session.rosterSignups.filter((signup) => normalizeDiscordUserId(signup.discordUserId) === session.selectedDiscordUserId)),
  ];

  if (session.blockedPlayerOptions.length > 0) {
    lines.push("");
    lines.push("Blocked accounts");
    for (const blocked of session.blockedPlayerOptions.slice(0, 10)) {
      lines.push(`- ${blocked.label}: ${blocked.reason}`);
    }
  }

  if (session.playerOptions.length <= 0) {
    lines.push("");
    lines.push("No eligible accounts found for this action.");
  }

  return lines;
}

function buildRosterManageAccountSelectRows(
  session: RosterManageSession,
): ActionRowBuilder<StringSelectMenuBuilder>[] {
  const chunks: Array<RosterSelectionOption[]> = [];
  for (let index = 0; index < session.playerOptions.length; index += 25) {
    chunks.push(session.playerOptions.slice(index, index + 25));
  }
  const totalChunks = chunks.length;
  const maxWindowStart = Math.max(0, totalChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const visibleChunks = chunks.slice(windowStart, windowStart + ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  if (visibleChunks.length <= 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(buildRosterManageAccountSelectMenuCustomId(session.sessionId, 0))
      .setPlaceholder("No eligible accounts")
      .setMinValues(0)
      .setMaxValues(1)
      .setDisabled(true)
      .addOptions([
        {
          label: "No eligible accounts",
          value: "none",
          description: "Nothing to select",
        },
      ]);
    return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)];
  }

  return visibleChunks.map((chunk, pageIndex) => {
    const actualPageIndex = windowStart + pageIndex;
    const start = actualPageIndex * 25 + 1;
    const end = start + chunk.length - 1;
    const select = new StringSelectMenuBuilder()
      .setCustomId(buildRosterManageAccountSelectMenuCustomId(session.sessionId, actualPageIndex))
      .setPlaceholder(`Select accounts [${start} - ${end}]`)
      .setMinValues(session.action === "set_weight" ? 1 : 0)
      .setMaxValues(session.action === "set_weight" ? 1 : Math.max(1, chunk.length))
      .addOptions(
        chunk.map((option) => ({
          label: option.label.slice(0, 100),
          value: option.value,
          description: option.description ? option.description.slice(0, 100) : undefined,
          default: session.selectedPlayerTags.includes(option.value),
        })),
      );
    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
  });
}

function buildRosterManageGroupSelectRow(session: RosterManageSession): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const options = session.action === "change_roster" ? session.targetGroupOptions : session.groupOptions;
  if (options.length <= 0) return null;
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterManageGroupSelectMenuCustomId(session.sessionId))
    .setPlaceholder(
      session.action === "change_roster"
        ? "Select target group"
        : session.action === "move"
          ? "Select target group"
          : "Select roster group",
    )
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      options.slice(0, 25).map((option) => ({
        label: option.label.slice(0, 100),
        value: option.value,
        description: option.description ? option.description.slice(0, 100) : undefined,
        default:
          session.action === "change_roster"
            ? session.selectedTargetGroupKey === option.value
            : session.selectedGroupKey === option.value,
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterManageRosterSelectRow(session: RosterManageSession): ActionRowBuilder<StringSelectMenuBuilder> | null {
  if (session.targetRosterOptions.length <= 0) return null;
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterManageRosterSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select destination roster")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      session.targetRosterOptions.slice(0, 25).map((option) => ({
        label: option.label.slice(0, 100),
        value: option.value,
        description: option.description ? option.description.slice(0, 100) : undefined,
        default: session.selectedTargetRosterId === option.value,
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterManagePagingButtons(session: RosterManageSession): ButtonBuilder[] {
  const totalChunks = Math.max(1, Math.ceil(session.playerOptions.length / 25));
  const maxWindowStart = Math.max(0, totalChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  return [
    new ButtonBuilder()
      .setCustomId(`${ROSTER_MANAGE_PREFIX}:page:previous:${String(session.sessionId ?? "").trim()}`)
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart <= 0),
    new ButtonBuilder()
      .setCustomId(`${ROSTER_MANAGE_PREFIX}:page:next:${String(session.sessionId ?? "").trim()}`)
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart >= maxWindowStart),
  ];
}

function buildRosterManageActionButtons(session: RosterManageSession): ActionRowBuilder<ButtonBuilder>[] {
  if (session.action === "set_weight") {
    return [];
  }
  const pagingButtons =
    session.playerOptions.length > 25 ? buildRosterManagePagingButtons(session) : [];
  const confirmDisabled =
    session.action === "change_roster"
        ? session.selectedPlayerTags.length <= 0 ||
          !session.selectedTargetRosterId ||
          (session.targetGroupOptions.length > 0 && !session.selectedTargetGroupKey)
        : session.action === "add"
          ? session.selectedPlayerTags.length <= 0 || !session.selectedGroupKey
          : session.action === "move"
            ? session.selectedPlayerTags.length <= 0 || !session.selectedGroupKey
            : session.selectedPlayerTags.length <= 0;
  const confirmLabel =
    session.action === "remove"
        ? "Confirm Remove"
        : session.action === "move"
          ? "Confirm Change Group"
          : session.action === "change_roster"
            ? "Confirm Change"
            : "Confirm Add";
  const confirmStyle = session.action === "remove" ? ButtonStyle.Danger : ButtonStyle.Success;
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...pagingButtons,
      new ButtonBuilder()
        .setCustomId(buildRosterManageActionButtonCustomId("cancel", session.sessionId))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(buildRosterManageActionButtonCustomId("confirm", session.sessionId))
        .setLabel(confirmLabel)
        .setStyle(confirmStyle)
        .setDisabled(confirmDisabled),
    ),
  ];
}

function buildRosterManageOpenWeightButtons(session: RosterManageSession): ActionRowBuilder<ButtonBuilder> | null {
  if (session.action !== "set_weight") return null;
  const button = new ButtonBuilder()
    .setCustomId(buildRosterManageActionButtonCustomId("open_weight", session.sessionId))
    .setLabel("Open weight modal")
    .setStyle(ButtonStyle.Primary)
    .setDisabled(session.selectedPlayerTags.length !== 1);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

function buildRosterManagePayload(session: RosterManageSession): RosterManagePanel {
  const embed = new EmbedBuilder()
    .setColor(0xfee75c)
    .setTitle(`Manage Roster — ${buildRosterManageActionTitle(session.action)}`)
    .setDescription(buildRosterManageDescription(session).join("\n"));

  const components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> = [];
  if (session.action === "set_weight" && session.playerOptions.length > 25) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...buildRosterManagePagingButtons(session)));
  }
  const accountRows = buildRosterManageAccountSelectRows(session);
  if (accountRows.length > 0) {
    components.push(...accountRows);
  }
  const rosterRow = buildRosterManageRosterSelectRow(session);
  if (rosterRow) {
    components.push(rosterRow);
  }
  const groupRow = buildRosterManageGroupSelectRow(session);
  if (groupRow) {
    components.push(groupRow);
  }

  const weightRow = buildRosterManageOpenWeightButtons(session);
  if (weightRow) {
    components.push(weightRow);
  } else {
    components.push(...buildRosterManageActionButtons(session));
  }

  return {
    sessionId: session.sessionId,
    action: session.action,
    embed,
    components,
  };
}

function buildRosterPostChangeGroupRosterOptions(
  guildRosters: RosterSummaryRecord[],
  selectedRosterId: string,
): RosterSelectionOption[] {
  const selectedId = String(selectedRosterId ?? "").trim();
  const sorted = [...guildRosters].sort((left, right) => {
    const leftIsSelected = left.id === selectedId;
    const rightIsSelected = right.id === selectedId;
    if (leftIsSelected !== rightIsSelected) {
      return leftIsSelected ? -1 : 1;
    }
    const byTitle = left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
    if (byTitle !== 0) return byTitle;
    const leftClan = normalizeRosterText(left.clanTag ?? null) ?? "";
    const rightClan = normalizeRosterText(right.clanTag ?? null) ?? "";
    return leftClan.localeCompare(rightClan, undefined, { sensitivity: "base" });
  });
  return sorted.map((roster) => ({
    value: roster.id,
    label: normalizeRosterText(roster.title) ?? roster.id,
    description: [roster.rosterType, roster.lifecycleState, `${roster.signupCount} signup${roster.signupCount === 1 ? "" : "s"}`]
      .concat(roster.clanTag ? [normalizeClanTag(roster.clanTag) ?? roster.clanTag] : [])
      .join(" • "),
  }));
}

function buildRosterPostChangeGroupGroupOptions(view: RosterSignupView): RosterSelectionOption[] {
  return [...view.groups]
    .sort((left, right) => left.sortOrder - right.sortOrder || left.key.localeCompare(right.key))
    .map((group) => ({
      value: group.key,
      label: group.name,
      description:
        group.signupCount > 0
          ? `${group.signupCount} signup${group.signupCount === 1 ? "" : "s"}`
          : group.description ?? null,
    }));
}

function resolveRosterPostChangeGroupDefaultCurrentGroupKey(view: RosterSignupView): string | null {
  const groups = [...view.groups].sort((left, right) => left.sortOrder - right.sortOrder || left.key.localeCompare(right.key));
  return (
    groups.find((group) => group.signupCount > 0)?.key ??
    groups.find((group) => group.key === normalizeRosterGroupKey("confirmed"))?.key ??
    groups[0]?.key ??
    null
  );
}

function resolveRosterPostChangeGroupDefaultTargetGroupKey(view: RosterSignupView): string | null {
  const groups = [...view.groups].sort((left, right) => left.sortOrder - right.sortOrder || left.key.localeCompare(right.key));
  return groups.find((group) => group.key === normalizeRosterGroupKey("confirmed"))?.key ?? groups[0]?.key ?? null;
}

function buildRosterPostChangeGroupPlayerOptions(
  view: RosterSignupView,
  currentGroupKey: string | null,
): RosterSelectionOption[] {
  const normalizedGroupKey = normalizeRosterGroupKey(currentGroupKey ?? "") ?? null;
  if (!normalizedGroupKey) return [];
  const groupName = view.groups.find((group) => group.key === normalizedGroupKey)?.name ?? normalizedGroupKey;
  return view.signups
    .filter((signup) => normalizeRosterGroupKey(signup.group?.key ?? "") === normalizedGroupKey)
    .map((signup) => {
      const tag = normalizePlayerTag(signup.playerTag);
      return {
        value: tag,
        label: normalizeRosterText(signup.playerName ?? null) ?? tag,
        description: `${tag} • current group: ${groupName}`,
      };
    });
}

function buildRosterPostChangeGroupDescription(session: RosterPostChangeGroupSession): string[] {
  const selectedRoster = session.rosterOptions.find((option) => option.value === session.selectedCurrentRosterId) ?? null;
  const selectedGroup = session.groupOptions.find((option) => option.value === session.selectedCurrentGroupKey) ?? null;
  const targetGroup = session.groupOptions.find((option) => option.value === session.selectedTargetGroupKey) ?? null;
  const playerCount = session.playerOptions.length;

  return [
    "Change Group lets you move selected signups to another group inside the selected roster.",
    `Current roster: ${selectedRoster?.label ?? session.selectedCurrentRosterId}`,
    `Current group: ${selectedGroup?.label ?? session.selectedCurrentGroupKey ?? "none"}`,
    `Target group: ${targetGroup?.label ?? session.selectedTargetGroupKey ?? "none"}`,
    `Visible players: ${playerCount}`,
    `Selected players: ${session.selectedPlayerTags.length}`,
    playerCount > ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT
      ? `Showing the first ${ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT} players on this page. Use Previous and Next to page through the group.`
      : null,
  ].filter((line): line is string => Boolean(line));
}

function buildRosterPostChangeGroupRosterSelectRow(
  session: RosterPostChangeGroupSession,
): ActionRowBuilder<StringSelectMenuBuilder> {
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostChangeGroupRosterSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select roster")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      session.rosterOptions.length > 0
        ? session.rosterOptions.slice(0, 25).map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: session.selectedCurrentRosterId === option.value,
          }))
        : [
            {
              label: "No rosters",
              value: "none",
              description: "No mutable rosters found",
            },
          ],
    )
    .setDisabled(session.rosterOptions.length <= 0);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeGroupGroupSelectRow(
  session: RosterPostChangeGroupSession,
  kind: "current" | "target",
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const select = new StringSelectMenuBuilder()
    .setCustomId(
      kind === "current"
        ? buildRosterPostChangeGroupCurrentGroupSelectMenuCustomId(session.sessionId)
        : buildRosterPostChangeGroupTargetGroupSelectMenuCustomId(session.sessionId),
    )
    .setPlaceholder(kind === "current" ? "Select current group" : "Select target group")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      session.groupOptions.length > 0
        ? session.groupOptions.slice(0, 25).map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default:
              kind === "current"
                ? session.selectedCurrentGroupKey === option.value
                : session.selectedTargetGroupKey === option.value,
          }))
        : [
            {
              label: "No groups",
              value: "none",
              description: "No roster groups available",
            },
          ],
    )
    .setDisabled(session.groupOptions.length <= 0);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeGroupPlayerSelectRow(
  session: RosterPostChangeGroupSession,
): ActionRowBuilder<StringSelectMenuBuilder> {
  const totalPages = Math.max(1, Math.ceil(session.playerOptions.length / ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT));
  const maxWindowStart = Math.max(0, totalPages - 1);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const start = windowStart * ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT;
  const visibleOptions = session.playerOptions.slice(start, start + ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT);
  const selected = new Set(session.selectedPlayerTags);
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostChangeGroupPlayerSelectMenuCustomId(session.sessionId, windowStart))
    .setPlaceholder(
      visibleOptions.length > 0
        ? `Select players (${start + 1}-${Math.min(session.playerOptions.length, start + visibleOptions.length)} of ${session.playerOptions.length})`
        : "No players in this group",
    )
    .setMinValues(0)
    .setMaxValues(Math.max(1, Math.min(visibleOptions.length || 1, 25)))
    .setDisabled(visibleOptions.length <= 0)
    .addOptions(
      visibleOptions.length > 0
        ? visibleOptions.map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: selected.has(option.value),
          }))
        : [
            {
              label: "No players",
              value: "none",
              description: "No players in the selected group",
            },
          ],
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeGroupActionButtons(session: RosterPostChangeGroupSession): ActionRowBuilder<ButtonBuilder> {
  const totalPages = Math.max(1, Math.ceil(session.playerOptions.length / ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT));
  const maxWindowStart = Math.max(0, totalPages - 1);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const disableConfirm =
    !session.selectedCurrentRosterId ||
    !session.selectedCurrentGroupKey ||
    !session.selectedTargetGroupKey ||
    session.selectedPlayerTags.length <= 0 ||
    session.selectedCurrentGroupKey === session.selectedTargetGroupKey;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeGroupActionButtonCustomId("previous_page", session.sessionId))
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart <= 0),
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeGroupActionButtonCustomId("next_page", session.sessionId))
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart >= maxWindowStart),
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeGroupActionButtonCustomId("cancel", session.sessionId))
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeGroupActionButtonCustomId("confirm", session.sessionId))
      .setLabel("Confirm Change Group")
      .setStyle(ButtonStyle.Success)
      .setDisabled(disableConfirm),
  );
}

function buildRosterPostChangeGroupPanel(session: RosterPostChangeGroupSession): RosterManagePanel {
  const embed = new EmbedBuilder()
    .setColor(0xfee75c)
    .setTitle("Change Group")
    .setDescription(buildRosterPostChangeGroupDescription(session).join("\n"));
  const components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> = [
    buildRosterPostChangeGroupRosterSelectRow(session),
  ];
  const currentGroupRow = buildRosterPostChangeGroupGroupSelectRow(session, "current");
  if (currentGroupRow) {
    components.push(currentGroupRow);
  }
  const targetGroupRow = buildRosterPostChangeGroupGroupSelectRow(session, "target");
  if (targetGroupRow) {
    components.push(targetGroupRow);
  }
  components.push(buildRosterPostChangeGroupPlayerSelectRow(session));
  components.push(buildRosterPostChangeGroupActionButtons(session));

  return {
    sessionId: session.sessionId,
    action: "move",
    embed,
    components,
  };
}

function resolveRosterPostChangeRosterDefaultTargetGroupKey(view: RosterSignupView): string | null {
  const confirmedGroupKey = normalizeRosterGroupKey("confirmed");
  return view.groups.find((group) => group.key === confirmedGroupKey)?.key ?? view.groups[0]?.key ?? null;
}

function buildRosterPostChangeRosterPlayerDescription(input: {
  playerTag: string;
  groupName: string | null;
  townHall: number | null;
}): string {
  const parts: string[] = [];
  parts.push(input.playerTag);
  if (input.groupName) {
    parts.push(`source group: ${input.groupName}`);
  }
  if (input.townHall !== null) {
    parts.push(`TH${input.townHall}`);
  }
  return parts.join(" • ");
}

async function buildRosterPostChangeRosterPlayerOptions(
  sourceView: RosterSignupView,
  targetView: RosterSignupView | null,
): Promise<{
  eligiblePlayerOptions: RosterSelectionOption[];
  blockedPlayerOptions: RosterPostChangeRosterBlockedPlayerOption[];
}> {
  const sourceSignups = [...sourceView.signups];
  if (!targetView) {
    return {
      eligiblePlayerOptions: [],
      blockedPlayerOptions: sourceSignups.slice(0, 10).map((signup) => {
        const playerTag = normalizePlayerTag(signup.playerTag);
        const label = normalizeRosterText(signup.playerName ?? null) ?? playerTag;
        return {
          value: playerTag,
          label,
          reason: "Select a target roster first",
        };
      }),
    };
  }

  const targetExistingTags = new Set(
    targetView.signups.map((signup) => normalizePlayerTag(signup.playerTag)).filter(Boolean),
  );
  const candidateTags = sourceSignups.map((signup) => normalizePlayerTag(signup.playerTag)).filter(Boolean);
  const conflictRows =
    candidateTags.length > 0
      ? ((await prisma.rosterSignup.findMany({
          where: {
            playerTag: { in: candidateTags },
            rosterId: { notIn: [sourceView.roster.id, targetView.roster.id] },
            roster: {
              // Another server's signups never conflict with, or show through, this server's rosters.
              guildId: targetView.roster.guildId,
              rosterType: targetView.roster.rosterType,
              rosterCategory: targetView.roster.rosterCategory,
              lifecycleState: { in: ROSTER_CONFLICT_LIFECYCLE_STATES.filter(isRosterConflictEligible) },
            },
          },
          select: {
            playerTag: true,
            rosterId: true,
          },
        })) as Array<{ playerTag: string; rosterId: string }>)
      : [];
  const conflictTags = new Set(normalizeRosterPlayerTags(conflictRows.map((row) => row.playerTag)));
  const targetOwnedCountByUser = new Map<string, number>();
  for (const signup of targetView.signups) {
    const normalizedDiscordUserId = normalizeDiscordUserId(signup.discordUserId) ?? signup.discordUserId;
    if (!normalizedDiscordUserId) continue;
    targetOwnedCountByUser.set(normalizedDiscordUserId, (targetOwnedCountByUser.get(normalizedDiscordUserId) ?? 0) + 1);
  }

  const maxMembers = normalizeRosterInt(targetView.roster.maxMembers);
  const effectiveMaxAccountsPerUser =
    targetView.roster.allowMultiSignup === false ? 1 : normalizeRosterInt(targetView.roster.maxAccountsPerUser);
  const minTownhall = normalizeRosterInt(targetView.roster.minTownhall);
  const maxTownhall = normalizeRosterInt(targetView.roster.maxTownhall);
  const targetCount = targetView.signups.length;

  const eligiblePlayerOptions: RosterSelectionOption[] = [];
  const blockedPlayerOptions: RosterPostChangeRosterBlockedPlayerOption[] = [];
  for (const signup of sourceSignups) {
    const playerTag = normalizePlayerTag(signup.playerTag);
    if (!playerTag) continue;
    const playerName = normalizeRosterText(signup.playerName ?? null) ?? playerTag;
    const groupName = normalizeRosterText(signup.group?.name ?? null) ?? signup.group?.key ?? null;
    const label = playerName;
    const description = buildRosterPostChangeRosterPlayerDescription({
      playerTag,
      groupName,
      townHall: signup.townHall ?? null,
    });

    if (targetExistingTags.has(playerTag)) {
      blockedPlayerOptions.push({
        value: playerTag,
        label,
        reason: "Already signed up on the target roster",
      });
      continue;
    }
    if (maxMembers !== null && targetCount >= maxMembers) {
      blockedPlayerOptions.push({
        value: playerTag,
        label,
        reason: "Target roster is full",
      });
      continue;
    }
    if (conflictTags.has(playerTag)) {
      blockedPlayerOptions.push({
        value: playerTag,
        label,
        reason: "Already signed up on another roster of this type",
      });
      continue;
    }

    const normalizedDiscordUserId = normalizeDiscordUserId(signup.discordUserId) ?? signup.discordUserId;
    if (effectiveMaxAccountsPerUser !== null && normalizedDiscordUserId) {
      const ownedCount = targetOwnedCountByUser.get(normalizedDiscordUserId) ?? 0;
      if (ownedCount + 1 > effectiveMaxAccountsPerUser) {
        blockedPlayerOptions.push({
          value: playerTag,
          label,
          reason: "Account limit exceeded on the target roster",
        });
        continue;
      }
    }

    if (minTownhall !== null || maxTownhall !== null) {
      if (signup.townHall === null) {
        blockedPlayerOptions.push({
          value: playerTag,
          label,
          reason: "Town hall data unavailable",
        });
        continue;
      }
      if ((minTownhall !== null && signup.townHall < minTownhall) || (maxTownhall !== null && signup.townHall > maxTownhall)) {
        blockedPlayerOptions.push({
          value: playerTag,
          label,
          reason: "Town hall is out of range for the target roster",
        });
        continue;
      }
    }

    eligiblePlayerOptions.push({
      value: playerTag,
      label,
      description,
    });
  }

  return {
    eligiblePlayerOptions,
    blockedPlayerOptions,
  };
}

function buildRosterPostChangeRosterRosterSelectRow(
  session: RosterPostChangeRosterSession,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostChangeRosterCurrentRosterSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select current roster")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      session.currentRosterOptions.length > 0
        ? session.currentRosterOptions.slice(0, 25).map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: session.selectedCurrentRosterId === option.value,
          }))
        : [
            {
              label: "No rosters",
              value: "none",
              description: "No roster available",
            },
          ],
    )
    .setDisabled(session.currentRosterOptions.length <= 0);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeRosterTargetRosterSelectRow(
  session: RosterPostChangeRosterSession,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostChangeRosterTargetRosterSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select target roster")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      session.targetRosterOptions.length > 0
        ? session.targetRosterOptions.slice(0, 25).map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: session.selectedTargetRosterId === option.value,
          }))
        : [
            {
              label: "No rosters",
              value: "none",
              description: "No target roster available",
            },
          ],
    )
    .setDisabled(session.targetRosterOptions.length <= 0);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeRosterTargetGroupSelectRow(
  session: RosterPostChangeRosterSession,
): ActionRowBuilder<StringSelectMenuBuilder> | null {
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostChangeRosterTargetGroupSelectMenuCustomId(session.sessionId))
    .setPlaceholder("Select target group")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      session.targetGroupOptions.length > 0
        ? session.targetGroupOptions.slice(0, 25).map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: session.selectedTargetGroupKey === option.value,
          }))
        : [
            {
              label: "No groups",
              value: "none",
              description: "No target groups available",
            },
          ],
    )
    .setDisabled(session.targetGroupOptions.length <= 0);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeRosterPlayerSelectRow(
  session: RosterPostChangeRosterSession,
): ActionRowBuilder<StringSelectMenuBuilder> {
  const totalPages = Math.max(1, Math.ceil(session.eligiblePlayerOptions.length / ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT));
  const maxWindowStart = Math.max(0, totalPages - 1);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const start = windowStart * ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT;
  const visibleOptions = session.eligiblePlayerOptions.slice(start, start + ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT);
  const selected = new Set(session.selectedPlayerTags);
  const select = new StringSelectMenuBuilder()
    .setCustomId(buildRosterPostChangeRosterPlayerSelectMenuCustomId(session.sessionId, windowStart))
    .setPlaceholder(
      visibleOptions.length > 0
        ? `Select players (${start + 1}-${Math.min(session.eligiblePlayerOptions.length, start + visibleOptions.length)} of ${session.eligiblePlayerOptions.length})`
        : "No eligible players",
    )
    .setMinValues(0)
    .setMaxValues(Math.max(1, Math.min(visibleOptions.length || 1, 25)))
    .setDisabled(visibleOptions.length <= 0)
    .addOptions(
      visibleOptions.length > 0
        ? visibleOptions.map((option) => ({
            label: option.label.slice(0, 100),
            value: option.value,
            description: option.description ? option.description.slice(0, 100) : undefined,
            default: selected.has(option.value),
          }))
        : [
            {
              label: "No players",
              value: "none",
              description: "No eligible players",
            },
          ],
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
}

function buildRosterPostChangeRosterActionButtons(
  session: RosterPostChangeRosterSession,
): ActionRowBuilder<ButtonBuilder> {
  const totalPages = Math.max(1, Math.ceil(session.eligiblePlayerOptions.length / ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT));
  const maxWindowStart = Math.max(0, totalPages - 1);
  const windowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0), maxWindowStart));
  const confirmDisabled =
    !session.selectedCurrentRosterId ||
    !session.selectedTargetRosterId ||
    !session.selectedTargetGroupKey ||
    session.selectedPlayerTags.length <= 0;
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeRosterActionButtonCustomId("previous_page", session.sessionId))
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart <= 0),
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeRosterActionButtonCustomId("next_page", session.sessionId))
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(windowStart >= maxWindowStart),
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeRosterActionButtonCustomId("cancel", session.sessionId))
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(buildRosterPostChangeRosterActionButtonCustomId("confirm", session.sessionId))
      .setLabel("Confirm Change Roster")
      .setStyle(ButtonStyle.Success)
      .setDisabled(confirmDisabled),
  );
}

function buildRosterPostChangeRosterDescription(session: RosterPostChangeRosterSession): string[] {
  const currentRosterOption = session.currentRosterOptions.find((option) => option.value === session.selectedCurrentRosterId) ?? null;
  const targetRosterOption = session.targetRosterOptions.find((option) => option.value === session.selectedTargetRosterId) ?? null;
  const selectedTargetGroup = session.targetGroupOptions.find((option) => option.value === session.selectedTargetGroupKey) ?? null;
  const lines: string[] = [
    "Transfer selected signups from one roster to another.",
    `Current roster: ${currentRosterOption?.label ?? session.selectedCurrentRosterId}`,
    `Target roster: ${targetRosterOption?.label ?? "Select a target roster"}`,
    `Target group: ${selectedTargetGroup?.label ?? "Select a target group"}`,
    `Eligible players: ${session.eligiblePlayerOptions.length}`,
    `Blocked players: ${session.blockedPlayerOptions.length}`,
    `Selected players: ${session.selectedPlayerTags.length}`,
  ];
  if (session.blockedPlayerOptions.length > 0) {
    lines.push("");
    lines.push("Blocked examples");
    for (const blocked of session.blockedPlayerOptions.slice(0, 5)) {
      lines.push(`- ${blocked.label}: ${blocked.reason}`);
    }
  }
  if (session.eligiblePlayerOptions.length <= 0) {
    lines.push("");
    lines.push("No eligible players are currently available for this target roster.");
  }
  return lines;
}

function buildRosterPostChangeRosterPanel(session: RosterPostChangeRosterSession): RosterManagePanel {
  const embed = new EmbedBuilder()
    .setColor(0xfee75c)
    .setTitle("Change Roster")
    .setDescription(buildRosterPostChangeRosterDescription(session).join("\n"));
  const components: Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>> = [
    buildRosterPostChangeRosterRosterSelectRow(session)!,
    buildRosterPostChangeRosterTargetRosterSelectRow(session)!,
    buildRosterPostChangeRosterTargetGroupSelectRow(session)!,
    buildRosterPostChangeRosterPlayerSelectRow(session),
    buildRosterPostChangeRosterActionButtons(session),
  ].filter(Boolean) as Array<ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>>;
  return {
    sessionId: session.sessionId,
    action: "change_roster",
    embed,
    components,
  };
}

function normalizeRosterPingOption(input: string | null | undefined): RosterPingOption | null {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  if (normalized === "unregistered" || normalized === "missing" || normalized === "everyone") {
    return normalized;
  }
  return null;
}

function buildRosterPingTargetLine(target: RosterPingTargetRecord, includeBullet = false): string {
  const prefix = includeBullet ? "- " : "";
  return `${prefix}${target.playerName} (${target.playerTag}) ${target.discordMention}`;
}

function buildRosterPingPreviewLines(session: RosterPingSession): string[] {
  const lines: string[] = [
    `Roster: ${session.rosterTitle}`,
    `Clan: ${session.clanName} (${session.clanTag})`,
    `Ping option: ${session.pingOption}`,
    `Targets: ${session.targets.length}`,
  ];
  if (session.groupName) {
    lines.push(`Group: ${session.groupName}${session.pingOption === "unregistered" ? " (not applied)" : ""}`);
  }
  if (session.message) {
    lines.push("");
    lines.push("Message:");
    lines.push(session.message);
  }
  if (session.targets.length > 0) {
    lines.push("");
    lines.push("Targets:");
    lines.push(...session.targets.map((target) => buildRosterPingTargetLine(target, true)));
  }
  return lines;
}

const ROSTER_PING_MESSAGE_LIMIT = 2000;

function splitRosterPingMessageLine(line: string, maxLength: number): string[] {
  const normalized = String(line ?? "");
  if (normalized.length <= maxLength) {
    return [normalized];
  }
  const segments: string[] = [];
  for (let index = 0; index < normalized.length; index += maxLength) {
    segments.push(normalized.slice(index, index + maxLength));
  }
  return segments;
}

function buildRosterPingPublicMessageContents(session: RosterPingSession): string[] {
  const headerLabel = `${session.rosterTitle} - ${session.clanName} (${session.clanTag})`;
  const headerLine = buildClanProfileMarkdownLink(headerLabel, session.clanTag);
  const messageLines: string[] = [];
  if (session.message) {
    messageLines.push("");
    messageLines.push("Message:");
    for (const line of String(session.message).split(/\r?\n/)) {
      messageLines.push(...splitRosterPingMessageLine(line, ROSTER_PING_MESSAGE_LIMIT - headerLine.length - 1));
    }
    messageLines.push("");
  }
  const targetLines = session.targets.map((target) => buildRosterPingTargetLine(target));

  const chunks: string[] = [];
  let currentLines: string[] = [headerLine];
  let currentLength = headerLine.length;

  const flush = (): void => {
    if (currentLines.length > 0) {
      chunks.push(currentLines.join("\n"));
    }
    currentLines = [headerLine];
    currentLength = headerLine.length;
  };

  const appendLine = (line: string, allowSplit = false): void => {
    const lineText = String(line ?? "");
    const nextLength = currentLength + 1 + lineText.length;
    if (nextLength <= ROSTER_PING_MESSAGE_LIMIT) {
      currentLines.push(lineText);
      currentLength = nextLength;
      return;
    }

    if (currentLines.length > 1) {
      flush();
      appendLine(lineText, allowSplit);
      return;
    }

    if (!allowSplit || lineText.length <= 0) {
      currentLines.push(lineText);
      currentLength = nextLength;
      return;
    }

    const available = Math.max(1, ROSTER_PING_MESSAGE_LIMIT - currentLength - 1);
    const segments = splitRosterPingMessageLine(lineText, available);
    if (segments.length <= 1) {
      currentLines.push(lineText);
      currentLength = nextLength;
      return;
    }
    for (const segment of segments) {
      const segmentLength = currentLength + 1 + segment.length;
      if (segmentLength > ROSTER_PING_MESSAGE_LIMIT && currentLines.length > 1) {
        flush();
      }
      currentLines.push(segment);
      currentLength = currentLines.join("\n").length;
    }
  };

  for (const line of messageLines) {
    appendLine(line, true);
  }
  for (const line of targetLines) {
    appendLine(line, false);
  }

  if (currentLines.length > 1 || chunks.length <= 0) {
    chunks.push(currentLines.join("\n"));
  }

  return chunks.filter((chunk) => chunk.length > 0 && chunk.length <= ROSTER_PING_MESSAGE_LIMIT);
}

function buildRosterPingSelectionPayload(session: RosterPingSession): RosterPingSelectionPanel {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`Ping preview for ${session.rosterTitle}`)
    .setDescription(truncateDiscordContent(buildRosterPingPreviewLines(session).join("\n"), 4096));

  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildRosterPingActionButtonCustomId(session.sessionId))
        .setLabel("Confirm and ping")
        .setStyle(ButtonStyle.Success),
    ),
  ];

  return {
    sessionId: session.sessionId,
    embed,
    components,
    targetCount: session.targets.length,
  };
}

async function loadRosterSelectionOptions(input: {
  rosterId: string;
  discordUserId: string;
  mode: "signup";
  groupKey?: string | null;
  discordClient?: Client | null;
  cocService?: CoCService | null;
}): Promise<RosterSelectionSignupLoadResult>;
async function loadRosterSelectionOptions(input: {
  rosterId: string;
  discordUserId: string;
  mode: "remove";
  groupKey?: string | null;
  discordClient?: Client | null;
  cocService?: CoCService | null;
}): Promise<RosterSelectionRemoveLoadResult>;
async function loadRosterSelectionOptions(input: {
  rosterId: string;
  discordUserId: string;
  mode: RosterSelectionMode;
  groupKey?: string | null;
  discordClient?: Client | null;
  cocService?: CoCService | null;
}): Promise<RosterSelectionSignupLoadResult | RosterSelectionRemoveLoadResult> {
  const roster = await prisma.roster.findUnique({
    where: { id: input.rosterId },
    select: {
      ...ROSTER_RECORD_SELECT,
    },
  });
  if (!roster) return { outcome: "roster_not_found", rosterId: input.rosterId };
  if (input.mode === "signup" && !isRosterSignupWindowOpen(roster)) {
    return { outcome: "roster_closed", rosterId: roster.id };
  }
  const mappedRoster = mapRosterRecord(roster);

  if (input.mode === "signup") {
    const groups = await prisma.rosterGroup.findMany({
      where: { rosterId: roster.id },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: {
        id: true,
        key: true,
        name: true,
        description: true,
        sortOrder: true,
      },
    });
    const requestedGroupKey = normalizeRosterGroupKey(input.groupKey ?? "");
    const selectedGroup = requestedGroupKey
      ? groups.find((group) => group.key === requestedGroupKey) ?? null
      : groups.find((group) => group.key === normalizeRosterGroupKey("confirmed")) ?? groups[0] ?? null;
    if (requestedGroupKey && !selectedGroup) {
      return { outcome: "group_not_found", rosterId: roster.id, groupKey: requestedGroupKey };
    }
    const linkedAccounts = await listPlayerLinksForDiscordUser({ discordUserId: input.discordUserId });
    if (linkedAccounts.length <= 0) {
      return { outcome: "no_linked_accounts", rosterId: roster.id };
    }
    if (roster.requiredSignupRoleId) {
      const memberRoleIds = await resolveDiscordMemberRoleIds({
        discordClient: input.discordClient ?? null,
        guildId: roster.guildId,
        userId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      });
      const memberHasRequiredRole = memberRoleIds.includes(roster.requiredSignupRoleId);
      if (!memberHasRequiredRole) {
        const currentNoRoleSignupCount = await countRosterSignupRowsWithoutRequiredRole({
          rosterId: roster.id,
          guildId: roster.guildId,
          requiredSignupRoleId: roster.requiredSignupRoleId,
          discordClient: input.discordClient ?? null,
        });
        const noRoleSignupLimit = normalizeRosterNonNegativeInt(roster.noRoleSignupLimit) ?? 0;
        if (currentNoRoleSignupCount >= noRoleSignupLimit) {
          return {
            outcome: "ready",
            roster: mappedRoster,
            group: selectedGroup,
            groups,
            selectedGroupKey: selectedGroup?.key ?? null,
            options: [],
            emptyStateMessage: `This roster requires <@&${roster.requiredSignupRoleId}>. The no-role signup allowance has already been used.`,
          };
        }
      }
    }
    const linkedTags = linkedAccounts.map((account) => account.playerTag);
    const existing = await prisma.rosterSignup.findMany({
      where: {
        rosterId: roster.id,
        playerTag: { in: linkedTags },
      },
      select: { playerTag: true },
    });
    const existingTags = new Set(existing.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean));
    const signupConflictLookup =
      roster.rosterType === "CWL"
        ? await loadCwlRosterSignupConflictLookup({
            guildId: roster.guildId,
            currentRosterId: roster.id,
            playerTags: linkedTags,
          })
        : new Map<string, { playerTag: string; conflictingRosterId: string; conflictingRosterTitle: string }>();
    const minTownhall = normalizeRosterInt(roster.minTownhall);
    const maxTownhall = normalizeRosterInt(roster.maxTownhall);
    const minimumWeight = normalizeRosterInt(roster.minimumWeight);
    const maximumWeight = normalizeRosterInt(roster.maximumWeight);
    const townHallGated = minTownhall !== null || maxTownhall !== null;
    const resolvedPlayersByTag = townHallGated
      ? await playerCurrentService.resolveCurrentPlayersForTags({
          playerTags: linkedTags,
          cocService: input.cocService ?? null,
          requireFields: ["townHall"],
          refreshPolicy: "missing_or_stale",
          maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
        })
      : null;
    const filteredOutReasons = {
      unknown: 0,
      belowMin: 0,
      aboveMax: 0,
    };
    const signupOptions = linkedAccounts.filter((account) => {
      if (!townHallGated) {
        return true;
      }

      const townHall = normalizeRosterInt(resolvedPlayersByTag?.get(account.playerTag)?.townHall ?? null);
      if (townHall === null) {
        filteredOutReasons.unknown += 1;
        return false;
      }
      if (minTownhall !== null && townHall < minTownhall) {
        filteredOutReasons.belowMin += 1;
        return false;
      }
      if (maxTownhall !== null && townHall > maxTownhall) {
        filteredOutReasons.aboveMax += 1;
        return false;
      }
      return true;
    });
    const selectionAccounts = townHallGated ? signupOptions : linkedAccounts;
    const minimumWeightLookup =
      (minimumWeight !== null || maximumWeight !== null) && selectionAccounts.length > 0
        ? await loadRosterSignupWeightLookup({
            playerTags: selectionAccounts.map((account) => account.playerTag),
            minimumWeight,
            maximumWeight,
            guildId: roster.guildId,
            clanTag: roster.clanTag,
          })
        : new Map<string, RosterSignupWeightGateRecord>();
    const emptyStateMessage =
      townHallGated && linkedAccounts.length > 0 && signupOptions.length <= 0
        ? filteredOutReasons.unknown > 0
          ? "Town hall could not be determined for your linked accounts right now."
          : "No linked accounts met this roster's town hall requirements."
        : null;
    return {
      outcome: "ready",
      roster: mappedRoster,
      group: selectedGroup,
      groups,
      selectedGroupKey: selectedGroup?.key ?? null,
      options: selectionAccounts.map((account) => {
        const playerTag = normalizePlayerTag(account.playerTag) ?? account.playerTag;
        const alreadySignedUp = existingTags.has(playerTag);
        const conflict = signupConflictLookup.get(playerTag) ?? null;
        const weightGateRecord = minimumWeight !== null || maximumWeight !== null ? minimumWeightLookup.get(playerTag) ?? null : null;
        const selectable = alreadySignedUp || !weightGateRecord || weightGateRecord.status === "eligible";
        return {
          value: account.playerTag,
          label: account.linkedName ?? account.playerTag,
          description: alreadySignedUp
            ? `${playerTag} | already signed up`
            : conflict
              ? `📝 ${formatRosterSignupConflictTitle(conflict.conflictingRosterTitle)}`
            : weightGateRecord
              ? `${playerTag} | ${formatRosterSignupWeightGateDescription(weightGateRecord)}`
              : `${playerTag} | available`,
          selectable,
        };
      }),
      emptyStateMessage,
    };
  }

  const ownedEntries = await prisma.rosterSignup.findMany({
    where: {
      rosterId: roster.id,
      discordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
    },
    orderBy: [{ signedUpAt: "asc" }, { playerTag: "asc" }],
    select: {
      id: true,
      rosterId: true,
      groupId: true,
      playerTag: true,
      playerName: true,
      discordUserId: true,
      signedUpAt: true,
      createdAt: true,
      updatedAt: true,
      group: {
        select: {
          id: true,
          key: true,
          name: true,
          description: true,
          sortOrder: true,
        },
      },
    },
  });
  if (ownedEntries.length <= 0) {
    return { outcome: "no_owned_entries", rosterId: roster.id };
  }

  return {
    outcome: "ready",
    roster: mappedRoster,
    group: null,
    options: ownedEntries.map((entry) => ({
      value: entry.playerTag,
      label: entry.playerName ?? entry.playerTag,
      description: `${entry.group?.name ?? "Unassigned"} | ${entry.playerTag}`,
    })),
  };
}

function normalizeRosterSelectionTags(selectedTags: string[], allowedTags: string[]): string[] {
  const allowed = new Set(allowedTags);
  return [...new Set(selectedTags.map((tag) => normalizePlayerTag(tag)).filter((tag) => tag && allowed.has(tag)))];
}

function normalizeRosterPlayerTags(input: string[]): string[] {
  return [...new Set(input.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
}

type RosterTownHallSource =
  | "cwl_season_roster"
  | "fwa_player_catalog"
  | "todo_snapshot"
  | "live_refresh"
  | "missing";

type RosterTownHallResolutionDetail = {
  source: RosterTownHallSource;
  townHall: number | null;
  primarySourceHit: boolean;
  snapshotSourceHit: boolean;
  liveRefreshInvoked: boolean;
};

type RosterTownHallLookupResult = {
  townHallByTag: Map<string, number>;
  detailByTag: Map<string, RosterTownHallResolutionDetail>;
  liveRefreshInvoked: boolean;
};

type RosterTownHallResolution = RosterTownHallLookupResult & {
  missingTags: string[];
};

function getRosterTownHallPrimarySourceLabel(rosterType: string): RosterTownHallSource {
  const normalizedRosterType = normalizeRosterType(rosterType);
  if (normalizedRosterType === "CWL") return "cwl_season_roster";
  if (normalizedRosterType === "FWA") return "fwa_player_catalog";
  return "missing";
}

async function loadLiveRosterPlayerTownHallMap(input: {
  playerTags: string[];
  cocService?: CoCService | null;
}): Promise<Map<string, number>> {
  const normalizedTags = [...new Set(input.playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0) {
    return new Map();
  }
  const cocService = input.cocService ?? null;
  if (!cocService || typeof cocService.getPlayerRaw !== "function") {
    return new Map();
  }

  const entries = await Promise.all(
    normalizedTags.map(async (playerTag) => {
      const player = await cocService.getPlayerRaw(playerTag, { suppressTelemetry: true }).catch(() => null);
      const townHall = normalizeRosterInt(player?.townHallLevel ?? player?.townHall ?? null);
      return [playerTag, townHall] as const;
    }),
  );
  return new Map(entries.filter((entry): entry is readonly [string, number] => entry[1] !== null));
}

async function loadRosterPlayerTownHallMap(input: {
  rosterType: string;
  clanTag: string | null;
  playerTags: string[];
  allowLiveFetch?: boolean;
  cocService?: CoCService | null;
}): Promise<RosterTownHallLookupResult> {
  const normalizedTags = [...new Set(input.playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0) {
    return {
      townHallByTag: new Map(),
      detailByTag: new Map(),
      liveRefreshInvoked: false,
    };
  }

  const normalizedRosterType = normalizeRosterType(input.rosterType);
  const result = new Map<string, number>();
  const missingAfterPrimary = new Set(normalizedTags);
  const detailByTag = new Map<string, RosterTownHallResolutionDetail>(
    normalizedTags.map((tag) => [
      tag,
      {
        source: getRosterTownHallPrimarySourceLabel(normalizedRosterType),
        townHall: null,
        primarySourceHit: false,
        snapshotSourceHit: false,
        liveRefreshInvoked: false,
      },
    ] as const),
  );

  if (normalizedRosterType === "CWL" && input.clanTag) {
    const rosterEntries = await cwlStateService.listSeasonRosterForClan({ clanTag: input.clanTag });
    for (const entry of rosterEntries) {
      const playerTag = normalizePlayerTag(entry.playerTag);
      const townHall = normalizeRosterInt(entry.townHall);
      if (!playerTag || townHall === null || !missingAfterPrimary.has(playerTag)) continue;
      result.set(playerTag, townHall);
      const detail = detailByTag.get(playerTag);
      if (detail) {
        detail.source = "cwl_season_roster";
        detail.townHall = townHall;
        detail.primarySourceHit = true;
      }
      missingAfterPrimary.delete(playerTag);
    }
  } else if (normalizedRosterType === "FWA") {
    const rows = await prisma.fwaPlayerCatalog.findMany({
      where: { playerTag: { in: normalizedTags } },
      select: {
        playerTag: true,
        latestTownHall: true,
      },
    });
    for (const row of rows) {
      const playerTag = normalizePlayerTag(row.playerTag);
      const townHall = normalizeRosterInt(row.latestTownHall);
      if (!playerTag || townHall === null || !missingAfterPrimary.has(playerTag)) continue;
      result.set(playerTag, townHall);
      const detail = detailByTag.get(playerTag);
      if (detail) {
        detail.source = "fwa_player_catalog";
        detail.townHall = townHall;
        detail.primarySourceHit = true;
      }
      missingAfterPrimary.delete(playerTag);
    }
  }

  if (missingAfterPrimary.size <= 0) {
    return {
      townHallByTag: result,
      detailByTag,
      liveRefreshInvoked: false,
    };
  }

  const missingTagsAfterPrimary = [...missingAfterPrimary];
  const snapshotRows = await todoSnapshotService.listSnapshotsByPlayerTags({
    playerTags: missingTagsAfterPrimary,
  });
  for (const row of snapshotRows) {
    const playerTag = normalizePlayerTag(row.playerTag);
    const townHall = normalizeRosterInt((row as { townHall?: unknown }).townHall ?? null);
    if (!playerTag || townHall === null || !missingAfterPrimary.has(playerTag)) continue;
    result.set(playerTag, townHall);
    const detail = detailByTag.get(playerTag);
    if (detail) {
      detail.source = "todo_snapshot";
      detail.townHall = townHall;
      detail.snapshotSourceHit = true;
    }
    missingAfterPrimary.delete(playerTag);
  }

  let liveRefreshInvoked = false;
  if (!input.allowLiveFetch || missingAfterPrimary.size <= 0) {
    for (const playerTag of missingAfterPrimary) {
      const detail = detailByTag.get(playerTag);
      if (detail) {
        detail.source = "missing";
        detail.liveRefreshInvoked = liveRefreshInvoked;
      }
    }
    return {
      townHallByTag: result,
      detailByTag,
      liveRefreshInvoked,
    };
  }

  const cocService = input.cocService ?? null;
  if (!cocService) {
    for (const playerTag of missingAfterPrimary) {
      const detail = detailByTag.get(playerTag);
      if (detail) {
        detail.source = "missing";
        detail.liveRefreshInvoked = liveRefreshInvoked;
      }
    }
    return {
      townHallByTag: result,
      detailByTag,
      liveRefreshInvoked,
    };
  }

  liveRefreshInvoked = true;
  await todoSnapshotService.refreshSnapshotsForPlayerTags({
    playerTags: [...missingAfterPrimary],
    cocService,
  });
  const refreshedRows = await todoSnapshotService.listSnapshotsByPlayerTags({
    playerTags: [...missingAfterPrimary],
  });
  for (const row of refreshedRows) {
    const playerTag = normalizePlayerTag(row.playerTag);
    const townHall = normalizeRosterInt((row as { townHall?: unknown }).townHall ?? null);
    if (!playerTag || townHall === null || !missingAfterPrimary.has(playerTag)) continue;
    result.set(playerTag, townHall);
    const detail = detailByTag.get(playerTag);
    if (detail) {
      detail.source = "live_refresh";
      detail.townHall = townHall;
      detail.liveRefreshInvoked = true;
    }
    missingAfterPrimary.delete(playerTag);
  }

  if (missingAfterPrimary.size > 0) {
    const liveRefreshRows = await loadLiveRosterPlayerTownHallMap({
      playerTags: [...missingAfterPrimary],
      cocService,
    });
    for (const [playerTag, townHall] of liveRefreshRows.entries()) {
      if (!missingAfterPrimary.has(playerTag)) continue;
      result.set(playerTag, townHall);
      const detail = detailByTag.get(playerTag);
      if (detail) {
        detail.source = "live_refresh";
        detail.townHall = townHall;
        detail.liveRefreshInvoked = true;
      }
      missingAfterPrimary.delete(playerTag);
    }
  }

  for (const playerTag of missingAfterPrimary) {
    const detail = detailByTag.get(playerTag);
    if (detail) {
      detail.source = "missing";
      detail.liveRefreshInvoked = liveRefreshInvoked;
    }
  }

  return {
    townHallByTag: result,
    detailByTag,
    liveRefreshInvoked,
  };
}

async function resolveRosterPlayerTownHallMap(input: {
  rosterType: string;
  clanTag: string | null;
  playerTags: string[];
  allowLiveFetch?: boolean;
  cocService?: CoCService | null;
}): Promise<RosterTownHallResolution> {
  const normalizedTags = [...new Set(input.playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0) {
    return {
      townHallByTag: new Map(),
      missingTags: [],
      detailByTag: new Map(),
      liveRefreshInvoked: false,
    };
  }

  const lookup = await loadRosterPlayerTownHallMap({
    rosterType: input.rosterType,
    clanTag: input.clanTag,
    playerTags: normalizedTags,
    allowLiveFetch: Boolean(input.allowLiveFetch ?? input.cocService),
    cocService: input.cocService ?? null,
  });
  const missingTags = normalizedTags.filter((tag) => !lookup.townHallByTag.has(tag));
  return {
    townHallByTag: lookup.townHallByTag,
    missingTags,
    detailByTag: lookup.detailByTag,
    liveRefreshInvoked: lookup.liveRefreshInvoked,
  };
}

async function loadRosterDisplayTownHallMap(input: {
  clanTag: string | null;
  playerTags: string[];
}): Promise<Map<string, number>> {
  const normalizedTags = [...new Set(input.playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0) {
    return new Map();
  }

  const season = resolveCurrentCwlSeasonKey();
  const [playerCurrentRows, snapshotRows, fwaRows, cwlRows] = await Promise.all([
    playerCurrentService.listPlayerCurrentByTags(normalizedTags),
    todoSnapshotService.listSnapshotsByPlayerTags({
      playerTags: normalizedTags,
    }),
    prisma.fwaPlayerCatalog.findMany({
      where: {
        playerTag: { in: normalizedTags },
      },
      select: {
        playerTag: true,
        latestTownHall: true,
      },
    }),
    input.clanTag
      ? prisma.cwlPlayerClanSeason.findMany({
          where: {
            season,
            cwlClanTag: normalizeClanTag(input.clanTag),
            playerTag: { in: normalizedTags },
          },
          select: {
            playerTag: true,
            townHall: true,
          },
        })
      : Promise.resolve([] as Array<{ playerTag: string; townHall: number | null }>),
  ]);

  const snapshotByTag = new Map(
    snapshotRows.map((row) => [
      normalizePlayerTag(row.playerTag),
      normalizeRosterInt((row as { townHall?: unknown }).townHall ?? null),
    ] as const),
  );
  const fwaByTag = new Map(
    fwaRows.map((row) => [normalizePlayerTag(row.playerTag), normalizeRosterInt(row.latestTownHall)] as const),
  );
  const cwlByTag = new Map(
    cwlRows.map((row) => [normalizePlayerTag(row.playerTag), normalizeRosterInt(row.townHall)] as const),
  );

  const result = new Map<string, number>();
  for (const playerTag of normalizedTags) {
    const currentTownHall = normalizeRosterInt(playerCurrentRows.get(playerTag)?.townHall ?? null);
    if (currentTownHall !== null) {
      result.set(playerTag, currentTownHall);
      continue;
    }

    const snapshotTownHall = snapshotByTag.get(playerTag) ?? null;
    if (snapshotTownHall !== null) {
      result.set(playerTag, snapshotTownHall);
      continue;
    }

    const fwaTownHall = fwaByTag.get(playerTag) ?? null;
    if (fwaTownHall !== null) {
      result.set(playerTag, fwaTownHall);
      continue;
    }

    const cwlTownHall = cwlByTag.get(playerTag) ?? null;
    if (cwlTownHall !== null) {
      result.set(playerTag, cwlTownHall);
    }
  }

  return result;
}

function logRosterTownHallResolutionDiagnostics(input: {
  rosterId: string;
  rosterType: string;
  clanTag: string | null;
  requestedTags: string[];
  linkedTags: string[];
  resolution: RosterTownHallResolution;
  blockedUnavailableTags: string[];
  blockedOutOfRangeTags: string[];
  cocServicePresent: boolean;
}): void {
  const effectiveRequestedTags = input.requestedTags.length > 0 ? input.requestedTags : input.linkedTags;
  const resolutionEntries = [...new Set(effectiveRequestedTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))].map(
    (playerTag) => {
      const detail =
        input.resolution.detailByTag.get(playerTag) ?? {
          source: "missing" as const,
          townHall: null,
          primarySourceHit: false,
          snapshotSourceHit: false,
          liveRefreshInvoked: input.resolution.liveRefreshInvoked,
        };
      return {
        player_tag: playerTag,
        source: detail.source,
        town_hall: detail.townHall,
        primary_source_hit: detail.primarySourceHit,
        snapshot_hit: detail.snapshotSourceHit,
        live_refresh_invoked: detail.liveRefreshInvoked,
      };
    },
  );
  const blockedTags = [...new Set([...input.blockedUnavailableTags, ...input.blockedOutOfRangeTags])];
  console.info(
    `[roster-townhall] ${JSON.stringify({
      roster_id: input.rosterId,
      roster_type: input.rosterType,
      roster_clan_tag: input.clanTag,
      requested_player_tags: effectiveRequestedTags,
      linked_tags: input.linkedTags,
      coc_service_present: input.cocServicePresent,
      live_refresh_invoked: input.resolution.liveRefreshInvoked,
      resolution: resolutionEntries,
      blocked_unavailable_tags: input.blockedUnavailableTags,
      blocked_out_of_range_tags: input.blockedOutOfRangeTags,
      blocked_tags: blockedTags,
    })}`,
  );
}

function buildRosterManagerGroupSummaryLine(group: RosterGroupRecord & { signupCount: number }): string {
  return `${group.name} (${group.signupCount})`;
}

function buildRosterManagerMemberLine(entry: RosterManagerTrackedClanMemberRecord): string {
  const discordLabel = entry.linkedDiscordUserId ? ` <@${entry.linkedDiscordUserId}>` : "";
  const townHall = formatRosterTownhallIconsValue(entry.townHall) ?? "-";
  return `- ${townHall} ${entry.playerName} \`${entry.playerTag}\`${discordLabel}`;
}

async function loadCurrentCwlRosterManagerMembers(
  clanTag: string,
  cocService?: CoCService | null,
): Promise<Array<{
  playerTag: string;
  playerName: string;
  townHall: number | null;
}>> {
  if (!cocService) {
    return [];
  }

  const clan = await cocService.getClan(clanTag).catch(() => null);
  const currentClanRows = (Array.isArray(clan?.members) ? clan.members : []) as Array<{
    tag?: unknown;
    name?: unknown;
  }>;
  const liveMembers: Array<{
    playerTag: string;
    playerName: string;
    townHall: number | null;
  }> = currentClanRows.flatMap((member: { tag?: unknown; name?: unknown }) => {
      const playerTag = normalizePlayerTag(String(member?.tag ?? ""));
      if (!playerTag) return [];
      return [
        {
          playerTag,
          playerName: normalizeRosterText(String(member?.name ?? "")) ?? playerTag,
          townHall: null,
        },
      ];
    });
  return liveMembers;
}

async function loadRosterManagerTrackedClanMembers(
  roster: RosterRecord,
  cocService?: CoCService | null,
  holders?: VisibleRosterHolders,
): Promise<RosterManagerTrackedClanMemberRecord[]> {
  const trackedClanTag = normalizeClanTag(roster.clanTag ?? "");
  if (!trackedClanTag) return [];

  const rawMembers =
      roster.rosterType === "FWA"
      ? await prisma.fwaClanMemberCurrent.findMany({
          where: { clanTag: trackedClanTag },
          orderBy: [{ playerName: "asc" }, { playerTag: "asc" }],
          select: {
            playerTag: true,
            playerName: true,
            townHall: true,
          },
        })
      : roster.rosterType === "CWL"
        ? await loadCurrentCwlRosterManagerMembers(trackedClanTag, cocService)
        : [];

  if (rawMembers.length <= 0) {
    return [];
  }

  const links = await visibleRosterLinks(
    roster.guildId,
    await listPlayerLinksForClanMembers({
      memberTagsInOrder: rawMembers.map((member) => member.playerTag),
    }),
    holders,
  );
  const linkByTag = new Map(links.map((link) => [link.playerTag, link] as const));
  return rawMembers.map((member) => {
    const link = linkByTag.get(member.playerTag) ?? null;
    return {
      playerTag: member.playerTag,
      playerName: normalizeRosterText(member.playerName) ?? member.playerTag,
      townHall: Number.isFinite(Number(member.townHall)) ? Math.trunc(Number(member.townHall)) : null,
      linkedDiscordUserId: link?.discordUserId ?? null,
      linkedDiscordUsername: link?.discordUsername ?? null,
    };
  });
}

function buildRosterReportStateEmoji(inClan: boolean): string {
  return inClan ? ":yes:" : ":no:";
}

function buildRosterReportClanLine(view: RosterManagerReadinessView): string {
  const clanTag = normalizeClanTag(view.roster.clanTag ?? "");
  if (!clanTag) {
    return `Clan: ${normalizeRosterText(view.signupView.clanDisplayName ?? null) ?? "unscoped"}`;
  }
  const clanName = normalizeRosterText(view.signupView.clanDisplayName ?? null) ?? "Unknown Clan";
  const encodedTag = clanTag.replace(/^#/, "");
  return `Clan: ${clanName} \`${clanTag}\` ([Open in-game](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${encodedTag}>))`;
}

function buildRosterManagerReportLines(view: RosterManagerReadinessView): string[] {
  const trackedTagSet = new Set(view.trackedClanRoster.map((entry) => normalizePlayerTag(entry.playerTag)).filter(Boolean));
  const lines: string[] = [
    `State: ${buildRosterStateLabel(view.roster.lifecycleState)}`,
    buildRosterReportClanLine(view),
    `Posted message: ${view.roster.postedMessageUrl ?? "not posted"}`,
    `Signed up: ${view.signupView.totalSignupCount}`,
    `Min. Weight: ${formatRosterBoardWeightValue(view.roster.minimumWeight) ?? "-"}`,
    `Max. Weight: ${formatRosterBoardWeightValue(view.roster.maximumWeight) ?? "-"}`,
    `Current clan members: ${view.trackedClanRoster.length}`,
    `Unregistered members: ${view.unsignedTrackedMembers.length}`,
  ];

  lines.push("");
  lines.push("**Groups**");
  const groupedSignups = buildRosterGroupsWithSignups(view.signupView);
  if (groupedSignups.length <= 0) {
    lines.push("- None");
  } else {
    for (const group of groupedSignups) {
      lines.push(`**${group.name}** (${group.signupCount})`);
      if (group.signups.length <= 0) {
        lines.push("- None");
        continue;
      }
      for (const signup of group.signups) {
        const playerTag = normalizePlayerTag(signup.playerTag);
        const stateEmoji = buildRosterReportStateEmoji(Boolean(playerTag && trackedTagSet.has(playerTag)));
        const townHall = formatRosterTownhallIconsValue(signup.townHall) ?? "-";
        const playerName = normalizeRosterText(signup.playerName ?? null) ?? signup.playerTag;
        const weightWarning =
          view.roster.maximumWeight === null
            ? ""
            : signup.weight === null
              ? " ⚠️ weight unavailable"
              : signup.weight > view.roster.maximumWeight
                ? " ⚠️ above maximum weight"
                : "";
        lines.push(`- ${townHall} ${playerName} ${stateEmoji}${weightWarning}`);
      }
    }
  }

  lines.push("");
  lines.push("**Unregistered members**");
  if (view.unsignedTrackedMembers.length <= 0) {
    lines.push("- None");
  } else {
    lines.push(...view.unsignedTrackedMembers.map((entry) => buildRosterManagerMemberLine(entry)));
  }

  return lines;
}

async function loadRosterPingTargets(input: {
  rosterId: string;
  pingOption: RosterPingOption;
  groupKey: string | null;
  cocService?: CoCService | null;
  holders?: VisibleRosterHolders;
}): Promise<
  | {
      outcome: "ready";
      roster: RosterRecord;
      clanName: string;
      groupKey: string | null;
      groupName: string | null;
      targets: RosterPingTargetRecord[];
    }
  | { outcome: "roster_not_found"; rosterId: string }
  | { outcome: "group_not_found"; rosterId: string; groupKey: string }
> {
  const view = await loadRosterView(input.rosterId);
  if (!view) {
    return { outcome: "roster_not_found", rosterId: input.rosterId };
  }

  const normalizedGroupKey = input.groupKey ? normalizeRosterGroupKey(input.groupKey) : null;
  const group = normalizedGroupKey
    ? view.groups.find((entry) => entry.key === normalizedGroupKey) ?? null
    : null;
  if (normalizedGroupKey && !group) {
    return { outcome: "group_not_found", rosterId: view.roster.id, groupKey: normalizedGroupKey };
  }

  const [trackedClanRoster, allSignupLinks] = await Promise.all([
    loadRosterManagerTrackedClanMembers(view.roster, input.cocService ?? null, input.holders),
    listPlayerLinksForClanMembers({
      memberTagsInOrder: view.signups.map((signup) => signup.playerTag),
    }),
  ]);
  const signupLinks = await visibleRosterLinks(view.roster.guildId, allSignupLinks, input.holders);
  const signupTagSet = new Set(view.signups.map((signup) => normalizePlayerTag(signup.playerTag)).filter(Boolean));
  const trackedTagSet = new Set(trackedClanRoster.map((member) => normalizePlayerTag(member.playerTag)).filter(Boolean));
  const signupLinkByTag = new Map(signupLinks.map((link) => [link.playerTag, link] as const));

  const signupsByGroup = view.signups.filter((signup) => {
    if (!normalizedGroupKey) return true;
    return signup.group?.key === normalizedGroupKey;
  });

  const targets: RosterPingTargetRecord[] =
    input.pingOption === "unregistered"
      ? trackedClanRoster
          .filter((member) => member.linkedDiscordUserId && !signupTagSet.has(member.playerTag))
          .map((member) => ({
            playerTag: member.playerTag,
            playerName: normalizeRosterText(member.playerName) ?? member.playerTag,
            discordUserId: member.linkedDiscordUserId as string,
            discordMention: `<@${member.linkedDiscordUserId}>`,
          }))
      : input.pingOption === "missing"
        ? signupsByGroup
            .filter((signup) => !trackedTagSet.has(signup.playerTag))
            .map((signup) => {
              const link = signupLinkByTag.get(signup.playerTag) ?? null;
              if (!link?.discordUserId) return null;
              return {
                playerTag: signup.playerTag,
                playerName: normalizeRosterText(signup.playerName ?? null) ?? signup.playerTag,
                discordUserId: link.discordUserId,
                discordMention: `<@${link.discordUserId}>`,
              } as RosterPingTargetRecord;
            })
            .filter((target): target is RosterPingTargetRecord => Boolean(target))
        : signupsByGroup
            .map((signup) => {
              const link = signupLinkByTag.get(signup.playerTag) ?? null;
              if (!link?.discordUserId) return null;
              return {
                playerTag: signup.playerTag,
                playerName: normalizeRosterText(signup.playerName ?? null) ?? signup.playerTag,
                discordUserId: link.discordUserId,
                discordMention: `<@${link.discordUserId}>`,
              } as RosterPingTargetRecord;
            })
            .filter((target): target is RosterPingTargetRecord => Boolean(target));

  return {
    outcome: "ready",
    roster: view.roster,
    clanName: normalizeRosterText(view.clanDisplayName ?? null) ?? normalizeRosterText(view.roster.title) ?? view.roster.clanTag ?? "Roster",
    groupKey: group?.key ?? null,
    groupName: group?.name ?? null,
    targets,
  };
}

function buildRosterGroupsWithSignups(view: RosterSignupView): Array<
  RosterGroupRecord & {
    signupCount: number;
    signups: RosterSignupViewRecord[];
  }
> {
  const signupsByGroupId = new Map<string, RosterSignupViewRecord[]>();
  for (const signup of view.signups) {
    const groupId = signup.group?.id ?? signup.groupId ?? null;
    const key = groupId ?? "__ungrouped__";
    const list = signupsByGroupId.get(key) ?? [];
    list.push(signup);
    signupsByGroupId.set(key, list);
  }

  return view.groups.map((group) => ({
    ...group,
    signupCount: signupsByGroupId.get(group.id)?.length ?? 0,
    signups: signupsByGroupId.get(group.id) ?? [],
  }));
}

function normalizeRosterPostButtonMode(input: unknown): RosterPostButtonMode {
  const value = normalizeRosterText(typeof input === "string" ? input : null);
  if (value === "hidden") return "hidden";
  if (value === "archived") return "archived";
  return "standard";
}

const ROSTER_BOARD_COLUMN_LIMITS: Record<RosterDisplayColumn, number> = {
  [ROSTER_DISPLAY_COLUMNS.TH_LEVEL]: 2,
  [ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS]: 8,
  [ROSTER_DISPLAY_COLUMNS.INDEX]: 5,
  [ROSTER_DISPLAY_COLUMNS.DISCORD_NAME]: 12,
  [ROSTER_DISPLAY_COLUMNS.DISCORD_USERNAME]: 16,
  [ROSTER_DISPLAY_COLUMNS.DISCORD_USER_ID]: 18,
  [ROSTER_DISPLAY_COLUMNS.PLAYER_NAME]: 12,
  [ROSTER_DISPLAY_COLUMNS.PLAYER_TAG]: 12,
  [ROSTER_DISPLAY_COLUMNS.CLAN_NAME]: 12,
  [ROSTER_DISPLAY_COLUMNS.TROPHIES]: 8,
  [ROSTER_DISPLAY_COLUMNS.WEIGHT]: 6,
  [ROSTER_DISPLAY_COLUMNS.WEIGHT_SOURCE]: 7,
  [ROSTER_DISPLAY_COLUMNS.WEIGHT_AGE]: 8,
};

const ROSTER_BOARD_COLUMN_HEADERS: Record<RosterDisplayColumn, string> = {
  [ROSTER_DISPLAY_COLUMNS.TH_LEVEL]: "TH",
  [ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS]: ":house:",
  [ROSTER_DISPLAY_COLUMNS.INDEX]: "INDEX",
  [ROSTER_DISPLAY_COLUMNS.DISCORD_NAME]: "DISCORD",
  [ROSTER_DISPLAY_COLUMNS.DISCORD_USERNAME]: "USERNAME",
  [ROSTER_DISPLAY_COLUMNS.DISCORD_USER_ID]: "ID",
  [ROSTER_DISPLAY_COLUMNS.PLAYER_NAME]: "PLAYER",
  [ROSTER_DISPLAY_COLUMNS.PLAYER_TAG]: "Player tag",
  [ROSTER_DISPLAY_COLUMNS.CLAN_NAME]: "CLAN",
  [ROSTER_DISPLAY_COLUMNS.TROPHIES]: "Trophies",
  [ROSTER_DISPLAY_COLUMNS.WEIGHT]: "Weight",
  [ROSTER_DISPLAY_COLUMNS.WEIGHT_SOURCE]: "SOURCE",
  [ROSTER_DISPLAY_COLUMNS.WEIGHT_AGE]: "AGE",
};

function sanitizeRosterBoardText(input: string | null | undefined): string {
  return (normalizeRosterText(input ?? null) ?? "").replace(/`/g, "'");
}

function formatRosterBoardCell(input: string | null | undefined, width: number): string {
  const value = sanitizeRosterBoardText(input) || "-";
  const trimmed = value.length > width ? value.slice(0, width) : value;
  return trimmed.padEnd(width, " ");
}

function formatRosterBoardWeightValue(weight: number | null | undefined): string | null {
  if (weight === null || weight === undefined || !Number.isFinite(weight)) {
    return null;
  }
  const normalized = Math.max(0, Math.trunc(weight));
  if (normalized < 1000) {
    return String(normalized);
  }
  return `${Math.trunc(normalized / 1000)}k`;
}

export function buildClanProfileMarkdownLink(clanName: string | null, clanTag: string | null): string {
  const normalizedClanTag = normalizeClanTag(clanTag ?? "");
  const label = sanitizeRosterBoardText(clanName) || normalizedClanTag || "Unknown Clan";
  if (!normalizedClanTag) return label;
  const encodedTag = normalizedClanTag.replace(/^#/, "");
  return `[${label}](https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${encodedTag})`;
}

function getRosterDisplayColumnHeader(column: RosterDisplayColumn): string {
  return ROSTER_BOARD_COLUMN_HEADERS[column];
}

export function formatRosterTownhallIconsValue(townHall: number | null | undefined): string | null {
  if (townHall === null || townHall === undefined || !Number.isFinite(townHall)) {
    return null;
  }
  const normalized = Math.max(0, Math.trunc(townHall));
  if (normalized <= 0) {
    return null;
  }
  if (normalized <= TOWN_HALL_EMOJI_MAX_LEVEL) {
    return `:th${normalized}:`;
  }
  return String(normalized);
}

/** Purpose: format the public delayed visitor signup status line for a roster post. */
export function formatRosterVisitorSignupStatus(input: {
  visitorSignupOpensAt: Date | null;
  now?: Date;
}): string | null {
  const visitorSignupOpensAt = input.visitorSignupOpensAt;
  if (visitorSignupOpensAt === null) {
    return null;
  }

  const openingMs = visitorSignupOpensAt.getTime();
  if (Number.isNaN(openingMs)) {
    return null;
  }

  const renderNow = input.now instanceof Date && !Number.isNaN(input.now.getTime()) ? input.now : new Date();
  if (renderNow.getTime() < openingMs) {
    const timestamp = Math.floor(openingMs / 1000);
    return `Visitor signups: Opens <t:${timestamp}:F> (<t:${timestamp}:R>)`;
  }

  return "Visitor signups: Open";
}

/** Purpose: format the public self-service signup deadline for a roster post. */
export function formatRosterSignupEndStatus(input: {
  endsAt: Date | null;
  now?: Date;
}): string | null {
  const endsAt = input.endsAt;
  if (endsAt === null) {
    return null;
  }

  const endsAtMs = endsAt.getTime();
  if (Number.isNaN(endsAtMs)) {
    return null;
  }

  const renderNow = input.now instanceof Date && !Number.isNaN(input.now.getTime()) ? input.now : new Date();
  const timestamp = Math.floor(endsAtMs / 1000);
  if (renderNow.getTime() < endsAtMs) {
    return `Self-service signups close <t:${timestamp}:F> (<t:${timestamp}:R>)`;
  }
  return "Self-service signups: Closed";
}

function logInvalidRosterVisitorSignupStatus(input: {
  rosterId: string;
  guildId: string;
  visitorSignupOpensAt: Date | null;
}): void {
  if (input.visitorSignupOpensAt === null || !Number.isNaN(input.visitorSignupOpensAt.getTime())) {
    return;
  }

  console.warn(
    `[roster] stage=visitor_signup_status_invalid roster_id=${input.rosterId} guild_id=${input.guildId} value=${String(input.visitorSignupOpensAt)}`,
  );
}

function getRosterDisplayColumnValue(
  signup: RosterSignupViewRecord,
  column: RosterDisplayColumn,
  rowIndex?: number,
): string | null {
  if (column === ROSTER_DISPLAY_COLUMNS.TH_LEVEL) {
    return signup.townHall === null ? null : String(signup.townHall);
  }
  if (column === ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS) {
    return formatRosterTownhallIconsValue(signup.townHall);
  }
  if (column === ROSTER_DISPLAY_COLUMNS.INDEX) {
    return rowIndex === null || rowIndex === undefined ? null : String(rowIndex);
  }
  if (column === ROSTER_DISPLAY_COLUMNS.DISCORD_NAME) {
    return signup.discordDisplayName ?? signup.discordUsername ?? signup.discordUserId ?? null;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.DISCORD_USERNAME) {
    return signup.discordUsername ?? null;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.DISCORD_USER_ID) {
    return signup.discordUserId;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.PLAYER_NAME) {
    return signup.playerName ?? signup.playerTag;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.PLAYER_TAG) {
    return signup.playerTag;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.CLAN_NAME) {
    return signup.clanName ?? signup.clanTag ?? null;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.TROPHIES) {
    return signup.trophies === null ? null : String(signup.trophies);
  }
  if (column === ROSTER_DISPLAY_COLUMNS.WEIGHT) {
    return formatRosterBoardWeightValue(signup.weight);
  }
  if (column === ROSTER_DISPLAY_COLUMNS.WEIGHT_SOURCE) {
    return signup.weightSource;
  }
  if (column === ROSTER_DISPLAY_COLUMNS.WEIGHT_AGE) {
    return formatRosterWeightAge(signup.weightMeasuredAt);
  }
  return null;
}

function measureRosterBoardColumnWidths(
  signups: RosterSignupViewRecord[],
  columns: readonly RosterDisplayColumn[],
): Record<RosterDisplayColumn, number> {
  const widths = Object.fromEntries(
    columns.map((column) => [column, getRosterDisplayColumnHeader(column).length] as const),
  ) as Record<RosterDisplayColumn, number>;
  for (const [rowIndex, signup] of signups.entries()) {
    for (const column of columns) {
      const value = sanitizeRosterBoardText(getRosterDisplayColumnValue(signup, column, rowIndex + 1));
      widths[column] = Math.min(
        Math.max(widths[column], value.length),
        ROSTER_BOARD_COLUMN_LIMITS[column],
      );
    }
  }
  return widths;
}

function buildRosterBoardLine(
  columns: readonly RosterDisplayColumn[],
  values: Record<RosterDisplayColumn, string | null>,
  widths: Record<RosterDisplayColumn, number>,
): string {
  return columns
    .map((column) => formatRosterBoardCell(values[column], widths[column]))
    .join(" ");
}

function buildRosterBoardDisplayLine(
  columns: readonly RosterDisplayColumn[],
  values: Record<RosterDisplayColumn, string | null>,
  widths: Record<RosterDisplayColumn, number>,
): string {
  const townhallIconColumnIndex = columns.indexOf(ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS);
  if (townhallIconColumnIndex < 0) {
    return `\`${buildRosterBoardLine(columns, values, widths)}\``;
  }

  const parts: string[] = [];
  const prefixColumns = columns.slice(0, townhallIconColumnIndex);
  const suffixColumns = columns.slice(townhallIconColumnIndex + 1);

  if (prefixColumns.length > 0) {
    parts.push(`\`${buildRosterBoardLine(prefixColumns, values, widths)}\``);
  }

  parts.push(formatRosterBoardCell(values[ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS], widths[ROSTER_DISPLAY_COLUMNS.TOWNHALL_ICONS]));

  if (suffixColumns.length > 0) {
    parts.push(`\`${buildRosterBoardLine(suffixColumns, values, widths)}\``);
  }

  return parts.join(" ");
}

function buildRosterBoardHeaderLine(
  columns: readonly RosterDisplayColumn[],
  widths: Record<RosterDisplayColumn, number>,
): string {
  const values = Object.fromEntries(columns.map((column) => [column, getRosterDisplayColumnHeader(column)] as const)) as Record<
    RosterDisplayColumn,
    string | null
  >;
  return buildRosterBoardDisplayLine(columns, values, widths);
}

function buildRosterBoardRowLine(
  signup: RosterSignupViewRecord,
  columns: readonly RosterDisplayColumn[],
  widths: Record<RosterDisplayColumn, number>,
  rowIndex: number,
): string {
  const values = Object.fromEntries(
    columns.map((column) => [column, getRosterDisplayColumnValue(signup, column, rowIndex)] as const),
  ) as Record<RosterDisplayColumn, string | null>;
  return buildRosterBoardDisplayLine(columns, values, widths);
}

function buildRosterBoardRowLines(
  signups: RosterSignupViewRecord[],
  columns: readonly RosterDisplayColumn[],
  widths: Record<RosterDisplayColumn, number>,
  startIndex = 1,
): { lines: string[]; nextIndex: number } {
  if (signups.length <= 0) {
    return { lines: ["`- None`"], nextIndex: startIndex };
  }
  let rowIndex = startIndex;
  const lines = signups.map((signup) => {
    const line = buildRosterBoardRowLine(signup, columns, widths, rowIndex);
    rowIndex += 1;
    return line;
  });
  return { lines, nextIndex: rowIndex };
}

async function renderRosterBoardShortcodes(text: string, client?: Client | null): Promise<string> {
  if (!client) return text;
  return emojiResolverService.replaceShortcodes(client, text).catch(() => text);
}

async function resolveRosterSignupViewWeights(
  signups: RosterSignupViewRecord[],
  input: { guildId: string; clanTag: string | null },
): Promise<RosterSignupViewRecord[]> {
  const playerTags = signups.map((signup) => normalizePlayerTag(signup.playerTag)).filter(Boolean);
  if (playerTags.length <= 0) {
    return signups;
  }

  const resolvedWeightRows = await resolveRosterCurrentWeightRecords({
    playerTags,
    guildId: input.guildId,
    clanTag: input.clanTag,
  });

  return signups.map((signup) => {
    const playerTag = normalizePlayerTag(signup.playerTag);
    const weightRecord: ResolvedRosterCurrentWeightRecord | null = playerTag
      ? resolvedWeightRows.get(playerTag) ?? null
      : null;
    return {
      ...signup,
      weight: weightRecord?.weight ?? null,
      weightSource: weightRecord?.weightSource ?? "Unknown",
      weightMeasuredAt: weightRecord?.weightMeasuredAt ?? null,
      weightRecordedAt: weightRecord?.weightRecordedAt,
    };
  });
}

async function buildRosterSignupPayloadFromView(
  view: RosterSignupView,
  options?: RosterSignupPayloadBuildOptions,
): Promise<RosterSignupPayload> {
  const resolvedView =
    (view as RosterSignupView & { __resolvedRosterSignupWeights?: true }).__resolvedRosterSignupWeights === true
      ? view
      : ({
          ...view,
          signups: await resolveRosterSignupViewWeights(view.signups, { guildId: view.roster.guildId, clanTag: view.roster.clanTag }),
        } as RosterSignupView);
  const title = normalizeRosterText(resolvedView.clanDisplayName ?? null) ?? normalizeClanTag(resolvedView.roster.clanTag ?? "") ?? "Roster";
  const groups = buildRosterGroupsWithSignups(resolvedView);
  const columns = resolveRosterDisplayColumns({
    rosterDisplayColumns: resolvedView.roster.displayColumns,
    guildDisplayColumns: resolvedView.guildDisplayColumns ?? null,
  }).columns;
  const widths = measureRosterBoardColumnWidths(groups.flatMap((group) => group.signups), columns);
  const rosterLabel = `**${buildClanProfileMarkdownLink(resolvedView.roster.title || "Roster Signup", resolvedView.roster.clanTag)}** ${
    resolvedView.clanLeagueLabel ?? resolvedView.roster.rosterType
  }`.trim();
  const maxMembersLabel =
    resolvedView.roster.maxMembers === null || resolvedView.roster.maxMembers === undefined ? "-" : String(resolvedView.roster.maxMembers);
  const minTownHallLabel =
    resolvedView.roster.minTownhall === null || resolvedView.roster.minTownhall === undefined ? "-" : String(resolvedView.roster.minTownhall);
  const signupRoleLines = buildRosterSignupRoleRequirementLines({
    requiredSignupRoleId: resolvedView.roster.requiredSignupRoleId,
    noRoleSignupLimit: resolvedView.roster.noRoleSignupLimit,
  });
  const visitorSignupStatusLine = formatRosterVisitorSignupStatus({
    visitorSignupOpensAt: resolvedView.roster.visitorSignupOpensAt,
    now: options?.now,
  });
  const signupEndStatusLine = formatRosterSignupEndStatus({
    endsAt: resolvedView.roster.endsAt,
    now: options?.now,
  });
  logInvalidRosterVisitorSignupStatus({
    rosterId: resolvedView.roster.id,
    guildId: resolvedView.roster.guildId,
    visitorSignupOpensAt: resolvedView.roster.visitorSignupOpensAt,
  });
  const effectiveState = isRosterSignupWindowOpen(resolvedView.roster, options?.now ?? new Date())
    ? resolvedView.roster.lifecycleState
    : ROSTER_LIFECYCLE_STATE.CLOSED;
  const lines: string[] = [rosterLabel, `State: ${buildRosterStateLabel(effectiveState)}`, ""];
  if (resolvedView.roster.topWarWeightSize === 15 || resolvedView.roster.topWarWeightSize === 30) {
    lines.push(
      formatTopWarWeightSummary(
        summarizeTopWarWeights(
          resolvedView.signups.map((signup) => ({ playerTag: signup.playerTag, weight: signup.weight })),
          resolvedView.roster.topWarWeightSize,
        ),
      ),
    );
    lines.push("");
  }
  if (visitorSignupStatusLine) {
    lines.push(visitorSignupStatusLine);
  }
  if (signupEndStatusLine) {
    lines.push(signupEndStatusLine);
  }
  if (signupRoleLines.length > 0) {
    lines.push(...signupRoleLines);
  }
  if (visitorSignupStatusLine || signupEndStatusLine || signupRoleLines.length > 0) {
    lines.push("");
  }
  lines.push(buildRosterBoardHeaderLine(columns, widths));

  let rowIndex = 1;
  for (const group of groups) {
    lines.push(`**${group.name} - ${group.signupCount}**`);
    const renderedRows = buildRosterBoardRowLines(group.signups, columns, widths, rowIndex);
    lines.push(...renderedRows.lines);
    rowIndex = renderedRows.nextIndex;
    lines.push("");
  }

  if (lines.at(-1) === "") {
    lines.pop();
  }
  lines.push("");
  const summaryParts = [`Total ${view.totalSignupCount}/${maxMembersLabel}`];
  if (resolvedView.roster.minTownhall !== null && resolvedView.roster.minTownhall !== undefined) {
    summaryParts.push(`Min. TH ${minTownHallLabel}`);
  }
  if (resolvedView.roster.minimumWeight !== null && resolvedView.roster.minimumWeight !== undefined) {
    summaryParts.push(`Min. Weight: ${formatRosterBoardWeightValue(resolvedView.roster.minimumWeight) ?? "-"}`);
  }
  if (resolvedView.roster.maximumWeight !== null && resolvedView.roster.maximumWeight !== undefined) {
    summaryParts.push(`Max. Weight: ${formatRosterBoardWeightValue(resolvedView.roster.maximumWeight) ?? "-"}`);
  }
  if (resolvedView.roster.maxTownhall !== null && resolvedView.roster.maxTownhall !== undefined) {
    summaryParts.push(`Max. TH ${String(resolvedView.roster.maxTownhall)}`);
  }
  lines.push(summaryParts.join(" | "));

  const renderedDescription = await renderRosterBoardShortcodes(lines.join("\n"), options?.emojiClient ?? null);
  const split = splitDiscordDescriptionLines(renderedDescription.split("\n"));
  if (!split.ok) {
    throw new Error(`roster_render_overflow: rendered line ${split.lineIndex + 1} exceeds ${split.limit} characters`);
  }
  const embeds = split.descriptions.map((description, index) =>
    new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle(index === 0 ? title : `${title} (continued)`)
      .setDescription(description),
  );
  const embed = embeds[0]!;
  // The names go in a field so a long list never pushes signup rows out of the description.
  const topWeightSize = resolvedView.roster.topWarWeightSize;
  const weightNoteGroups = topWeightSize === 15 || topWeightSize === 30
    ? listTopWarWeightNoteGroups(
        resolvedView.signups.map((signup) => ({ playerTag: signup.playerTag, playerName: signup.playerName, weight: signup.weight, recordedAt: signup.weightRecordedAt })),
        topWeightSize,
        options?.now,
      )
    : [];
  if (weightNoteGroups.length > 0) {
    embeds.at(-1)!.addFields({ name: "⚠️ Weights to check", value: formatTopWarWeightNoteField(weightNoteGroups) });
  }

  const buttonMode = normalizeRosterPostButtonMode(view.roster.postButtonMode);
  const refreshButtonDisabled = options?.refreshButtonDisabled ?? false;
  const buttonRows: ActionRowBuilder<ButtonBuilder>[] = [];
  if (buttonMode !== "archived") {
    const rowButtons: ButtonBuilder[] = [
      new ButtonBuilder()
        .setCustomId(buildRosterPostActionButtonCustomId("refresh", view.roster.id))
        .setEmoji("🔄")
        .setStyle(ButtonStyle.Secondary),
    ];
    rowButtons[0].setDisabled(refreshButtonDisabled);
    if (buttonMode === "standard") {
      rowButtons.push(
        new ButtonBuilder()
          .setCustomId(buildRosterPostActionButtonCustomId("signup", view.roster.id))
          .setLabel("Signup")
          .setStyle(ButtonStyle.Success)
          .setDisabled(
            !isRosterSignupWindowOpen(view.roster, options?.now ?? new Date()),
          ),
        new ButtonBuilder()
          .setCustomId(buildRosterPostActionButtonCustomId("optout", view.roster.id))
          .setLabel("Opt-out")
          .setStyle(ButtonStyle.Danger),
      );
    }
    rowButtons.push(
      new ButtonBuilder()
        .setCustomId(buildRosterPostActionButtonCustomId("settings", view.roster.id))
        .setEmoji("⚙️")
        .setStyle(ButtonStyle.Secondary),
    );
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...rowButtons);
    buttonRows.push(row);
  }

  return { embed, embeds, components: buttonRows };
}

type RosterViewLoadOptions = {
  discordDisplayNamesByUserId?: Map<string, string | null>;
};

type RosterSignupNameSourceMaps = {
  playerCurrentNameByTag: Map<string, string | null>;
  fwaPlayerNameByTag: Map<string, string | null>;
  snapshotByTag: Map<string, RosterSignupNameSourceSnapshotRow>;
  linkByTag: Map<string, RosterSignupNameSourceLinkRow>;
};

type RosterSignupNameSourceSnapshotRow = {
  playerTag: string;
  playerName: string | null;
  clanTag: string | null;
  clanName: string | null;
};

type RosterSignupNameSourceLinkRow = {
  playerTag: string;
  playerName: string | null;
  discordUsername: string | null;
  discordUserId: string | null;
};

async function loadRosterSignupNameSourceMaps(playerTags: string[]): Promise<RosterSignupNameSourceMaps> {
  const normalizedTags = [...new Set(playerTags.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0) {
    return {
      playerCurrentNameByTag: new Map(),
      fwaPlayerNameByTag: new Map(),
      snapshotByTag: new Map(),
      linkByTag: new Map(),
    };
  }

  const [currentRows, fwaRows, snapshotRows, linkRows] = await Promise.all([
    playerCurrentService.listPlayerCurrentByTags(normalizedTags),
    prisma.fwaPlayerCatalog.findMany({
      where: { playerTag: { in: normalizedTags } },
      select: {
        playerTag: true,
        latestName: true,
      },
    }),
    todoSnapshotService.listSnapshotsByPlayerTags({
      playerTags: normalizedTags,
    }),
    prisma.playerLink.findMany({
      where: { playerTag: { in: normalizedTags } },
      select: {
        playerTag: true,
        playerName: true,
        discordUsername: true,
        discordUserId: true,
      },
    }),
  ]);

  const playerCurrentNameByTag = new Map(
    Array.from(currentRows.entries()).map(([playerTag, row]) => [playerTag, normalizeRosterText(row.playerName ?? null)] as const),
  );
  const fwaPlayerNameByTag = new Map<string, string | null>();
  for (const row of fwaRows) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag) continue;
    fwaPlayerNameByTag.set(playerTag, normalizeRosterText(row.latestName ?? null));
  }
  const snapshotByTag = new Map<string, RosterSignupNameSourceSnapshotRow>();
  for (const row of snapshotRows as RosterSignupNameSourceSnapshotRow[]) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag) continue;
    snapshotByTag.set(playerTag, {
      playerTag,
      playerName: normalizeRosterText(row.playerName ?? null),
      clanTag: normalizeClanTag(String(row.clanTag ?? "")) || null,
      clanName: normalizeRosterText(row.clanName ?? null),
    });
  }
  const linkByTag = new Map<string, RosterSignupNameSourceLinkRow>();
  for (const row of linkRows) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag) continue;
    linkByTag.set(playerTag, {
      playerTag,
      playerName: normalizeRosterText(row.playerName ?? null),
      discordUsername: normalizeRosterText(row.discordUsername ?? null),
      discordUserId: normalizeDiscordUserId(row.discordUserId),
    });
  }

  return {
    playerCurrentNameByTag,
    fwaPlayerNameByTag,
    snapshotByTag,
    linkByTag,
  };
}

/** Purpose: the CWL month whose registry names a roster: a season panel roster keeps its own. */
function rosterRegistrySeason(roster: { seasonPublishKey?: string | null }): string {
  return roster.seasonPublishKey?.split(":")[1] ?? resolveCurrentCwlSeasonKey();
}

async function loadRosterView(rosterId: string, options?: RosterViewLoadOptions): Promise<RosterSignupView | null> {
  const roster = await prisma.roster.findUnique({
    where: { id: rosterId },
    select: {
      id: true,
      guildId: true,
      rosterType: true,
      rosterCategory: true,
      title: true,
      clanTag: true,
      startsAt: true,
      endsAt: true,
      visitorSignupOpensAt: true,
      timezone: true,
      displayTimezone: true,
      maxMembers: true,
      maxAccountsPerUser: true,
      minTownhall: true,
      maxTownhall: true,
      minimumWeight: true,
      maximumWeight: true,
      requiredSignupRoleId: true,
      noRoleSignupLimit: true,
      rosterRoleId: true,
      allowMultiSignup: true,
      sortBy: true,
      displayColumns: true,
      topWarWeightSize: true,
      importMembers: true,
      postButtonMode: true,
      lifecycleState: true,
      postedChannelId: true,
      postedMessageId: true,
      postedMessageUrl: true,
      postedAt: true,
      createdByDiscordUserId: true,
      updatedByDiscordUserId: true,
      createdAt: true,
      updatedAt: true,
      seasonPublishKey: true,
    },
  });
  if (!roster) return null;

  const [groups, signups, guildConfig] = await Promise.all([
    prisma.rosterGroup.findMany({
      where: { rosterId: roster.id },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: {
        id: true,
        key: true,
        name: true,
        description: true,
        sortOrder: true,
      },
    }),
    prisma.rosterSignup.findMany({
      where: { rosterId: roster.id },
      select: {
        id: true,
        rosterId: true,
        groupId: true,
        playerTag: true,
        playerName: true,
        discordUserId: true,
        signedUpAt: true,
        createdAt: true,
        updatedAt: true,
        group: {
          select: {
            id: true,
            key: true,
            name: true,
            description: true,
            sortOrder: true,
          },
        },
      },
    }),
    prisma.rosterGuildConfig.findUnique({
      where: { guildId: roster.guildId },
      select: {
        defaultDisplayColumns: true,
      },
    }),
  ]);
  const signupTags = signups.map((signup) => normalizePlayerTag(signup.playerTag)).filter(Boolean);
  const townHallByTag = await loadRosterDisplayTownHallMap({
    clanTag: roster.clanTag,
    playerTags: signupTags,
  });
  const [sourceMaps, resolvedWeightRows, currentClanSnapshotRows] = await Promise.all([
    loadRosterSignupNameSourceMaps(signupTags),
    resolveRosterCurrentWeightRecords({
      playerTags: signupTags,
      guildId: roster.guildId,
      clanTag: roster.clanTag,
    }),
    roster.clanTag
      ? todoSnapshotService.listSnapshotsByClanTag({
          clanTag: roster.clanTag,
          source: "clanTag",
        })
      : Promise.resolve([]),
  ]);
  const snapshotRows = [...sourceMaps.snapshotByTag.values()];
  const discordDisplayNameByUserId = options?.discordDisplayNamesByUserId ?? new Map<string, string | null>();
  const currentClanName =
    currentClanSnapshotRows.find((row) => normalizeRosterText(row.clanName ?? null))?.clanName ??
    snapshotRows.find((row) => normalizeRosterText(row.clanName ?? null))?.clanName ??
    null;
  // Another server's clan is usually not in the CWL registry, so its own clan list supplies the name.
  const guildClanName = isHomeRosterGuild(roster.guildId)
    ? null
    : (await guildClanService.list(roster.guildId)).find(
        (clan) => clan.clanTag === normalizeClanTag(roster.clanTag ?? ""),
      )?.name ?? null;
  const trackedClan =
    roster.rosterType === "CWL" && roster.clanTag
      ? await prisma.cwlTrackedClan.findFirst({
          where: {
            season: rosterRegistrySeason(roster),
            tag: normalizeClanTag(roster.clanTag),
          },
          select: {
            name: true,
            leagueLabel: true,
          },
        })
      : null;
  const signupsWithTownHall = signups.map((signup) => {
    const playerTag = normalizePlayerTag(signup.playerTag);
    const weightRecord = resolvedWeightRows.get(playerTag) ?? null;
    const sourceRow = sourceMaps.snapshotByTag.get(playerTag) ?? null;
    const linkRow = sourceMaps.linkByTag.get(playerTag) ?? null;
    return {
      ...signup,
      townHall: townHallByTag.get(playerTag) ?? null,
      trophies: weightRecord?.trophies ?? null,
      weight: weightRecord?.weight ?? null,
      weightSource: weightRecord?.weightSource ?? "Unknown",
      weightMeasuredAt: weightRecord?.weightMeasuredAt ?? null,
      weightRecordedAt: weightRecord?.weightRecordedAt,
      discordDisplayName: discordDisplayNameByUserId.get(signup.discordUserId) ?? null,
      // A tag relinked since signup has another holder, whom another server must not be shown.
      discordUsername:
        isHomeRosterGuild(roster.guildId) || linkRow?.discordUserId === signup.discordUserId
          ? linkRow?.discordUsername ?? null
          : null,
      playerName: resolveBestRosterPlayerName({
        playerTag,
        rosterPlayerName: signup.playerName ?? null,
        playerCurrentName: sourceMaps.playerCurrentNameByTag.get(playerTag) ?? null,
        fwaPlayerName: sourceMaps.fwaPlayerNameByTag.get(playerTag) ?? null,
        snapshotPlayerName: sourceRow?.playerName ?? null,
        playerLinkPlayerName: linkRow?.playerName ?? null,
      }),
      clanTag: sourceRow?.clanTag ?? null,
      clanName: sourceRow?.clanName ?? null,
    };
  });
  const normalizedTrackedClanName = normalizeRosterText(trackedClan?.name ?? guildClanName);
  const normalizedTrackedClanTag = normalizeClanTag(roster.clanTag ?? "") ?? normalizeRosterText(roster.clanTag ?? null);
  const clanDisplayName =
    roster.rosterType === "CWL"
      ? normalizedTrackedClanName ?? normalizedTrackedClanTag ?? "Roster"
      : normalizeRosterText(currentClanName ?? null) ?? null;
  if (roster.rosterType === "CWL") {
    const displaySource = normalizedTrackedClanName ? "cwl_tracked_clan" : "clan_tag_fallback";
    console.info(
      `[roster] stage=cwl_roster_display_name rosterId=${roster.id} rosterClanTag=${roster.clanTag ?? ""} source=${displaySource} resolvedName=${normalizeRosterText(clanDisplayName) ?? ""}`,
    );
  }
  const sortedSignups = sortRosterSignupsForRoster(signupsWithTownHall, roster.sortBy);
  const signupCountByGroupId = new Map<string, number>();
  for (const signup of sortedSignups) {
    if (!signup.groupId) continue;
    signupCountByGroupId.set(signup.groupId, (signupCountByGroupId.get(signup.groupId) ?? 0) + 1);
  }
  const mappedRoster = mapRosterRecord(roster);

  const payloadView = {
    roster: mappedRoster,
    guildDisplayColumns: normalizeRosterDisplayColumns(guildConfig?.defaultDisplayColumns ?? null),
    clanDisplayName,
    clanLeagueLabel: normalizeRosterText(trackedClan?.leagueLabel ?? null) ?? null,
    groups: groups.map((group) => ({
      ...group,
      signupCount: signupCountByGroupId.get(group.id) ?? 0,
    })),
    signups: sortedSignups.map((signup) => ({
      id: signup.id,
      rosterId: signup.rosterId,
      groupId: signup.groupId,
      playerTag: signup.playerTag,
      playerName: signup.playerName,
      discordUserId: signup.discordUserId,
      signedUpAt: signup.signedUpAt,
      createdAt: signup.createdAt,
      updatedAt: signup.updatedAt,
      townHall: signup.townHall,
      trophies: signup.trophies,
      weight: signup.weight,
      weightSource: signup.weightSource,
      weightMeasuredAt: signup.weightMeasuredAt,
      weightRecordedAt: signup.weightRecordedAt,
      discordDisplayName: signup.discordDisplayName,
      discordUsername: signup.discordUsername,
      clanTag: signup.clanTag,
      clanName: signup.clanName,
      group: signup.group
        ? {
            id: signup.group.id,
            key: signup.group.key,
            name: signup.group.name,
            description: signup.group.description,
            sortOrder: signup.group.sortOrder,
          }
        : null,
    })),
    totalSignupCount: sortedSignups.length,
  } as RosterSignupView & { __resolvedRosterSignupWeights?: true };
  payloadView.__resolvedRosterSignupWeights = true;
  return payloadView;
}

async function getRosterGroupByKey(input: {
  rosterId: string;
  groupKey: string;
}): Promise<RosterGroupRecord | null> {
  const groupKey = normalizeRosterGroupKey(input.groupKey);
  if (!groupKey) return null;

  const group = await prisma.rosterGroup.findFirst({
    where: {
      rosterId: input.rosterId,
      key: groupKey,
    },
    select: {
      id: true,
      key: true,
      name: true,
      description: true,
      sortOrder: true,
    },
  });
  return group;
}

export function buildRosterSignupButtonCustomId(rosterId: string): string {
  return buildRosterPostActionButtonCustomId("signup", rosterId);
}

export function buildRosterRemoveButtonCustomId(rosterId: string): string {
  return buildRosterPostActionButtonCustomId("optout", rosterId);
}

export function isRosterSignupButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_ACTION_PREFIX}:signup:`);
}

export function isRosterRemoveButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_ACTION_PREFIX}:optout:`);
}

export function isRosterPostRefreshButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_ACTION_PREFIX}:refresh:`);
}

export function isRosterPostSettingsButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_ACTION_PREFIX}:settings:`);
}

export function parseRosterSignupButtonCustomId(customId: string): { rosterId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_ACTION_PREFIX || parts[1] !== "signup") {
    return null;
  }
  const rosterId = parts[2]?.trim() ?? "";
  return rosterId ? { rosterId } : null;
}

export function parseRosterRemoveButtonCustomId(customId: string): { rosterId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_ACTION_PREFIX || parts[1] !== "optout") {
    return null;
  }
  const rosterId = parts[2]?.trim() ?? "";
  return rosterId ? { rosterId } : null;
}

export function parseRosterPostRefreshButtonCustomId(customId: string): { rosterId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_ACTION_PREFIX || parts[1] !== "refresh") {
    return null;
  }
  const rosterId = parts[2]?.trim() ?? "";
  return rosterId ? { rosterId } : null;
}

export function parseRosterPostSettingsButtonCustomId(customId: string): { rosterId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_ACTION_PREFIX || parts[1] !== "settings") {
    return null;
  }
  const rosterId = parts[2]?.trim() ?? "";
  return rosterId ? { rosterId } : null;
}

export function isRosterPostSettingsMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_SETTINGS_PREFIX}:`);
}

export function parseRosterPostSettingsMenuCustomId(customId: string): { rosterId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 2 || parts[0] !== ROSTER_POST_SETTINGS_PREFIX) {
    return null;
  }
  const rosterId = parts[1]?.trim() ?? "";
  return rosterId ? { rosterId } : null;
}

export function isRosterPostChangeGroupCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_CHANGE_GROUP_PREFIX}:`);
}

export function parseRosterPostChangeGroupRosterSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_CHANGE_GROUP_PREFIX || parts[1] !== "roster") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterPostChangeGroupGroupSelectMenuCustomId(
  customId: string,
): { kind: "current_group" | "target_group"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_CHANGE_GROUP_PREFIX) {
    return null;
  }
  const kind = parts[1];
  if (kind !== "current_group" && kind !== "target_group") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { kind, sessionId } : null;
}

export function parseRosterPostChangeGroupPlayerSelectMenuCustomId(
  customId: string,
): { sessionId: string; pageIndex: number } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_POST_CHANGE_GROUP_PREFIX || parts[1] !== "players") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  const pageIndex = Math.max(0, Math.trunc(Number(parts[3] ?? 0) || 0));
  return sessionId ? { sessionId, pageIndex } : null;
}

export function parseRosterPostChangeGroupActionButtonCustomId(
  customId: string,
): { action: "confirm" | "cancel" | "previous_page" | "next_page"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_POST_CHANGE_GROUP_PREFIX || parts[1] !== "action") {
    return null;
  }
  const action = parts[2];
  if (action !== "confirm" && action !== "cancel" && action !== "previous_page" && action !== "next_page") {
    return null;
  }
  const sessionId = parts[3]?.trim() ?? "";
  return sessionId ? { action, sessionId } : null;
}

export function isRosterPostChangeRosterCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_CHANGE_ROSTER_PREFIX}:`);
}

export function parseRosterPostChangeRosterCurrentRosterSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_CHANGE_ROSTER_PREFIX || parts[1] !== "current_roster") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterPostChangeRosterTargetRosterSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_CHANGE_ROSTER_PREFIX || parts[1] !== "target_roster") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterPostChangeRosterTargetGroupSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_CHANGE_ROSTER_PREFIX || parts[1] !== "target_group") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterPostChangeRosterPlayerSelectMenuCustomId(
  customId: string,
): { sessionId: string; pageIndex: number } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_POST_CHANGE_ROSTER_PREFIX || parts[1] !== "players") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  if (!sessionId) return null;
  const pageIndex = Math.max(0, Math.trunc(Number(parts[3] ?? 0) || 0));
  return { sessionId, pageIndex };
}

export function parseRosterPostChangeRosterActionButtonCustomId(
  customId: string,
): { action: "confirm" | "cancel" | "previous_page" | "next_page"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_POST_CHANGE_ROSTER_PREFIX || parts[1] !== "action") {
    return null;
  }
  const action = parts[2];
  if (action !== "confirm" && action !== "cancel" && action !== "previous_page" && action !== "next_page") {
    return null;
  }
  const sessionId = parts[3]?.trim() ?? "";
  return sessionId ? { action, sessionId } : null;
}

export function isRosterSelectionMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_SELECTION_PREFIX}:account:`);
}

export function isRosterSelectionGroupMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_SELECTION_PREFIX}:group:`);
}

export function isRosterSelectionActionButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_SELECTION_PREFIX}:action:`);
}

export function parseRosterSelectionMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_SELECTION_PREFIX || parts[1] !== "account") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterSelectionGroupMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_SELECTION_PREFIX || parts[1] !== "group") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterSelectionActionButtonCustomId(
  customId: string,
): { action: "confirm" | "cancel"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_SELECTION_PREFIX || parts[1] !== "action") {
    return null;
  }
  const action = parts[2];
  if (action !== "confirm" && action !== "cancel") {
    return null;
  }
  const sessionId = parts[3]?.trim() ?? "";
  return sessionId ? { action, sessionId } : null;
}

export function isRosterPostUsersUserSelectMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_USERS_PREFIX}:user:`);
}

export function isRosterPostUsersPlayerSelectMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_USERS_PREFIX}:players:`);
}

export function isRosterPostUsersGroupSelectMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_USERS_PREFIX}:group:`);
}

export function isRosterPostUsersActionButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_POST_USERS_PREFIX}:action:`);
}

export function isRosterPingActionButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_PING_PREFIX}:confirm:`);
}

const ROSTER_REPORT_PREFIX = "roster-report";

export function buildRosterReportPingButtonCustomId(rosterId: string): string {
  return `${ROSTER_REPORT_PREFIX}:ping:${String(rosterId ?? "").trim()}`;
}

export function isRosterReportPingButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_REPORT_PREFIX}:ping:`);
}

export function parseRosterReportPingButtonCustomId(customId: string): { rosterId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_REPORT_PREFIX || parts[1] !== "ping") {
    return null;
  }
  const rosterId = parts[2]?.trim() ?? "";
  return rosterId ? { rosterId } : null;
}

export function parseRosterPostUsersUserSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_USERS_PREFIX || parts[1] !== "user") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterPostUsersPlayerSelectMenuCustomId(
  customId: string,
): { sessionId: string; pageIndex: number } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_POST_USERS_PREFIX || parts[1] !== "players") {
    return null;
  }
  const pageIndex = Math.trunc(Number(parts[2] ?? ""));
  const sessionId = parts[3]?.trim() ?? "";
  return Number.isFinite(pageIndex) && pageIndex >= 0 && sessionId ? { sessionId, pageIndex } : null;
}

export function parseRosterPostUsersGroupSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_POST_USERS_PREFIX || parts[1] !== "group") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterPostUsersActionButtonCustomId(
  customId: string,
): { action: "confirm" | "cancel" | "select_group" | "previous_page" | "next_page"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_POST_USERS_PREFIX || parts[1] !== "action") {
    return null;
  }
  const action = parts[2];
  if (action !== "confirm" && action !== "cancel" && action !== "select_group" && action !== "previous_page" && action !== "next_page") {
    return null;
  }
  const sessionId = parts[3]?.trim() ?? "";
  return sessionId ? { action, sessionId } : null;
}

export function isRosterManageAccountSelectMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_MANAGE_PREFIX}:accounts:`);
}

export function isRosterManageGroupSelectMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_MANAGE_PREFIX}:group:`);
}

export function isRosterManageRosterSelectMenuCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_MANAGE_PREFIX}:roster:`);
}

export function isRosterManageActionButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_MANAGE_PREFIX}:action:`);
}

export function isRosterManagePageButtonCustomId(customId: string): boolean {
  return String(customId ?? "").startsWith(`${ROSTER_MANAGE_PREFIX}:page:`);
}

export function parseRosterManageAccountSelectMenuCustomId(
  customId: string,
): { sessionId: string; pageIndex: number } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_MANAGE_PREFIX || parts[1] !== "accounts") {
    return null;
  }
  const pageIndex = Math.trunc(Number(parts[2] ?? ""));
  const sessionId = parts[3]?.trim() ?? "";
  return Number.isFinite(pageIndex) && pageIndex >= 0 && sessionId ? { sessionId, pageIndex } : null;
}

export function parseRosterManageGroupSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_MANAGE_PREFIX || parts[1] !== "group") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterManageRosterSelectMenuCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_MANAGE_PREFIX || parts[1] !== "roster") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

export function parseRosterManageActionButtonCustomId(
  customId: string,
): { action: "confirm" | "cancel" | "back" | "open_weight"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_MANAGE_PREFIX || parts[1] !== "action") {
    return null;
  }
  const action = parts[2];
  if (action !== "confirm" && action !== "cancel" && action !== "back" && action !== "open_weight") {
    return null;
  }
  const sessionId = parts[3]?.trim() ?? "";
  return sessionId ? { action, sessionId } : null;
}

export function parseRosterManagePageButtonCustomId(
  customId: string,
): { action: "previous" | "next"; sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 4 || parts[0] !== ROSTER_MANAGE_PREFIX || parts[1] !== "page") {
    return null;
  }
  const action = parts[2];
  if (action !== "previous" && action !== "next") {
    return null;
  }
  const sessionId = parts[3]?.trim() ?? "";
  return sessionId ? { action, sessionId } : null;
}

export function parseRosterPingActionButtonCustomId(customId: string): { sessionId: string } | null {
  const parts = String(customId ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== ROSTER_PING_PREFIX || parts[1] !== "confirm") {
    return null;
  }
  const sessionId = parts[2]?.trim() ?? "";
  return sessionId ? { sessionId } : null;
}

/** Every roster one open panel session points at. */
function rosterSessionRosterIds(sessionId: string): string[] {
  const manage = getRosterManageSession(sessionId);
  const changeGroup = getRosterPostChangeGroupSession(sessionId);
  const changeRoster = getRosterPostChangeRosterSession(sessionId);
  return [
    getRosterSelectionSession(sessionId)?.rosterId,
    getRosterPingSession(sessionId)?.rosterId,
    manage?.rosterId,
    manage?.selectedTargetRosterId,
    changeGroup?.currentRosterId,
    changeGroup?.selectedCurrentRosterId,
    changeRoster?.sourceRosterId,
    changeRoster?.selectedCurrentRosterId,
    changeRoster?.selectedTargetRosterId,
  ].filter((rosterId): rosterId is string => Boolean(rosterId));
}

/**
 * Purpose: whether any part of a component (its ID segments and menu values) names another server's roster,
 * directly or through a panel session.
 */
export async function referencesForeignRoster(guildId: string, tokens: string[]): Promise<boolean> {
  const ids = [...new Set(tokens.flatMap((token) => [token, ...rosterSessionRosterIds(token)]).filter(Boolean))];
  return ids.length > 0 && (await prisma.roster.count({ where: { id: { in: ids }, guildId: { not: guildId } } })) > 0;
}

export class RosterService {
  async createRoster(input: CreateRosterInput): Promise<RosterRecord> {
    const guildId = String(input.guildId ?? "").trim();
    const rosterType = normalizeRosterType(input.rosterType);
    if (!isSupportedRosterType(rosterType)) {
      throw new Error(`Unsupported roster category: ${rosterType || "unknown"}`);
    }
    const title = normalizeRosterTitle(input.name ?? input.title ?? "");
    if (!title) {
      throw new Error("Roster name is required.");
    }
    const timezone = normalizeRosterDisplayTimezone(input.timezone) ?? "UTC";
    const displayTimezone =
      normalizeRosterDisplayTimezone(input.displayTimezone) ?? timezone;
    const clanTag = input.clanTag ? normalizeClanTag(input.clanTag) : null;
    const rosterCategory = normalizeRosterCategory(input.rosterCategory);
    const maxMembers = normalizeRosterInt(input.maxMembers);
    const maxAccountsPerUser = normalizeRosterInt(input.maxAccountsPerUser);
    const minTownhall = normalizeRosterInt(input.minTownhall);
    const maxTownhall = normalizeRosterInt(input.maxTownhall);
    const minimumWeight = normalizeRosterWeightBound(input.minimumWeight, "minimum_weight");
    const maximumWeight = normalizeRosterWeightBound(input.maximumWeight, "maximum_weight");
    validateRosterWeightBounds(minimumWeight, maximumWeight);
    const requiredSignupRoleId = normalizeRosterRoleId(input.requiredSignupRoleId);
    const noRoleSignupLimit = normalizeRosterNonNegativeInt(input.noRoleSignupLimit) ?? 0;
    const rosterRoleId = normalizeRosterRoleId(input.rosterRoleId);
    const allowMultiSignup = input.allowMultiSignup !== false;
    const sortBy = normalizeRosterSortBy(input.sortBy);
    const displayColumns = serializeRosterDisplayColumns(input.displayColumns);
    const topWarWeightSize = normalizeRosterTopWarWeightSize(input.topWarWeightSize);
    const importMembers = Boolean(input.importMembers);
    const lifecycleState = input.lifecycleState ?? ROSTER_LIFECYCLE_STATE.OPEN;
    const startsAt = input.startsAt ?? new Date();
    const endsAt = input.endsAt ?? null;
    const visitorSignupOpensAt = normalizeRosterDate(input.visitorSignupOpensAt, "visitorSignupOpensAt");
    const createdByDiscordUserId = normalizeDiscordUserId(input.createdByDiscordUserId);
    const updatedByDiscordUserId = normalizeDiscordUserId(input.updatedByDiscordUserId);
    const seedGroups = (Array.isArray(input.groups) && input.groups.length > 0
      ? input.groups
      : [...ROSTER_DEFAULT_GROUPS]
    ).map((group, index) => ({
      key: normalizeRosterGroupKey(group.key),
      name: normalizeRosterTitle(group.name),
      description: normalizeRosterText(group.description),
      sortOrder: Math.trunc(Number(group.sortOrder ?? index) || index),
    }));
    const groups = [...new Map(seedGroups.filter((group) => group.key).map((group) => [group.key, group])).values()]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));

    const created = await prisma.$transaction(async (tx) => {
      const roster = await tx.roster.create({
        data: {
          guildId,
          rosterType,
          rosterCategory,
          title,
          clanTag,
          startsAt,
          endsAt,
          visitorSignupOpensAt,
          timezone,
          displayTimezone,
          maxMembers,
          maxAccountsPerUser,
          minTownhall,
          maxTownhall,
          minimumWeight,
          maximumWeight,
          requiredSignupRoleId,
          noRoleSignupLimit,
          rosterRoleId,
          allowMultiSignup,
          sortBy,
          displayColumns,
          topWarWeightSize,
          importMembers,
          lifecycleState,
          createdByDiscordUserId,
          updatedByDiscordUserId,
          seasonPublishKey: input.seasonPublishKey ?? null,
        },
      });

      if (groups.length > 0) {
        await tx.rosterGroup.createMany({
          data: groups.map((group) => ({
            rosterId: roster.id,
            key: group.key,
            name: group.name,
            description: group.description,
            sortOrder: group.sortOrder,
          })),
        });
      }

      return tx.roster.findUnique({
        where: { id: roster.id },
      });
    });

    if (!created) {
      throw new Error("Failed to create roster.");
    }

    const roster = mapRosterRecord(created);
    if (roster.rosterType === "CWL" && roster.clanTag && input.cocService && isHomeRosterGuild(roster.guildId)) {
      await ensureAndHydrateCwlTrackedClanMetadataForSeason({
        clanTags: [roster.clanTag],
        season: resolveCurrentCwlSeasonKey(),
        cocService: input.cocService,
      }).catch((err) => {
        console.error(
          `[roster] stage=cwl_metadata_hydration_failed roster_id=${roster.id} clan_tag=${roster.clanTag} error=${String((err as Error)?.message ?? err)}`,
        );
      });
    }
    if (importMembers) {
      await this.importRosterMembers({ rosterId: roster.id });
    }
    return roster;
  }

  async recordRosterPostedMessage(input: {
    rosterId: string;
    channelId: string;
    messageId: string;
    continuationMessageIds?: string[];
    messageUrl: string;
    postedByDiscordUserId?: string | null;
    postedAt?: Date | null;
  }): Promise<void> {
    await prisma.roster.update({
      where: { id: input.rosterId },
      data: {
        postedChannelId: String(input.channelId ?? "").trim(),
        postedMessageId: String(input.messageId ?? "").trim(),
        postedContinuationMessageIds: (input.continuationMessageIds ?? []).map((id) => String(id).trim()).filter(Boolean),
        postedMessageUrl: String(input.messageUrl ?? "").trim(),
        postedAt: input.postedAt ?? new Date(),
        updatedByDiscordUserId: normalizeDiscordUserId(input.postedByDiscordUserId),
      },
    });
  }

  async buildRosterSignupPayload(
    rosterId: string,
    _cocService?: CoCService | null,
    options?: RosterSignupPayloadBuildOptions,
  ): Promise<RosterSignupPayload | null> {
    const view = await loadRosterView(rosterId, options);
    if (!view) return null;
    return buildRosterSignupPayloadFromView(view, options);
  }

  async refreshRosterSignupPayload(
    rosterId: string,
    cocService?: CoCService | null,
    options?: RosterSignupPayloadBuildOptions,
  ): Promise<RosterSignupPayload | null> {
    const hydrated = await this.refreshRosterBoardSourceData(rosterId, cocService ?? null, options?.emojiClient ?? null);
    if (!hydrated) return null;
    return this.buildRosterSignupPayload(rosterId, cocService ?? null, options);
  }

  /** Purpose: close due public rosters conditionally while preserving Roster as lifecycle owner. */
  async closeDueRosters(now: Date = new Date()): Promise<RosterDueClosureResult> {
    const currentTime = normalizeRosterPolicyDate(now, "now");
    if (!currentTime) {
      throw new Error("now must be a valid Date.");
    }

    const dueRosters = await prisma.roster.findMany({
      where: {
        lifecycleState: {
          in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.ACTIVE],
        },
        endsAt: {
          lte: currentTime,
        },
      },
      orderBy: [{ endsAt: "asc" }, { id: "asc" }],
      select: ROSTER_RECORD_SELECT,
    });

    const closedRosters: RosterRecord[] = [];
    let failedCount = 0;
    for (const dueRoster of dueRosters) {
      try {
        const updateResult = await prisma.roster.updateMany({
          where: {
            id: dueRoster.id,
            lifecycleState: {
              in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.ACTIVE],
            },
            endsAt: {
              lte: currentTime,
            },
          },
          data: {
            lifecycleState: ROSTER_LIFECYCLE_STATE.CLOSED,
          },
        });
        if (updateResult.count > 0) {
          closedRosters.push(mapRosterRecord(dueRoster));
        }
      } catch (error) {
        failedCount += 1;
        console.error(
          `[roster-lifecycle] close_failed roster_id=${dueRoster.id} error=${String((error as Error)?.message ?? error)}`,
        );
      }
    }

    return {
      dueCount: dueRosters.length,
      closedRosters,
      failedCount,
    };
  }

  /** Purpose: refresh a tracked roster post from persisted DB state for commands and lifecycle jobs. */
  async refreshPostedRoster(input: {
    rosterId: string;
    client: Client;
    cocService?: CoCService | null;
    emojiClient?: Client | null;
    discordDisplayNamesByUserId?: Map<string, string | null>;
  }): Promise<RosterPostedMessageRefreshResult> {
    return withPersistentDiscordMessageLock(`roster:${input.rosterId}`, () => this.refreshPostedRosterUnlocked(input));
  }

  /** Purpose: refresh the persisted roster post while the per-roster operation lock is held. */
  private async refreshPostedRosterUnlocked(input: {
    rosterId: string;
    client: Client;
    cocService?: CoCService | null;
    emojiClient?: Client | null;
    discordDisplayNamesByUserId?: Map<string, string | null>;
  }): Promise<RosterPostedMessageRefreshResult> {
    const rosterView = await this.getRosterView(input.rosterId);
    if (!rosterView) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }
    void refreshSeasonIndexForRoster(input.client, rosterView.roster);
    if (!rosterView.roster.postedChannelId || !rosterView.roster.postedMessageId) {
      return { outcome: "not_posted", rosterId: input.rosterId };
    }

    let channel: any;
    try {
      channel = await input.client.channels.fetch(rosterView.roster.postedChannelId);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return code === 10003
        ? { outcome: "message_not_found", rosterId: input.rosterId }
        : { outcome: "channel_unavailable", rosterId: input.rosterId };
    }
    if (!channel?.isTextBased() || !("messages" in channel)) {
      return { outcome: "channel_unavailable", rosterId: input.rosterId };
    }
    let message: any;
    try {
      message = await channel.messages.fetch({ message: rosterView.roster.postedMessageId, force: true });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return code === 10008 || code === 10003
        ? { outcome: "message_not_found", rosterId: input.rosterId }
        : { outcome: "reconciliation_failed", rosterId: input.rosterId };
    }
    if (!message) return { outcome: "reconciliation_failed", rosterId: input.rosterId };

    const refreshedPayload = input.cocService
      ? await this.refreshRosterSignupPayload(input.rosterId, input.cocService, {
          emojiClient: input.emojiClient ?? input.client,
          discordDisplayNamesByUserId: input.discordDisplayNamesByUserId,
          refreshButtonDisabled: false,
        })
      : await this.buildRosterSignupPayload(input.rosterId, null, {
          emojiClient: input.emojiClient ?? input.client,
          refreshButtonDisabled: false,
        });
    const payloadUnavailable = !refreshedPayload;
    const payload = refreshedPayload ?? await this.buildRosterSignupPayload(input.rosterId, null, {
        emojiClient: input.emojiClient ?? input.client,
        discordDisplayNamesByUserId: input.discordDisplayNamesByUserId,
        refreshButtonDisabled: false,
      });
    if (!payload) return { outcome: "payload_unavailable", rosterId: input.rosterId };

    const primaryMarkers = rosterPageMarkersFromMessage(message);
    let operationId = createRosterMessageOperationId();
    let continuationIds = [...(rosterView.roster.postedContinuationMessageIds ?? [])];
    if (primaryMarkers.length > 0) {
      if (primaryMarkers.length !== 1 || primaryMarkers[0]?.rosterId !== input.rosterId || primaryMarkers[0]?.pageIndex !== 0) {
        return { outcome: "reconciliation_failed", rosterId: input.rosterId };
      }
      operationId = primaryMarkers[0]!.operationId;
      const owned = await findRosterOperationPages({
        client: input.client,
        channel,
        since: rosterView.roster.createdAt,
        rosterId: input.rosterId,
        operationId,
      });
      if (owned === "UNKNOWN") return { outcome: "reconciliation_failed", rosterId: input.rosterId };
      const ordered = orderRosterOperationPages({
        messages: owned,
        rosterId: input.rosterId,
        operationId,
        primaryMessageId: message.id,
      });
      if (!ordered) return { outcome: "reconciliation_failed", rosterId: input.rosterId };
      continuationIds = ordered;
    }
    if (continuationIds.length !== (rosterView.roster.postedContinuationMessageIds ?? []).length ||
      continuationIds.some((id, index) => id !== rosterView.roster.postedContinuationMessageIds?.[index])) {
      try {
        await this.recordRosterPostedMessage({
          rosterId: input.rosterId,
          channelId: message.channelId,
          messageId: message.id,
          messageUrl: message.url,
          continuationMessageIds: continuationIds,
          postedByDiscordUserId: rosterView.roster.updatedByDiscordUserId,
          postedAt: rosterView.roster.postedAt,
        });
      } catch {
        return { outcome: "reconciliation_failed", rosterId: input.rosterId };
      }
    }
    const packed = packRosterMessagePages(payload.embeds ?? [payload.embed], input.rosterId, operationId);
    if (!packed.ok) return { outcome: "payload_unavailable", rosterId: input.rosterId };
    const pages = packed.pages.map((page, index) => ({
      ...(page.content ? { content: page.content } : {}),
      embeds: page.embeds,
      ...(index === 0 ? { components: payload.components } : { components: [] }),
      allowedMentions: { parse: [] as [] },
    }));
    const reconciled = await reconcilePersistentDiscordMessagePages({
      primaryId: message.id,
      continuationIds,
      pages,
      fetch: (id) => channel.messages.fetch({ message: id, force: true }),
      edit: async (target, next) => { await target.edit(next); },
      send: async (next) => {
        if (!("send" in channel) || typeof (channel as { send?: unknown }).send !== "function") {
          throw new Error("channel_cannot_send_continuation");
        }
        return (channel as any).send(next);
      },
      remove: async (target) => { await target.delete(); },
      persistContinuationIds: (continuationMessageIds) => this.recordRosterPostedMessage({
        rosterId: input.rosterId,
        channelId: message.channelId,
        messageId: message.id,
        messageUrl: message.url,
        continuationMessageIds,
        postedByDiscordUserId: rosterView.roster.updatedByDiscordUserId,
        postedAt: rosterView.roster.postedAt,
      }),
    });
    if (!reconciled.ok) {
      console.error(`[roster] event=continuation_reconcile_failed rosterId=${input.rosterId} reason=${reconciled.reason}`);
      return { outcome: "reconciliation_failed", rosterId: input.rosterId };
    }
    return payloadUnavailable
      ? { outcome: "payload_unavailable", rosterId: input.rosterId }
      : { outcome: "refreshed", rosterId: input.rosterId };
  }

  async getRosterGuildDisplayColumns(input: {
    guildId: string;
  }): Promise<RosterDisplayColumnsResolution> {
    const guildId = String(input.guildId ?? "").trim();
    if (!guildId) {
      return {
        columns: [...ROSTER_DEFAULT_DISPLAY_COLUMNS],
        source: "built_in",
      };
    }

    const config = await prisma.rosterGuildConfig.findUnique({
      where: { guildId },
      select: {
        defaultDisplayColumns: true,
      },
    });
    const columns = normalizeRosterDisplayColumns(config?.defaultDisplayColumns ?? null);
    if (columns) {
      return {
        columns,
        source: "server_override",
      };
    }

    return {
      columns: [...ROSTER_DEFAULT_DISPLAY_COLUMNS],
      source: "built_in",
    };
  }

  async setRosterGuildDisplayColumns(input: {
    guildId: string;
    displayColumns: string[];
    updatedByDiscordUserId?: string | null;
  }): Promise<RosterDisplayColumnsResolution> {
    const guildId = String(input.guildId ?? "").trim();
    if (!guildId) {
      throw new Error("guildId is required.");
    }

    const columns = normalizeRosterDisplayColumns(input.displayColumns);
    if (!columns) {
      throw new Error("displayColumns must contain at least one valid roster column.");
    }

    await prisma.rosterGuildConfig.upsert({
      where: { guildId },
      create: {
        guildId,
        defaultDisplayColumns: columns,
        updatedByDiscordUserId: normalizeDiscordUserId(input.updatedByDiscordUserId),
      },
      update: {
        defaultDisplayColumns: columns,
        updatedByDiscordUserId: normalizeDiscordUserId(input.updatedByDiscordUserId),
      },
    });

    return {
      columns,
      source: "server_override",
    };
  }

  async resetRosterGuildDisplayColumns(input: {
    guildId: string;
  }): Promise<RosterDisplayColumnsResolution> {
    const guildId = String(input.guildId ?? "").trim();
    if (guildId) {
      await prisma.rosterGuildConfig.deleteMany({
        where: { guildId },
      });
    }

    return {
      columns: [...ROSTER_DEFAULT_DISPLAY_COLUMNS],
      source: "built_in",
    };
  }

  /** Purpose: refresh the live/persisted board owners for one roster before rerendering its post. */
  async refreshRosterBoardSourceData(
    rosterId: string,
    cocService?: CoCService | null,
    discordClient?: Client | null,
  ): Promise<boolean> {
    const roster = await prisma.roster.findUnique({
      where: { id: rosterId },
      select: {
        id: true,
        guildId: true,
        rosterType: true,
        clanTag: true,
        seasonPublishKey: true,
      },
    });
    if (!roster) return false;

    const rosteredSignups = await prisma.rosterSignup.findMany({
      where: { rosterId: roster.id },
      select: { playerTag: true, playerName: true, discordUserId: true },
    });
    const playerTags = [...new Set(rosteredSignups.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean))];
    if (cocService && playerTags.length > 0) {
      await playerCurrentService.resolveCurrentPlayersForTags({
        playerTags,
        cocService,
        requireFields: ["playerName", "townHall"],
        refreshPolicy: "missing_or_stale",
        maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
      });
    }
    if (cocService && playerTags.length > 0) {
      await todoSnapshotService.refreshSnapshotsForPlayerTags({
        playerTags,
        cocService,
      });
    }

    if (playerTags.length > 0) {
      const nameSources = await loadRosterSignupNameSourceMaps(playerTags);
      const nameUpdates = rosteredSignups.filter((signup) => !isUsableRosterPlayerName(signup.playerName ?? null));
      const repairedNameUpdates = await Promise.all(
        nameUpdates.map(async (signup) => {
          const playerTag = normalizePlayerTag(signup.playerTag);
          if (!playerTag) {
            return { playerTag: null, playerName: null, updatedCount: 0 };
          }

          const currentPlayerName = normalizeRosterText(signup.playerName ?? null);
          const playerName = resolveBestRosterPlayerName({
            playerTag,
            playerCurrentName: nameSources.playerCurrentNameByTag.get(playerTag) ?? null,
            fwaPlayerName: nameSources.fwaPlayerNameByTag.get(playerTag) ?? null,
            snapshotPlayerName: nameSources.snapshotByTag.get(playerTag)?.playerName ?? null,
            playerLinkPlayerName: nameSources.linkByTag.get(playerTag)?.playerName ?? null,
          });
          if (!isUsableRosterPlayerName(playerName)) {
            console.info(
              `[roster] stage=signup_name_refresh roster_id=${roster.id} player_tag=${playerTag} current_name=${currentPlayerName ?? ""} repair_name=none updated_count=0`,
            );
            return { playerTag, playerName: null, updatedCount: 0 };
          }

          const updateResult = await prisma.rosterSignup.updateMany({
            where: {
              rosterId: roster.id,
              playerTag,
              ...(signup.playerName === null || signup.playerName === ""
                ? { OR: [{ playerName: null }, { playerName: "" }] }
                : { playerName: signup.playerName }),
            },
            data: {
              playerName,
            },
          });

          console.info(
            `[roster] stage=signup_name_refresh roster_id=${roster.id} player_tag=${playerTag} current_name=${currentPlayerName ?? ""} repair_name=${playerName} updated_count=${updateResult.count}`,
          );
          return { playerTag, playerName, updatedCount: updateResult.count };
        }),
      );

      const repairedNameCount = repairedNameUpdates.reduce((count, row) => count + (row.updatedCount ?? 0), 0);
      if (repairedNameCount > 0) {
        console.info(`[roster] stage=signup_name_refresh_complete roster_id=${roster.id} repaired_count=${repairedNameCount}`);
      }

      if (discordClient) {
        await backfillMissingDiscordUsernamesForClanMembers({
          memberTagsInOrder: playerTags,
          resolveDiscordUsername: async (discordUserId) => {
            const normalizedDiscordUserId = normalizeDiscordUserId(discordUserId);
            if (!normalizedDiscordUserId) return null;
            const guild = await discordClient.guilds.fetch(roster.guildId).catch(() => null);
            const member = guild ? await guild.members.fetch(normalizedDiscordUserId).catch(() => null) : null;
            const usernameFromMember = normalizeRosterText(member?.user?.username ?? null);
            if (usernameFromMember) {
              return usernameFromMember;
            }
            const user = await discordClient.users.fetch(normalizedDiscordUserId).catch(() => null);
            return normalizeRosterText(user?.username ?? null);
          },
        }).catch((err) => {
          console.error(
            `[roster] stage=discord_username_refresh_failed roster_id=${roster.id} error=${String((err as Error)?.message ?? err)}`,
          );
        });
      }
    }

    const homeRoster = isHomeRosterGuild(roster.guildId);
    if (cocService && roster.clanTag && homeRoster) {
      if (roster.rosterType === "CWL") {
        await cwlStateService.refreshTrackedCwlStateForClan({
          cocService,
          clanTag: roster.clanTag,
        });
      } else if (roster.rosterType === "FWA") {
        await fwaClanMembersSyncService.refreshCurrentClanMembersForClanTags([roster.clanTag], {
          cocService,
        });
      }
    }

    if (cocService && roster.rosterType === "CWL" && roster.clanTag && homeRoster) {
      await refreshCwlTrackedClanMetadataForSeason({
        clanTags: [roster.clanTag],
        season: rosterRegistrySeason(roster),
        // Season publishing wrote this month's registry; a refresh must not add a clan back to it.
        ensureRows: !roster.seasonPublishKey,
        cocService,
      }).catch((err) => {
        console.error(
          `[roster] stage=cwl_metadata_refresh_failed roster_id=${roster.id} clan_tag=${roster.clanTag} error=${String((err as Error)?.message ?? err)}`,
        );
      });
    }

    return true;
  }

  async getRosterView(
    rosterId: string,
    _cocService?: CoCService | null,
    options?: RosterViewLoadOptions,
  ): Promise<RosterSignupView | null> {
    return loadRosterView(rosterId, options);
  }

  async getRosterRoleSyncTargets(input: {
    rosterId: string;
  }): Promise<{
    roster: RosterRecord;
    rosterRoleId: string;
    discordUserIds: string[];
  } | null> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        ...ROSTER_RECORD_SELECT,
      },
    });
    if (!roster) {
      return null;
    }

    const mappedRoster = mapRosterRecord(roster);
    if (!mappedRoster.rosterRoleId) {
      return null;
    }

    const signups = await prisma.rosterSignup.findMany({
      where: { rosterId: mappedRoster.id },
      select: {
        discordUserId: true,
      },
    });
    const discordUserIds = [
      ...new Set(
        signups
          .map((signup) => normalizeDiscordUserId(signup.discordUserId))
          .filter((discordUserId): discordUserId is string => Boolean(discordUserId)),
      ),
    ];

    return {
      roster: mappedRoster,
      rosterRoleId: mappedRoster.rosterRoleId,
      discordUserIds,
    };
  }

  async findGuildRosterById(input: {
    guildId: string;
    rosterId: string;
  }): Promise<RosterRecord | null> {
    const guildId = String(input.guildId ?? "").trim();
    const rosterId = String(input.rosterId ?? "").trim();
    if (!guildId || !rosterId) {
      return null;
    }

    const roster = await prisma.roster.findFirst({
      where: {
        id: rosterId,
        guildId,
      },
      select: ROSTER_RECORD_SELECT,
    });
    return roster ? mapRosterRecord(roster) : null;
  }

  async listGuildRosters(input: {
    guildId: string;
    name?: string | null;
    user?: string | null;
    player?: string | null;
    clan?: string | null;
    limit?: number | null;
  }): Promise<RosterSummaryRecord[]> {
    const guildId = String(input.guildId ?? "").trim();
    if (!guildId) {
      return [];
    }

    const name = normalizeRosterText(input.name);
    const player = normalizeRosterText(input.player);
    const clan = normalizeClanTag(input.clan ?? "");
    const user = normalizeDiscordUserId(input.user ?? "");
    const where: any = { guildId };
    const andConditions: any[] = [];
    if (name) {
      andConditions.push({
        title: {
          contains: name,
          mode: "insensitive",
        },
      });
    }
    if (clan) {
      andConditions.push({
        clanTag: {
          contains: clan,
          mode: "insensitive",
        },
      });
    }
    if (user) {
      andConditions.push({
        signups: {
          some: {
            discordUserId: user,
          },
        },
      });
    }
    if (player) {
      andConditions.push({
        signups: {
          some: {
            OR: [
              {
                playerTag: {
                  contains: player,
                  mode: "insensitive",
                },
              },
              {
                playerName: {
                  contains: player,
                  mode: "insensitive",
                },
              },
            ],
          },
        },
      });
    }
    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const rosterRows = await prisma.roster.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      take: Math.max(1, Math.min(25, Math.trunc(Number(input.limit ?? 25) || 25))),
      select: {
        ...ROSTER_RECORD_SELECT,
        _count: {
          select: {
            groups: true,
            signups: true,
          },
        },
      },
    });

    return rosterRows.map((row) => mapRosterSummaryRecord(row as RosterRecordLike & { _count: { groups: number; signups: number } }));
  }

  /** Purpose: page one guild's published rosters in stable ID order, without hydrating their signups. */
  async listPublishedGuildRosterPage(input: {
    guildId: string;
    rosterTypes: string[];
    lifecycleStates: readonly RosterLifecycleState[];
    take: number;
    after?: string;
  }) {
    return prisma.roster.findMany({
      where: {
        guildId: input.guildId,
        rosterType: { in: input.rosterTypes },
        lifecycleState: { in: [...input.lifecycleStates] },
        postedAt: { not: null },
        ...(input.after ? { id: { lt: input.after } } : {}),
      },
      orderBy: { id: "desc" },
      take: input.take,
      select: {
        id: true,
        rosterType: true,
        title: true,
        clanTag: true,
        lifecycleState: true,
        endsAt: true,
        visitorSignupOpensAt: true,
        _count: { select: { signups: true } },
      },
    });
  }

  /**
   * Purpose: read a bounded group list, the signup total, per-group counts and one signup page of a
   * roster the caller has already scoped to its guild. Signup Discord identities are not selected.
   */
  async readRosterSignupPage(input: {
    rosterId: string;
    take: number;
    groupTake: number;
    after?: string;
  }) {
    const [groupRows, signupCount, signups] = await Promise.all([
      prisma.rosterGroup.findMany({
        where: { rosterId: input.rosterId },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        take: input.groupTake + 1,
        select: { id: true, key: true, name: true },
      }),
      prisma.rosterSignup.count({ where: { rosterId: input.rosterId } }),
      prisma.rosterSignup.findMany({
        where: {
          rosterId: input.rosterId,
          ...(input.after ? { playerTag: { gt: input.after } } : {}),
        },
        orderBy: { playerTag: "asc" },
        take: input.take,
        select: { playerTag: true, playerName: true, groupId: true },
      }),
    ]);
    const groups = groupRows.slice(0, input.groupTake);
    // Counts are read only for the listed groups, so their number stays bounded too.
    const counts = groups.length === 0
      ? []
      : await prisma.rosterSignup.groupBy({
          by: ["groupId"],
          where: { rosterId: input.rosterId, groupId: { in: groups.map((group) => group.id) } },
          _count: { _all: true },
        });
    return {
      groups,
      groupsTruncated: groupRows.length > input.groupTake,
      signupCount,
      signups,
      countByGroupId: new Map(counts.map((row) => [row.groupId, row._count._all])),
    };
  }

  async listRosterSignupsForDiscordUser(input: {
    guildId: string;
    discordUserId: string;
  }): Promise<RosterUserSignupListResult> {
    return listRosterSignupsForDiscordUser(input);
  }

  async listCwlRostersForClan(input: {
    guildId: string;
    clanTag: string;
    query?: string | null;
    limit?: number | null;
  }): Promise<RosterSummaryRecord[]> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!guildId || !clanTag) {
      return [];
    }

    const query = normalizeRosterText(input.query ?? null)?.toLowerCase() ?? "";
    const rosterRows = await prisma.roster.findMany({
      where: {
        guildId,
        rosterType: "CWL",
        clanTag,
        lifecycleState: {
          in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.CLOSED],
        },
        ...(query
          ? {
              title: {
                contains: query,
                mode: "insensitive",
              },
            }
          : {}),
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      take: Math.max(1, Math.min(25, Math.trunc(Number(input.limit ?? 25) || 25))),
      select: {
        ...ROSTER_RECORD_SELECT,
        _count: {
          select: {
            groups: true,
            signups: true,
          },
        },
      },
    });

    return rosterRows.map((row) => mapRosterSummaryRecord(row as RosterRecordLike & { _count: { groups: number; signups: number } }));
  }

  async updateRoster(input: {
    rosterId: string;
    title?: string | null;
    name?: string | null;
    rosterType?: string | null;
    rosterCategory?: string | null;
    clanTag?: string | null;
    timezone?: string | null;
    displayTimezone?: string | null;
    startsAt?: Date | null;
    endsAt?: Date | null;
    visitorSignupOpensAt?: Date | null;
    maxMembers?: number | null;
    maxAccountsPerUser?: number | null;
    minTownhall?: number | null;
    maxTownhall?: number | null;
    minimumWeight?: number | null;
    maximumWeight?: number | null;
    requiredSignupRoleId?: string | null;
    noRoleSignupLimit?: number | null;
    rosterRoleId?: string | null;
    allowMultiSignup?: boolean | null;
    sortBy?: string | null;
    displayColumns?: string[] | null;
    topWarWeightSize?: number | null;
    importMembers?: boolean | null;
    lifecycleState?: RosterLifecycleState | null;
    updatedByDiscordUserId?: string | null;
    /** Stored values the caller edited from; the write is refused if any of them changed since. */
    expected?: Partial<RosterRecord>;
  }): Promise<RosterRecord | null> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        minimumWeight: true,
        maximumWeight: true,
      },
    });
    if (!roster) {
      return null;
    }

    const data: any = {};
    if ((input.name !== undefined && input.name !== null) || (input.title !== undefined && input.title !== null)) {
      data.title = normalizeRosterTitle(input.name ?? input.title ?? "");
    }
    if (input.clanTag !== undefined) {
      data.clanTag = input.clanTag ? normalizeClanTag(input.clanTag) : null;
    }
    if (input.rosterType !== undefined && input.rosterType !== null) {
      const normalizedType = normalizeRosterType(input.rosterType);
      if (!isSupportedRosterType(normalizedType)) {
        throw new Error(`Unsupported roster category: ${normalizedType || "unknown"}`);
      }
      data.rosterType = normalizedType;
    }
    if (input.rosterCategory !== undefined) {
      data.rosterCategory = normalizeRosterCategory(input.rosterCategory);
    }
    if (input.timezone !== undefined) {
      const normalizedTimezone = normalizeRosterDisplayTimezone(input.timezone) ?? "UTC";
      data.timezone = normalizedTimezone;
      if (input.displayTimezone === undefined) {
        data.displayTimezone = normalizedTimezone;
      }
    }
    if (input.displayTimezone !== undefined) {
      data.displayTimezone = normalizeRosterDisplayTimezone(input.displayTimezone);
    }
    if (input.startsAt !== undefined) {
      data.startsAt = input.startsAt;
    }
    if (input.endsAt !== undefined) {
      data.endsAt = input.endsAt;
    }
    if (input.visitorSignupOpensAt !== undefined) {
      data.visitorSignupOpensAt = normalizeRosterDate(input.visitorSignupOpensAt, "visitorSignupOpensAt");
    }
    if (input.maxMembers !== undefined) {
      data.maxMembers = normalizeRosterInt(input.maxMembers);
    }
    if (input.maxAccountsPerUser !== undefined) {
      data.maxAccountsPerUser = normalizeRosterInt(input.maxAccountsPerUser);
    }
    if (input.minTownhall !== undefined) {
      data.minTownhall = normalizeRosterInt(input.minTownhall);
    }
    if (input.maxTownhall !== undefined) {
      data.maxTownhall = normalizeRosterInt(input.maxTownhall);
    }
    if (input.minimumWeight !== undefined) {
      data.minimumWeight = normalizeRosterWeightBound(input.minimumWeight, "minimum_weight");
    }
    if (input.maximumWeight !== undefined) {
      data.maximumWeight = normalizeRosterWeightBound(input.maximumWeight, "maximum_weight");
    }
    if (input.minimumWeight !== undefined || input.maximumWeight !== undefined) {
      validateRosterWeightBounds(
        input.minimumWeight === undefined ? normalizeRosterInt(roster.minimumWeight) : data.minimumWeight,
        input.maximumWeight === undefined ? normalizeRosterInt(roster.maximumWeight) : data.maximumWeight,
      );
    }
    if (input.requiredSignupRoleId !== undefined) {
      data.requiredSignupRoleId = normalizeRosterRoleId(input.requiredSignupRoleId);
    }
    if (input.noRoleSignupLimit !== undefined) {
      data.noRoleSignupLimit = normalizeRosterNonNegativeInt(input.noRoleSignupLimit) ?? 0;
    }
    if (input.rosterRoleId !== undefined) {
      data.rosterRoleId = normalizeRosterRoleId(input.rosterRoleId);
    }
    if (input.allowMultiSignup !== undefined && input.allowMultiSignup !== null) {
      data.allowMultiSignup = Boolean(input.allowMultiSignup);
    }
    if (input.sortBy !== undefined) {
      data.sortBy = normalizeRosterSortBy(input.sortBy);
    }
    if (input.displayColumns !== undefined) {
      data.displayColumns = serializeRosterDisplayColumns(input.displayColumns);
    }
    if (input.topWarWeightSize !== undefined) {
      data.topWarWeightSize = normalizeRosterTopWarWeightSize(input.topWarWeightSize);
    }
    if (input.importMembers !== undefined && input.importMembers !== null) {
      data.importMembers = Boolean(input.importMembers);
    }
    if (input.lifecycleState !== undefined && input.lifecycleState !== null) {
      data.lifecycleState = input.lifecycleState;
    }
    if (input.updatedByDiscordUserId !== undefined) {
      data.updatedByDiscordUserId = normalizeDiscordUserId(input.updatedByDiscordUserId);
    }

    let updated: any;
    try {
      updated = await prisma.roster.update({
        where: { ...((input.expected ?? {}) as object), id: roster.id },
        data,
        select: ROSTER_RECORD_SELECT,
      });
    } catch (error) {
      const candidate = error as { code?: unknown; meta?: unknown };
      if (input.expected && candidate?.code === "P2025") {
        throw new RosterStaleWriteError();
      }
      if (
        candidate?.code === "P2004" &&
        JSON.stringify(candidate.meta ?? {}).includes("Roster_weight_bounds_check")
      ) {
        throw new Error("Minimum account weight cannot be greater than maximum account weight.");
      }
      throw error;
    }
    const mapped = mapRosterRecord(updated);
    if (input.importMembers) {
      await this.importRosterMembers({ rosterId: mapped.id });
    }
    return mapped;
  }

  async deleteRoster(input: {
    rosterId: string;
  }): Promise<
    | {
        outcome: "deleted";
        roster: RosterRecord;
      }
    | {
        outcome: "roster_not_found";
        rosterId: string;
      }
  > {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: ROSTER_RECORD_SELECT,
    });
    if (!roster) {
      return {
        outcome: "roster_not_found",
        rosterId: input.rosterId,
      };
    }

    await prisma.roster.delete({
      where: { id: roster.id },
    });

    return {
      outcome: "deleted",
      roster: mapRosterRecord(roster),
    };
  }

  async importRosterMembers(input: { rosterId: string }): Promise<{
    importedCount: number;
    skippedCount: number;
  }> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        rosterType: true,
        rosterCategory: true,
        clanTag: true,
        importMembers: true,
      },
    });
    if (!roster || !roster.importMembers || !roster.clanTag) {
      return { importedCount: 0, skippedCount: 0 };
    }

    const defaultGroup = await prisma.rosterGroup.findFirst({
      where: { rosterId: roster.id },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: {
        id: true,
        key: true,
        name: true,
        description: true,
        sortOrder: true,
      },
    });
    if (!defaultGroup) {
      return { importedCount: 0, skippedCount: 0 };
    }

    const candidateGroups = new Map<string, string[]>();
    if (roster.rosterType === "CWL") {
      const entries = await cwlStateService.listSeasonRosterForClan({ clanTag: roster.clanTag });
      for (const entry of entries) {
        if (!entry.linkedDiscordUserId) continue;
        const playerTag = normalizePlayerTag(entry.playerTag);
        if (!playerTag) continue;
        const existing = candidateGroups.get(entry.linkedDiscordUserId) ?? [];
        existing.push(playerTag);
        candidateGroups.set(entry.linkedDiscordUserId, existing);
      }
    } else if (roster.rosterType === "FWA") {
      const rows = await prisma.fwaClanMemberCurrent.findMany({
        where: { clanTag: roster.clanTag },
        select: {
          playerTag: true,
          playerName: true,
        },
      });
      const linkedRows = rows.length > 0
        ? await prisma.playerLink.findMany({
            where: {
              playerTag: { in: rows.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean) },
              discordUserId: { not: null },
            },
            select: {
              playerTag: true,
              discordUserId: true,
            },
          })
        : [];
      const discordUserIdByTag = new Map(
        linkedRows
          .map((row) => [normalizePlayerTag(row.playerTag), normalizeDiscordUserId(row.discordUserId)] as const)
          .filter((entry): entry is readonly [string, string] => Boolean(entry[0] && entry[1])),
      );
      for (const row of rows) {
        const playerTag = normalizePlayerTag(row.playerTag);
        if (!playerTag) continue;
        const discordUserId = discordUserIdByTag.get(playerTag) ?? null;
        if (!discordUserId) continue;
        const existing = candidateGroups.get(discordUserId) ?? [];
        existing.push(playerTag);
        candidateGroups.set(discordUserId, existing);
      }
    }

    let importedCount = 0;
    let skippedCount = 0;
    for (const [discordUserId, playerTags] of candidateGroups.entries()) {
      const result = await this.signupLinkedAccounts({
        rosterId: roster.id,
        groupKey: defaultGroup.key,
        discordUserId,
        playerTags,
      });
      if (result.outcome === "created") {
        importedCount += result.createdTags.length;
        skippedCount += Math.max(0, playerTags.length - result.createdTags.length);
      } else if (result.outcome === "already_signed_up") {
        skippedCount += result.duplicateTags.length;
      } else {
        skippedCount += playerTags.length;
      }
    }

    return { importedCount, skippedCount };
  }

  async findCwlRosterForClan(input: {
    guildId: string;
    clanTag: string;
    season?: string;
    includeArchived?: boolean;
  }): Promise<RosterRecord | null> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeClanTag(input.clanTag);
    if (!guildId || !clanTag) {
      return null;
    }

    const season = String(input.season ?? resolveCurrentCwlSeasonKey()).trim();
    const lifecycleFilter = input.includeArchived
      ? undefined
      : { in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.CLOSED, ROSTER_LIFECYCLE_STATE.ACTIVE] };

    const select = {
      ...ROSTER_RECORD_SELECT,
    } as const;

    const currentSeasonRoster = await prisma.roster.findFirst({
      where: {
        guildId,
        rosterType: "CWL",
        rosterCategory: "signup",
        clanTag,
        title: { contains: season },
        ...(lifecycleFilter ? { lifecycleState: lifecycleFilter } : {}),
      },
      orderBy: [{ postedAt: "desc" }, { createdAt: "desc" }],
      select,
    });
    if (currentSeasonRoster) {
      return mapRosterRecord(currentSeasonRoster);
    }

    const fallbackRoster = await prisma.roster.findFirst({
      where: {
        guildId,
        rosterType: "CWL",
        rosterCategory: "signup",
        clanTag,
        ...(lifecycleFilter ? { lifecycleState: lifecycleFilter } : {}),
      },
      orderBy: [{ postedAt: "desc" }, { createdAt: "desc" }],
      select,
    });
    return fallbackRoster ? mapRosterRecord(fallbackRoster) : null;
  }

  async updateRosterLifecycleState(input: {
    rosterId: string;
    lifecycleState: RosterLifecycleState;
    updatedByDiscordUserId?: string | null;
  }): Promise<RosterLifecycleUpdateResult> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        guildId: true,
        rosterType: true,
        clanTag: true,
        minTownhall: true,
        maxTownhall: true,
        lifecycleState: true,
        endsAt: true,
      },
    });
    if (!roster) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }

    const effectiveLifecycleState =
      (input.lifecycleState === ROSTER_LIFECYCLE_STATE.OPEN || input.lifecycleState === ROSTER_LIFECYCLE_STATE.ACTIVE) &&
      !isRosterSignupWindowOpen(
        { lifecycleState: input.lifecycleState, endsAt: roster.endsAt },
        new Date(),
      )
        ? ROSTER_LIFECYCLE_STATE.CLOSED
        : input.lifecycleState;

    await prisma.roster.update({
      where: { id: roster.id },
      data: {
        lifecycleState: effectiveLifecycleState,
        updatedByDiscordUserId: normalizeDiscordUserId(input.updatedByDiscordUserId),
      },
    });
    return {
      outcome: "updated",
      rosterId: roster.id,
      lifecycleState: effectiveLifecycleState,
    };
  }

  async updateRosterPostButtonMode(input: {
    rosterId: string;
    postButtonMode: RosterPostButtonMode;
    updatedByDiscordUserId?: string | null;
  }): Promise<{ outcome: "updated" | "roster_not_found"; rosterId: string; postButtonMode?: RosterPostButtonMode }> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
      },
    });
    if (!roster) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }

    await prisma.roster.update({
      where: { id: roster.id },
      data: {
        postButtonMode: normalizeRosterPostButtonMode(input.postButtonMode),
        updatedByDiscordUserId: normalizeDiscordUserId(input.updatedByDiscordUserId),
      },
    });
    return {
      outcome: "updated",
      rosterId: roster.id,
      postButtonMode: normalizeRosterPostButtonMode(input.postButtonMode),
    };
  }

  async clearRosterSignups(input: {
    rosterId: string;
    updatedByDiscordUserId?: string | null;
  }): Promise<
    | {
        outcome: "cleared";
        rosterId: string;
        removedCount: number;
      }
    | {
        outcome: "nothing_cleared";
        rosterId: string;
        removedCount: number;
      }
    | {
        outcome: "roster_not_found";
        rosterId: string;
      }
    | {
        outcome: "roster_archived";
        rosterId: string;
      }
  > {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        lifecycleState: true,
      },
    });
    if (!roster) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }
    if (!canManagerMutateRoster(roster.lifecycleState)) {
      return { outcome: "roster_archived", rosterId: roster.id };
    }

    const deleteResult = await prisma.rosterSignup.deleteMany({
      where: { rosterId: roster.id },
    });
    if (deleteResult.count > 0) {
      await prisma.roster.update({
        where: { id: roster.id },
        data: {
          updatedByDiscordUserId: normalizeDiscordUserId(input.updatedByDiscordUserId),
        },
      });
    }

    return {
      outcome: deleteResult.count > 0 ? "cleared" : "nothing_cleared",
      rosterId: roster.id,
      removedCount: deleteResult.count,
    };
  }

  async addRosterSignupsForManager(input: {
    rosterId: string;
    groupKey: string;
    playerTags?: string[] | null;
    updatedByDiscordUserId?: string | null;
    cocService?: CoCService | null;
    bypassEligibility?: boolean;
    holders?: VisibleRosterHolders;
  }): Promise<SignupLinkedAccountsResult> {
    const bypassEligibility = input.bypassEligibility ?? false;
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        guildId: true,
        rosterType: true,
        clanTag: true,
        minTownhall: true,
        maxTownhall: true,
        maximumWeight: true,
        lifecycleState: true,
      },
    });
    const requestedTags = normalizeRosterPlayerTags(
      Array.isArray(input.playerTags) ? input.playerTags : [],
    );
    if (!roster) {
      return {
        outcome: "roster_not_found",
        rosterId: input.rosterId,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        linkedTags: [],
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags: requestedTags,
      };
    }
    if (!canManagerMutateRoster(roster.lifecycleState)) {
      return {
        outcome: "roster_archived",
        rosterId: roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        linkedTags: [],
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags: requestedTags,
      };
    }
    const allLinkedAccounts = await prisma.playerLink.findMany({
      where: {
        playerTag: { in: requestedTags },
        discordUserId: { not: null },
      },
      select: {
        playerTag: true,
        discordUserId: true,
        playerName: true,
      },
    });
    // A tag whose holder this server may not see reads as not linked.
    const linkedAccounts = await visibleRosterLinks(roster.guildId, allLinkedAccounts, input.holders);
    const linkedByTag = new Map<string, (typeof linkedAccounts)[number]>();
    for (const row of linkedAccounts) {
      const playerTag = normalizePlayerTag(row.playerTag);
      if (!playerTag) continue;
      linkedByTag.set(playerTag, row);
    }
    const linkedTags = requestedTags.filter((tag) => linkedByTag.has(tag));
    const missingLinkedTags = requestedTags.filter((tag) => !linkedByTag.has(tag));
    const group = await getRosterGroupByKey({ rosterId: roster.id, groupKey: input.groupKey });

    if (!group) {
      return {
        outcome: "group_not_found",
        rosterId: roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        linkedTags,
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags,
      };
    }

    if (linkedTags.length <= 0) {
      return {
        outcome: "no_linked_accounts",
        rosterId: roster.id,
        groupKey: group.key,
        groupName: group.name,
        requestedTags,
        linkedTags: [],
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags,
      };
    }

    const townHallGated = isRosterTownHallGated(roster);
    const existing = await prisma.rosterSignup.findMany({
      where: {
        rosterId: roster.id,
        playerTag: { in: linkedTags },
      },
      select: { playerTag: true },
    });
    const existingTags = new Set(existing.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean));
    const createdTags = linkedTags.filter((tag) => !existingTags.has(tag));
    const duplicateTags = linkedTags.filter((tag) => existingTags.has(tag));
    const resolvedCurrentCandidates =
      createdTags.length > 0
        ? await playerCurrentService.resolveCurrentPlayersForTags({
            playerTags: createdTags,
            cocService: input.cocService ?? null,
            requireFields: !bypassEligibility && townHallGated ? ["townHall"] : ["playerName"],
            refreshPolicy: "missing_or_stale",
            maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
          })
        : new Map();
    const nameSources = createdTags.length > 0 ? await loadRosterSignupNameSourceMaps(createdTags) : null;

    if (!bypassEligibility && townHallGated && createdTags.length > 0) {
      const minTownhall = normalizeRosterInt(roster.minTownhall);
      const maxTownhall = normalizeRosterInt(roster.maxTownhall);
      const blockedUnavailableTags: string[] = [];
      const blockedUnavailableAccounts: RosterAccountIdentity[] = [];
      const blockedOutOfRangeTags: string[] = [];
      const blockedOutOfRangeAccounts: RosterAccountIdentity[] = [];
      for (const tag of createdTags) {
        const blockedAccount = {
          playerTag: tag,
          playerName: resolveBestRosterPlayerName({
            playerTag: tag,
            playerCurrentName: nameSources?.playerCurrentNameByTag.get(tag) ?? null,
            fwaPlayerName: nameSources?.fwaPlayerNameByTag.get(tag) ?? null,
            snapshotPlayerName: nameSources?.snapshotByTag.get(tag)?.playerName ?? null,
            playerLinkPlayerName: nameSources?.linkByTag.get(tag)?.playerName ?? null,
          }),
        };
        const townHall = normalizeRosterInt(resolvedCurrentCandidates.get(tag)?.townHall ?? null);
        if (townHall === null) {
          blockedUnavailableTags.push(tag);
          blockedUnavailableAccounts.push(blockedAccount);
          continue;
        }
        if ((minTownhall !== null && townHall < minTownhall) || (maxTownhall !== null && townHall > maxTownhall)) {
          blockedOutOfRangeTags.push(tag);
          blockedOutOfRangeAccounts.push(blockedAccount);
        }
      }
      logRosterTownHallResolutionDiagnostics({
        rosterId: roster.id,
        rosterType: roster.rosterType,
        clanTag: roster.clanTag,
        requestedTags,
        linkedTags,
        resolution: {
          townHallByTag: new Map(
            createdTags
              .map((tag) => [tag, normalizeRosterInt(resolvedCurrentCandidates.get(tag)?.townHall ?? null)] as const)
              .filter((entry): entry is readonly [string, number] => entry[1] !== null),
          ),
          detailByTag: new Map(
            createdTags.map((tag) => [
              tag,
              {
                source: "live_refresh" as const,
                townHall: normalizeRosterInt(resolvedCurrentCandidates.get(tag)?.townHall ?? null),
                primarySourceHit: false,
                snapshotSourceHit: false,
                liveRefreshInvoked: Boolean(resolvedCurrentCandidates.get(tag)?.liveRefreshInvoked),
              },
            ] as const),
          ),
          liveRefreshInvoked: createdTags.some((tag) => Boolean(resolvedCurrentCandidates.get(tag)?.liveRefreshInvoked)),
          missingTags: createdTags.filter((tag) => normalizeRosterInt(resolvedCurrentCandidates.get(tag)?.townHall ?? null) === null),
        } as RosterTownHallResolution,
        blockedUnavailableTags,
        blockedOutOfRangeTags,
        cocServicePresent: Boolean(input.cocService),
      });
      if (blockedUnavailableTags.length > 0) {
        return {
          outcome: "townhall_unavailable",
          rosterId: roster.id,
          groupKey: group.key,
          groupName: group.name,
          requestedTags,
          linkedTags,
          createdTags: [],
          createdAccounts: [],
          duplicateTags,
          missingLinkedTags,
          blockedTags: blockedUnavailableTags,
          blockedAccounts: blockedUnavailableAccounts,
        };
      }
      if (blockedOutOfRangeTags.length > 0) {
        return {
          outcome: "townhall_out_of_range",
          rosterId: roster.id,
          groupKey: group.key,
          groupName: group.name,
          requestedTags,
          linkedTags,
          createdTags: [],
          createdAccounts: [],
          duplicateTags,
          missingLinkedTags,
          blockedTags: blockedOutOfRangeTags,
          blockedAccounts: blockedOutOfRangeAccounts,
        };
      }
    }

    const overrideWarnings: string[] = [];
    const maximumWeight = normalizeRosterInt(roster.maximumWeight);
    if (maximumWeight !== null && createdTags.length > 0) {
      let weightLookup: Map<string, RosterSignupWeightGateRecord> | null = null;
      try {
        weightLookup = await loadRosterSignupWeightLookup({
          playerTags: createdTags,
          minimumWeight: null,
          maximumWeight,
          guildId: roster.guildId,
          clanTag: roster.clanTag,
        });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : "unknown";
        console.warn(`[roster] manager_add_weight_warning_unavailable rosterId=${roster.id} errorName=${errorName}`);
      }
      for (const tag of createdTags) {
        const status = weightLookup?.get(tag)?.status ?? "unavailable";
        if (status !== "above_maximum" && status !== "unavailable") continue;
        const name = resolveBestRosterPlayerName({
          playerTag: tag,
          playerCurrentName: nameSources?.playerCurrentNameByTag.get(tag) ?? null,
          fwaPlayerName: nameSources?.fwaPlayerNameByTag.get(tag) ?? null,
          snapshotPlayerName: nameSources?.snapshotByTag.get(tag)?.playerName ?? null,
          playerLinkPlayerName: nameSources?.linkByTag.get(tag)?.playerName ?? null,
        });
        overrideWarnings.push(
          `${name && name !== tag ? `${name} (${tag})` : tag} ${status === "above_maximum" ? `exceeds the ${formatRosterBoardWeightValue(maximumWeight)} maximum weight` : "weight status unavailable"}; staff override applied.`,
        );
      }
    }
    if (roster.rosterType === "CWL" && createdTags.length > 0) {
      const conflictLookup = await loadCwlRosterSignupConflictLookup({
        guildId: roster.guildId,
        currentRosterId: roster.id,
        playerTags: createdTags,
      });
      for (const tag of createdTags) {
        const conflict = conflictLookup.get(tag) ?? null;
        if (!conflict) {
          continue;
        }
        overrideWarnings.push(
          formatRosterOverrideWarning({
            playerTag: tag,
            playerName: resolveBestRosterPlayerName({
              playerTag: tag,
              playerCurrentName: nameSources?.playerCurrentNameByTag.get(tag) ?? null,
              fwaPlayerName: nameSources?.fwaPlayerNameByTag.get(tag) ?? null,
              snapshotPlayerName: nameSources?.snapshotByTag.get(tag)?.playerName ?? null,
              playerLinkPlayerName: nameSources?.linkByTag.get(tag)?.playerName ?? null,
            }),
            conflictingRosterTitle: conflict.conflictingRosterTitle,
          }),
        );
      }
      if (overrideWarnings.length > 0) {
        for (const warning of overrideWarnings) {
          console.info(
            [
              "[roster] signup_conflict_override",
              `rosterId=${roster.id}`,
              `groupKey=${group.key}`,
              `warning=${warning}`,
            ].join(" "),
          );
        }
      }
    }

    if (createdTags.length > 0) {
      await prisma.rosterSignup.createMany({
        data: createdTags.map((playerTag) => {
          return {
            rosterId: roster.id,
            groupId: group.id,
            playerTag,
            playerName: resolveBestRosterPlayerName({
              playerTag,
              playerCurrentName: nameSources?.playerCurrentNameByTag.get(playerTag) ?? null,
              fwaPlayerName: nameSources?.fwaPlayerNameByTag.get(playerTag) ?? null,
              snapshotPlayerName: nameSources?.snapshotByTag.get(playerTag)?.playerName ?? null,
              playerLinkPlayerName: nameSources?.linkByTag.get(playerTag)?.playerName ?? null,
            }),
            discordUserId:
              normalizeDiscordUserId(nameSources?.linkByTag.get(playerTag)?.discordUserId ?? null) ??
              input.updatedByDiscordUserId ??
              "",
          };
        }),
        skipDuplicates: true,
      });
    }
    const createdAccounts = createdTags.map((playerTag) => {
      return {
        playerTag,
        playerName: resolveBestRosterPlayerName({
          playerTag,
          playerCurrentName: nameSources?.playerCurrentNameByTag.get(playerTag) ?? null,
          fwaPlayerName: nameSources?.fwaPlayerNameByTag.get(playerTag) ?? null,
          snapshotPlayerName: nameSources?.snapshotByTag.get(playerTag)?.playerName ?? null,
          playerLinkPlayerName: nameSources?.linkByTag.get(playerTag)?.playerName ?? null,
        }),
      };
    });

    return {
      outcome: createdTags.length > 0 ? "created" : "already_signed_up",
      rosterId: roster.id,
      groupKey: group.key,
      groupName: group.name,
      requestedTags,
      linkedTags,
      createdTags,
      createdAccounts,
      duplicateTags,
      missingLinkedTags,
      warnings: overrideWarnings,
    };
  }

  async moveRosterSignups(input: {
    rosterId: string;
    groupKey: string;
    playerTags?: string[] | null;
    updatedByDiscordUserId?: string | null;
  }): Promise<RosterManagerMoveSignupsResult> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        lifecycleState: true,
      },
    });
    const requestedTags = normalizeRosterPlayerTags(
      Array.isArray(input.playerTags) ? input.playerTags : [],
    );
    const logMoveOutcome = (
      result: RosterManagerMoveSignupsResult & { groupName: string | null },
    ): RosterManagerMoveSignupsResult => {
      console.info(
        [
          "[roster] move_signups_result",
          `rosterId=${result.rosterId}`,
          `destinationGroupKey=${result.groupKey}`,
          `destinationGroupName=${result.groupName ?? ""}`,
          `requestedCount=${requestedTags.length}`,
          `movedCount=${result.movedTags.length}`,
          `duplicateCount=${result.duplicateTags.length}`,
          `missingCount=${result.missingTags.length}`,
          `outcome=${result.outcome}`,
        ].join(" "),
      );
      return result;
    };
    if (!roster) {
      return logMoveOutcome({
        outcome: "roster_not_found",
        rosterId: input.rosterId,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        movedTags: [],
        duplicateTags: [],
        missingTags: requestedTags,
      });
    }
    if (!canManagerMutateRoster(roster.lifecycleState)) {
      return logMoveOutcome({
        outcome: "roster_archived",
        rosterId: roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        movedTags: [],
        duplicateTags: [],
        missingTags: requestedTags,
      });
    }

    const group = await getRosterGroupByKey({ rosterId: roster.id, groupKey: input.groupKey });
    if (!group) {
      return logMoveOutcome({
        outcome: "group_not_found",
        rosterId: roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        movedTags: [],
        duplicateTags: [],
        missingTags: requestedTags,
      });
    }

    const existing = await prisma.rosterSignup.findMany({
      where: {
        rosterId: roster.id,
        playerTag: { in: requestedTags },
      },
      select: {
        playerTag: true,
        groupId: true,
      },
    });
    const existingByTag = new Map(
      existing.map((row) => [normalizePlayerTag(row.playerTag), row] as const).filter((entry) => Boolean(entry[0])),
    );
    const missingTags = requestedTags.filter((tag) => !existingByTag.has(tag));
    const duplicateTags = requestedTags.filter((tag) => existingByTag.get(tag)?.groupId === group.id);
    const movedTags = requestedTags.filter(
      (tag) => existingByTag.has(tag) && existingByTag.get(tag)?.groupId !== group.id,
    );

    if (movedTags.length > 0) {
      await prisma.rosterSignup.updateMany({
        where: {
          rosterId: roster.id,
          playerTag: { in: movedTags },
        },
        data: {
          groupId: group.id,
        },
      });
    }

    return logMoveOutcome({
      outcome: movedTags.length > 0 ? "moved" : "nothing_moved",
      rosterId: roster.id,
      groupKey: group.key,
      groupName: group.name,
      requestedTags,
      movedTags,
      duplicateTags,
      missingTags,
    });
  }

  async changeRosterSignups(input: {
    sourceRosterId: string;
    targetRosterId: string;
    targetGroupKey?: string | null;
    playerTags?: string[] | null;
    updatedByDiscordUserId?: string | null;
    cocService?: CoCService | null;
    bypassEligibility?: boolean;
  }): Promise<ChangeRosterSignupsResult> {
    const bypassEligibility = input.bypassEligibility ?? false;
    const requestedTags = normalizeRosterPlayerTags(Array.isArray(input.playerTags) ? input.playerTags : []);
    if (requestedTags.length <= 0) {
      return {
        outcome: "nothing_changed",
        sourceRosterId: input.sourceRosterId,
        sourceRosterTitle: "Unknown Roster",
        targetRosterId: input.targetRosterId,
        targetRosterTitle: "Unknown Roster",
        targetRosterClanTag: null,
        targetRosterClanName: null,
        targetGroupKey: null,
        targetGroupName: null,
        requestedTags,
        movedTags: [],
        movedAccounts: [],
        duplicateTags: [],
        missingTags: [],
        blockedTags: [],
        blockedAccounts: [],
      };
    }

    const result = await prisma.$transaction(async (tx: any) => {
      const sourceRoster = await tx.roster.findUnique({
        where: { id: input.sourceRosterId },
        select: {
          id: true,
          guildId: true,
          lifecycleState: true,
          rosterType: true,
          rosterCategory: true,
          title: true,
          clanTag: true,
          maxMembers: true,
          maxAccountsPerUser: true,
          minTownhall: true,
          maxTownhall: true,
          allowMultiSignup: true,
        },
      });
      if (!sourceRoster) {
        return {
          outcome: "roster_not_found",
          sourceRosterId: input.sourceRosterId,
          targetRosterId: input.targetRosterId,
          requestedTags,
          movedTags: [],
          movedAccounts: [],
          duplicateTags: [],
          missingTags: requestedTags,
          blockedTags: [],
          blockedAccounts: [],
        } as const;
      }
      if (!canManagerMutateRoster(sourceRoster.lifecycleState)) {
        return {
          outcome: "source_roster_archived",
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: input.targetRosterId,
          targetRosterTitle: "Unknown Roster",
          requestedTags,
          movedTags: [],
          movedAccounts: [],
          duplicateTags: [],
          missingTags: requestedTags,
          blockedTags: [],
          blockedAccounts: [],
        } as const;
      }

      const targetRoster = await tx.roster.findFirst({
        where: {
          id: input.targetRosterId,
          guildId: sourceRoster.guildId,
        },
        select: {
          id: true,
          lifecycleState: true,
          rosterType: true,
          rosterCategory: true,
          title: true,
          clanTag: true,
          maxMembers: true,
          maxAccountsPerUser: true,
          minTownhall: true,
          maxTownhall: true,
          allowMultiSignup: true,
        },
      });
      if (!targetRoster) {
        return {
          outcome: "target_roster_not_found",
          sourceRosterId: sourceRoster.id,
          targetRosterId: input.targetRosterId,
          requestedTags,
          movedTags: [],
          movedAccounts: [],
          duplicateTags: [],
          missingTags: requestedTags,
          blockedTags: [],
          blockedAccounts: [],
        } as const;
      }
      if (sourceRoster.id === targetRoster.id) {
        return {
          outcome: "same_roster",
          sourceRosterId: sourceRoster.id,
          targetRosterId: targetRoster.id,
          requestedTags,
          movedTags: [],
          movedAccounts: [],
          duplicateTags: [],
          missingTags: requestedTags,
          blockedTags: [],
          blockedAccounts: [],
        } as const;
      }
      if (!canManagerMutateRoster(targetRoster.lifecycleState)) {
        return {
          outcome: "target_roster_archived",
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: targetRoster.id,
          targetRosterTitle: targetRoster.title,
          requestedTags,
          movedTags: [],
          movedAccounts: [],
          duplicateTags: [],
          missingTags: requestedTags,
          blockedTags: [],
          blockedAccounts: [],
        } as const;
      }

      type ChangeRosterGroupRow = {
        id: string;
        key: string;
        name: string;
        description: string | null;
        sortOrder: number;
      };
      type ChangeRosterSignupRow = {
        id: string;
        rosterId: string;
        groupId: string | null;
        playerTag: string;
        playerName: string | null;
        discordUserId: string;
        group: ChangeRosterGroupRow | null;
      };

      const targetGroups = (await tx.rosterGroup.findMany({
        where: { rosterId: targetRoster.id },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        select: {
          id: true,
          key: true,
          name: true,
          description: true,
          sortOrder: true,
        },
      })) as ChangeRosterGroupRow[];
      const targetGroupKeyInput = input.targetGroupKey !== undefined ? String(input.targetGroupKey ?? "").trim() : null;
      const normalizedTargetGroupKey = targetGroupKeyInput ? normalizeRosterGroupKey(targetGroupKeyInput) : null;
      const targetGroupByKey = new Map<string, ChangeRosterGroupRow>(
        targetGroups.map((group) => [normalizeRosterGroupKey(group.key), group] as const),
      );
      const defaultTargetGroup = targetGroups[0] ?? null;
      if (normalizedTargetGroupKey) {
        if (!targetGroupByKey.has(normalizedTargetGroupKey)) {
          return {
            outcome: "target_group_not_found",
            sourceRosterId: sourceRoster.id,
            sourceRosterTitle: sourceRoster.title,
            targetRosterId: targetRoster.id,
            targetRosterTitle: targetRoster.title,
            targetGroupKey: normalizedTargetGroupKey,
            requestedTags,
            movedTags: [],
            movedAccounts: [],
            duplicateTags: [],
            missingTags: requestedTags,
            blockedTags: [],
            blockedAccounts: [],
          } as const;
        }
      } else if (!defaultTargetGroup) {
        return {
          outcome: "target_group_not_found",
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: targetRoster.id,
          targetRosterTitle: targetRoster.title,
          targetGroupKey: "",
          requestedTags,
          movedTags: [],
          movedAccounts: [],
          duplicateTags: [],
          missingTags: requestedTags,
          blockedTags: [],
          blockedAccounts: [],
        } as const;
      }

      const sourceSignups = (await tx.rosterSignup.findMany({
        where: {
          rosterId: sourceRoster.id,
          playerTag: { in: requestedTags },
        },
        select: {
          id: true,
          rosterId: true,
          groupId: true,
          playerTag: true,
          playerName: true,
          discordUserId: true,
          group: {
            select: {
              id: true,
              key: true,
              name: true,
              description: true,
              sortOrder: true,
            },
          },
        },
      })) as ChangeRosterSignupRow[];
      const sourceByTag = new Map<string, ChangeRosterSignupRow>(
        sourceSignups
          .map((signup) => [normalizePlayerTag(signup.playerTag), signup] as const)
          .filter((entry): entry is readonly [string, ChangeRosterSignupRow] => Boolean(entry[0])),
      );
      const sourceTags = requestedTags.filter((tag) => sourceByTag.has(tag));
      const missingTags = requestedTags.filter((tag) => !sourceByTag.has(tag));

      const targetExistingSignups = (await tx.rosterSignup.findMany({
        where: {
          rosterId: targetRoster.id,
        },
        select: {
          playerTag: true,
          discordUserId: true,
        },
      })) as Array<{ playerTag: string; discordUserId: string | null }>;
      const targetExistingTags = new Set(
        targetExistingSignups.map((signup) => normalizePlayerTag(signup.playerTag)).filter(Boolean),
      );
      const duplicateTags = sourceTags.filter((tag) => targetExistingTags.has(tag));
      const candidateTags = sourceTags.filter((tag) => !targetExistingTags.has(tag));

      let targetCount = targetExistingSignups.length;
      const targetOwnedCountByUser = new Map<string, number>();
      for (const signup of targetExistingSignups) {
        const normalizedDiscordUserId = normalizeDiscordUserId(signup.discordUserId) ?? signup.discordUserId;
        if (!normalizedDiscordUserId) continue;
        targetOwnedCountByUser.set(normalizedDiscordUserId, (targetOwnedCountByUser.get(normalizedDiscordUserId) ?? 0) + 1);
      }

      const cwlConflictLookup =
        targetRoster.rosterType === "CWL" && candidateTags.length > 0
          ? await loadCwlRosterSignupConflictLookup({
              guildId: targetRoster.guildId,
              currentRosterId: targetRoster.id,
              playerTags: candidateTags,
            })
          : null;
      const conflictRows =
        targetRoster.rosterType !== "CWL" && !bypassEligibility && candidateTags.length > 0
          ? ((await tx.rosterSignup.findMany({
              where: {
                playerTag: { in: candidateTags },
                rosterId: { notIn: [sourceRoster.id, targetRoster.id] },
                roster: {
                  guildId: sourceRoster.guildId,
                  rosterType: targetRoster.rosterType,
                  rosterCategory: targetRoster.rosterCategory,
                  lifecycleState: { in: ROSTER_CONFLICT_LIFECYCLE_STATES.filter(isRosterConflictEligible) },
                },
              },
              select: {
                playerTag: true,
                rosterId: true,
              },
            })) as Array<{ playerTag: string; rosterId: string }>)
          : [];
      const conflictTags = new Set(normalizeRosterPlayerTags(conflictRows.map((row) => row.playerTag)));

      const targetTownHallResolution =
        !bypassEligibility && isRosterTownHallGated(targetRoster) && candidateTags.length > 0
          ? await resolveRosterPlayerTownHallMap({
              rosterType: targetRoster.rosterType,
              clanTag: targetRoster.clanTag,
              playerTags: candidateTags,
              allowLiveFetch: true,
              cocService: input.cocService ?? null,
            })
          : null;
      const blockedConflictTags: string[] = [];
      const blockedConflictAccounts: RosterAccountIdentity[] = [];
      const blockedRosterFullTags: string[] = [];
      const blockedRosterFullAccounts: RosterAccountIdentity[] = [];
      const blockedAccountLimitTags: string[] = [];
      const blockedAccountLimitAccounts: RosterAccountIdentity[] = [];
      const blockedUnavailableTags: string[] = [];
      const blockedUnavailableAccounts: RosterAccountIdentity[] = [];
      const blockedOutOfRangeTags: string[] = [];
      const blockedOutOfRangeAccounts: RosterAccountIdentity[] = [];
      const overrideWarnings: string[] = [];
      const blockedOutcomeOrder: Array<
        "roster_conflict" | "roster_full" | "account_limit_exceeded" | "townhall_unavailable" | "townhall_out_of_range"
      > = [];
      const movedTags: string[] = [];
      const movedAccounts: RosterChangeRosterIdentity[] = [];
      const movedRowsByGroupId = new Map<
        string,
        Array<{
          rosterId: string;
          groupId: string;
          playerTag: string;
          playerName: string | null;
          discordUserId: string;
        }>
      >();

      if (targetTownHallResolution) {
        logRosterTownHallResolutionDiagnostics({
          rosterId: targetRoster.id,
          rosterType: targetRoster.rosterType,
          clanTag: targetRoster.clanTag,
          requestedTags,
          linkedTags: sourceTags,
          resolution: targetTownHallResolution,
          blockedUnavailableTags,
          blockedOutOfRangeTags,
          cocServicePresent: Boolean(input.cocService),
        });
      }

      for (const tag of candidateTags) {
        const sourceSignup = sourceByTag.get(tag) ?? null;
        if (!sourceSignup) {
          continue;
        }
        const blockedAccount = {
          playerTag: tag,
          playerName: normalizeRosterText(sourceSignup.playerName ?? null),
        };
        const cwlConflict = cwlConflictLookup?.get(tag) ?? null;
        if (cwlConflict) {
          if (!bypassEligibility) {
            blockedConflictTags.push(tag);
            blockedConflictAccounts.push(blockedAccount);
            blockedOutcomeOrder.push("roster_conflict");
            continue;
          }
          overrideWarnings.push(
            formatRosterOverrideWarning({
              playerTag: tag,
              playerName: normalizeRosterText(sourceSignup.playerName ?? null),
              conflictingRosterTitle: cwlConflict.conflictingRosterTitle,
            }),
          );
        } else if (conflictTags.has(tag)) {
          blockedConflictTags.push(tag);
          blockedConflictAccounts.push(blockedAccount);
          blockedOutcomeOrder.push("roster_conflict");
          continue;
        }

        const sourceGroupKey = normalizeRosterGroupKey(sourceSignup.group?.key ?? "");
        const resolvedTargetGroup =
          normalizedTargetGroupKey && targetGroupByKey.has(normalizedTargetGroupKey)
            ? targetGroupByKey.get(normalizedTargetGroupKey) ?? null
            : (sourceGroupKey && targetGroupByKey.get(sourceGroupKey)) ?? defaultTargetGroup;
        if (!resolvedTargetGroup) {
          return {
            outcome: "target_group_not_found",
            sourceRosterId: sourceRoster.id,
            sourceRosterTitle: sourceRoster.title,
            targetRosterId: targetRoster.id,
            targetRosterTitle: targetRoster.title,
            targetGroupKey: normalizedTargetGroupKey ?? sourceGroupKey ?? "",
            requestedTags,
            movedTags,
            movedAccounts,
            duplicateTags,
            missingTags,
            blockedTags: [],
            blockedAccounts: [],
          } as const;
        }

        const normalizedDiscordUserId = normalizeDiscordUserId(sourceSignup.discordUserId) ?? sourceSignup.discordUserId;
        if (!bypassEligibility) {
          const maxMembers = normalizeRosterInt(targetRoster.maxMembers);
          if (maxMembers !== null && targetCount + movedTags.length + 1 > maxMembers) {
            blockedRosterFullTags.push(tag);
            blockedRosterFullAccounts.push(blockedAccount);
            blockedOutcomeOrder.push("roster_full");
            continue;
          }

          const effectiveMaxAccountsPerUser =
            targetRoster.allowMultiSignup === false
              ? 1
              : normalizeRosterInt(targetRoster.maxAccountsPerUser);
          if (effectiveMaxAccountsPerUser !== null) {
            const ownedCount = targetOwnedCountByUser.get(normalizedDiscordUserId) ?? 0;
            if (ownedCount + 1 > effectiveMaxAccountsPerUser) {
              blockedAccountLimitTags.push(tag);
              blockedAccountLimitAccounts.push(blockedAccount);
              blockedOutcomeOrder.push("account_limit_exceeded");
              continue;
            }
          }

          if (targetTownHallResolution) {
            const townHall = targetTownHallResolution.townHallByTag.get(tag) ?? null;
            if (townHall === null) {
              blockedUnavailableTags.push(tag);
              blockedUnavailableAccounts.push(blockedAccount);
              blockedOutcomeOrder.push("townhall_unavailable");
              continue;
            }
            const minTownhall = normalizeRosterInt(targetRoster.minTownhall);
            const maxTownhall = normalizeRosterInt(targetRoster.maxTownhall);
            if ((minTownhall !== null && townHall < minTownhall) || (maxTownhall !== null && townHall > maxTownhall)) {
              blockedOutOfRangeTags.push(tag);
              blockedOutOfRangeAccounts.push(blockedAccount);
              blockedOutcomeOrder.push("townhall_out_of_range");
              continue;
            }
          }
        }

        const movedRow = {
          rosterId: targetRoster.id,
          groupId: resolvedTargetGroup.id,
          playerTag: tag,
          playerName: normalizeRosterText(sourceSignup.playerName ?? null),
          discordUserId: normalizedDiscordUserId,
        };
        const rows = movedRowsByGroupId.get(resolvedTargetGroup.id) ?? [];
        rows.push(movedRow);
        movedRowsByGroupId.set(resolvedTargetGroup.id, rows);
        movedTags.push(tag);
        movedAccounts.push({
          playerTag: tag,
          playerName: normalizeRosterText(sourceSignup.playerName ?? null),
          targetGroupKey: resolvedTargetGroup.key,
          targetGroupName: resolvedTargetGroup.name,
        });
        targetCount += 1;
        targetOwnedCountByUser.set(normalizedDiscordUserId, (targetOwnedCountByUser.get(normalizedDiscordUserId) ?? 0) + 1);
      }

      if (movedTags.length > 0) {
        for (const rows of movedRowsByGroupId.values()) {
          await tx.rosterSignup.createMany({
            data: rows,
            skipDuplicates: false,
          });
        }
        await tx.rosterSignup.deleteMany({
          where: {
            rosterId: sourceRoster.id,
            playerTag: { in: movedTags },
          },
        });
      }

      if (overrideWarnings.length > 0) {
        for (const warning of overrideWarnings) {
          console.info(
            [
              "[roster] change_roster_override",
              `sourceRosterId=${sourceRoster.id}`,
              `targetRosterId=${targetRoster.id}`,
              `warning=${warning}`,
            ].join(" "),
          );
        }
      }

      const buildSharedResult = <T extends { outcome: string }>(result: T): T => result;
      if (movedTags.length > 0) {
        return buildSharedResult({
          outcome: "changed",
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: targetRoster.id,
          targetRosterTitle: targetRoster.title,
          targetRosterClanTag: targetRoster.clanTag ?? null,
          targetRosterClanName: null,
          targetGroupKey: normalizedTargetGroupKey,
          targetGroupName: normalizedTargetGroupKey
            ? targetGroupByKey.get(normalizedTargetGroupKey)?.name ?? null
            : null,
          requestedTags,
          movedTags,
          movedAccounts,
          duplicateTags,
          missingTags,
          blockedTags: [
            ...blockedConflictTags,
            ...blockedRosterFullTags,
            ...blockedAccountLimitTags,
            ...blockedUnavailableTags,
            ...blockedOutOfRangeTags,
          ],
          blockedAccounts: [
            ...blockedConflictAccounts,
            ...blockedRosterFullAccounts,
            ...blockedAccountLimitAccounts,
            ...blockedUnavailableAccounts,
            ...blockedOutOfRangeAccounts,
          ],
        });
      }

      if (blockedUnavailableTags.length > 0) {
        return buildSharedResult({
          outcome: "townhall_unavailable",
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: targetRoster.id,
          targetRosterTitle: targetRoster.title,
          targetRosterClanTag: targetRoster.clanTag ?? null,
          targetRosterClanName: null,
          targetGroupKey: normalizedTargetGroupKey,
          targetGroupName: normalizedTargetGroupKey
            ? targetGroupByKey.get(normalizedTargetGroupKey)?.name ?? null
            : null,
          requestedTags,
          movedTags,
          movedAccounts,
          duplicateTags,
          missingTags,
          blockedTags: blockedUnavailableTags,
          blockedAccounts: blockedUnavailableAccounts,
        });
      }
      if (blockedOutOfRangeTags.length > 0) {
        return buildSharedResult({
          outcome: "townhall_out_of_range",
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: targetRoster.id,
          targetRosterTitle: targetRoster.title,
          targetRosterClanTag: targetRoster.clanTag ?? null,
          targetRosterClanName: null,
          targetGroupKey: normalizedTargetGroupKey,
          targetGroupName: normalizedTargetGroupKey
            ? targetGroupByKey.get(normalizedTargetGroupKey)?.name ?? null
            : null,
          requestedTags,
          movedTags,
          movedAccounts,
          duplicateTags,
          missingTags,
          blockedTags: blockedOutOfRangeTags,
          blockedAccounts: blockedOutOfRangeAccounts,
        });
      }
      if (blockedOutcomeOrder.length > 0) {
        const blockedOutcome = blockedOutcomeOrder[0];
        const blockedTags =
          blockedOutcome === "roster_conflict"
            ? blockedConflictTags
            : blockedOutcome === "roster_full"
              ? blockedRosterFullTags
              : blockedOutcome === "account_limit_exceeded"
                ? blockedAccountLimitTags
                : blockedOutcome === "townhall_unavailable"
                  ? blockedUnavailableTags
                  : blockedOutOfRangeTags;
        const blockedAccounts =
          blockedOutcome === "roster_conflict"
            ? blockedConflictAccounts
            : blockedOutcome === "roster_full"
              ? blockedRosterFullAccounts
              : blockedOutcome === "account_limit_exceeded"
                ? blockedAccountLimitAccounts
                : blockedOutcome === "townhall_unavailable"
                  ? blockedUnavailableAccounts
                  : blockedOutOfRangeAccounts;
        return buildSharedResult({
          outcome: blockedOutcome,
          sourceRosterId: sourceRoster.id,
          sourceRosterTitle: sourceRoster.title,
          targetRosterId: targetRoster.id,
          targetRosterTitle: targetRoster.title,
          targetRosterClanTag: targetRoster.clanTag ?? null,
          targetRosterClanName: null,
          targetGroupKey: normalizedTargetGroupKey,
          targetGroupName: normalizedTargetGroupKey
            ? targetGroupByKey.get(normalizedTargetGroupKey)?.name ?? null
            : null,
          requestedTags,
          movedTags,
          movedAccounts,
          duplicateTags,
          missingTags,
          blockedTags,
          blockedAccounts,
          conflictingRosterIds:
            blockedOutcome === "roster_conflict"
              ? cwlConflictLookup
                ? [...new Set([...cwlConflictLookup.values()].map((record) => record.conflictingRosterId))]
                : [...new Set(conflictRows.map((row) => row.rosterId))]
              : undefined,
          warnings: overrideWarnings,
        } as any);
      }

      return buildSharedResult({
        outcome: "nothing_changed",
        sourceRosterId: sourceRoster.id,
        sourceRosterTitle: sourceRoster.title,
        targetRosterId: targetRoster.id,
        targetRosterTitle: targetRoster.title,
        targetRosterClanTag: targetRoster.clanTag ?? null,
        targetRosterClanName: null,
        targetGroupKey: normalizedTargetGroupKey,
        targetGroupName: normalizedTargetGroupKey
          ? targetGroupByKey.get(normalizedTargetGroupKey)?.name ?? null
          : null,
        requestedTags,
        movedTags,
        movedAccounts,
        duplicateTags,
        missingTags,
        blockedTags: [],
        blockedAccounts: [],
        warnings: overrideWarnings,
      });
    });
    if (result.outcome !== "changed" || result.movedTags.length <= 0) {
      return result;
    }
    let targetWeightConfig: { guildId: string; clanTag: string | null; maximumWeight: number | null } | null;
    try {
      targetWeightConfig = await prisma.roster.findUnique({
        where: { id: result.targetRosterId },
        select: { guildId: true, clanTag: true, maximumWeight: true },
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "unknown";
      console.warn(
        `[roster] change_roster_weight_config_unavailable sourceRosterId=${result.sourceRosterId} targetRosterId=${result.targetRosterId} errorName=${errorName}`,
      );
      return {
        ...result,
        warnings: [
          ...(result.warnings ?? []),
          ...result.movedTags.map((tag: string) => `${tag} weight status unavailable; staff override applied.`),
        ],
      };
    }
    if (!targetWeightConfig) {
      return {
        ...result,
        warnings: [
          ...(result.warnings ?? []),
          ...result.movedTags.map((tag: string) => `${tag} target roster weight settings unavailable; staff override applied.`),
        ],
      };
    }
    const maximumWeight = normalizeRosterInt(targetWeightConfig.maximumWeight);
    if (maximumWeight === null) {
      return result;
    }
    let weightLookup: Map<string, RosterSignupWeightGateRecord> | null = null;
    try {
      weightLookup = await loadRosterSignupWeightLookup({
        playerTags: result.movedTags,
        minimumWeight: null,
        maximumWeight,
        guildId: targetWeightConfig.guildId,
        clanTag: targetWeightConfig.clanTag,
      });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "unknown";
      console.warn(
        `[roster] change_roster_weight_warning_unavailable sourceRosterId=${result.sourceRosterId} targetRosterId=${result.targetRosterId} errorName=${errorName}`,
      );
    }
    const weightWarnings = result.movedTags.flatMap((tag: string) => {
      const status = weightLookup?.get(tag)?.status ?? "unavailable";
      if (status !== "above_maximum" && status !== "unavailable") return [];
      return [
        `${tag} ${status === "above_maximum" ? `exceeds the ${formatRosterBoardWeightValue(maximumWeight)} maximum weight` : "weight status unavailable"}; staff override applied.`,
      ];
    });
    return weightWarnings.length > 0
      ? { ...result, warnings: [...(result.warnings ?? []), ...weightWarnings] }
      : result;
  }

  async removeRosterSignupsAsManager(input: {
    rosterId: string;
    playerTags?: string[] | null;
    updatedByDiscordUserId?: string | null;
  }): Promise<RemoveRosterSignupsResult> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        lifecycleState: true,
      },
    });
    const selectedTags = normalizeRosterPlayerTags(Array.isArray(input.playerTags) ? input.playerTags : []);

    if (selectedTags.length <= 0) {
      return {
        outcome: "nothing_removed",
        rosterId: input.rosterId,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: [],
        notOwnedTags: [],
      };
    }

    if (!roster) {
      return {
        outcome: "roster_not_found",
        rosterId: input.rosterId,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: selectedTags,
        notOwnedTags: [],
      };
    }
    if (!canManagerMutateRoster(roster.lifecycleState)) {
      return {
        outcome: "roster_archived",
        rosterId: roster.id,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: selectedTags,
        notOwnedTags: [],
      };
    }

    const existing = await prisma.rosterSignup.findMany({
      where: {
        rosterId: roster.id,
        playerTag: { in: selectedTags },
      },
      select: { playerTag: true, playerName: true },
    });
    const existingTags = normalizeRosterPlayerTags(existing.map((entry) => entry.playerTag));
    const notOwnedTags = selectedTags.filter((tag) => !existingTags.includes(tag));
    const removedAccounts = existingTags.map((playerTag) => {
      const existingEntry = existing.find((entry) => normalizePlayerTag(entry.playerTag) === playerTag) ?? null;
      return {
        playerTag,
        playerName: normalizeRosterText(existingEntry?.playerName ?? null),
      };
    });

    if (existingTags.length <= 0) {
      return {
        outcome: "nothing_removed",
        rosterId: roster.id,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: selectedTags,
        notOwnedTags,
      };
    }

    const deleteResult = await prisma.rosterSignup.deleteMany({
      where: {
        rosterId: roster.id,
        playerTag: { in: existingTags },
      },
    });

    return {
      outcome: deleteResult.count > 0 ? "removed" : "nothing_removed",
      rosterId: roster.id,
      removedTags: existingTags,
      removedAccounts,
      ignoredTags: selectedTags.filter((tag) => !existingTags.includes(tag)),
      notOwnedTags,
    };
  }

  async buildRosterManagerReadinessView(input: {
    rosterId: string;
    cocService?: CoCService | null;
    holders?: VisibleRosterHolders;
  }): Promise<RosterManagerReadinessView | null> {
    const view = await loadRosterView(input.rosterId);
    if (!view) return null;

    const trackedClanRoster = await loadRosterManagerTrackedClanMembers(view.roster, input.cocService ?? null, input.holders);
    const trackedTagSet = new Set(trackedClanRoster.map((entry) => normalizePlayerTag(entry.playerTag)).filter(Boolean));
    const signupsByTag = new Map(view.signups.map((signup) => [normalizePlayerTag(signup.playerTag), signup] as const));
    const signedUpButUntracked = view.signups.filter((signup) => {
      const normalizedTag = normalizePlayerTag(signup.playerTag);
      return normalizedTag ? !trackedTagSet.has(normalizedTag) : true;
    });
    const unsignedTrackedMembers = trackedClanRoster.filter((entry) => {
      const normalizedTag = normalizePlayerTag(entry.playerTag);
      return normalizedTag ? !signupsByTag.has(normalizedTag) : true;
    });

    return {
      roster: view.roster,
      trackedClanRoster,
      signupView: view,
      signedUpButUntracked,
      unsignedTrackedMembers,
    };
  }

  async buildRosterManagerReadinessText(input: {
    rosterId: string;
    cocService?: CoCService | null;
    holders?: VisibleRosterHolders;
    emojiClient?: Client | null;
  }): Promise<string | null> {
    const view = await this.buildRosterManagerReadinessView(input);
    if (!view) return null;
    const text = truncateDiscordContent(buildRosterManagerReportLines(view).join("\n"), 4096);
    return renderRosterBoardShortcodes(text, input.emojiClient ?? null);
  }

  async createRosterSignupSelectionPanel(input: {
    rosterId: string;
    discordUserId: string;
    groupKey?: string | null;
    discordClient?: Client | null;
    cocService?: CoCService | null;
  }): Promise<RosterSelectionOpenResult> {
    const loaded = await loadRosterSelectionOptions({
      rosterId: input.rosterId,
      discordUserId: input.discordUserId,
      mode: "signup",
      groupKey: input.groupKey,
      discordClient: input.discordClient ?? null,
      cocService: input.cocService ?? null,
    });
    if (loaded.outcome !== "ready") {
      return loaded;
    }
    if (!loaded.group && loaded.groups.length <= 0) {
      return {
        outcome: "group_not_found",
        rosterId: loaded.roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey ?? ""),
      };
    }

    const defaultGroup = loaded.group ?? loaded.groups[0] ?? null;
    const groupOptions = loaded.groups.map((group) => ({
      value: group.key,
      label: group.name,
      description: group.description,
    }));

    const session = createRosterSelectionSession({
      mode: "signup",
      rosterId: loaded.roster.id,
      rosterTitle: loaded.roster.title,
      groupKey: defaultGroup?.key ?? null,
      groupName: defaultGroup?.name ?? null,
      selectedGroupKey: loaded.selectedGroupKey ?? defaultGroup?.key ?? null,
      groupOptions,
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      options: loaded.options,
      selectedTags: [],
      selectedDiscordUserId: null,
      selectedDiscordUserLabel: null,
      groupPickerVisible: false,
      playerPageWindowStart: 0,
      emptyStateMessage: loaded.emptyStateMessage,
    });
    return {
      outcome: "ready",
      panel: buildRosterSelectionPayload(session),
    };
  }

  async createRosterRemoveSelectionPanel(input: {
    rosterId: string;
    discordUserId: string;
  }): Promise<RosterSelectionOpenResult> {
    const loaded = await loadRosterSelectionOptions({
      rosterId: input.rosterId,
      discordUserId: input.discordUserId,
      mode: "remove",
    });
    if (loaded.outcome !== "ready") {
      return loaded;
    }

    const session = createRosterSelectionSession({
      mode: "remove",
      rosterId: loaded.roster.id,
      rosterTitle: loaded.roster.title,
      groupKey: null,
      groupName: null,
      selectedGroupKey: null,
      groupOptions: [],
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      options: loaded.options,
      selectedTags: [],
      selectedDiscordUserId: null,
      selectedDiscordUserLabel: null,
      groupPickerVisible: false,
      playerPageWindowStart: 0,
      emptyStateMessage: null,
    });
    return {
      outcome: "ready",
      panel: buildRosterSelectionPayload(session),
    };
  }

  async createRosterManagerUserSelectionPanel(input: {
    rosterId: string;
    discordUserId: string;
    mode: "add_user" | "remove_user";
  }): Promise<RosterSelectionOpenResult> {
    const view = await loadRosterView(input.rosterId);
    if (!view) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }
    if (!canManagerMutateRoster(view.roster.lifecycleState)) {
      return { outcome: "roster_archived", rosterId: view.roster.id };
    }

    const defaultGroup =
      input.mode === "add_user"
        ? view.groups.find((group) => group.key === normalizeRosterGroupKey("confirmed")) ?? view.groups[0] ?? null
        : null;
    const groupOptions = view.groups.map((group) => ({
      value: group.key,
      label: group.name,
      description: group.description,
    }));

    const session = createRosterSelectionSession({
      mode: input.mode,
      rosterId: view.roster.id,
      rosterTitle: view.roster.title,
      groupKey: defaultGroup?.key ?? null,
      groupName: defaultGroup?.name ?? null,
      selectedGroupKey: defaultGroup?.key ?? null,
      groupOptions,
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      options: [],
      selectedTags: [],
      selectedDiscordUserId: null,
      selectedDiscordUserLabel: null,
      groupPickerVisible: false,
      playerPageWindowStart: 0,
      emptyStateMessage: null,
    });
    return {
      outcome: "ready",
      panel: buildRosterSelectionPayload(session),
    };
  }

  async createRosterManageActionPanel(input: {
    rosterId: string;
    discordUserId: string;
    selectedDiscordUserId: string;
    selectedDiscordUserLabel?: string | null;
    action: RosterManageAction;
  }): Promise<RosterManageOpenResult> {
    const view = await loadRosterView(input.rosterId);
    if (!view) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }
    if (view.roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
      return { outcome: "roster_archived", rosterId: view.roster.id };
    }

    const selectedDiscordUserId = normalizeDiscordUserId(input.selectedDiscordUserId) ?? String(input.selectedDiscordUserId ?? "").trim();
    if (!selectedDiscordUserId) {
      return { outcome: "no_linked_accounts", rosterId: view.roster.id };
    }
    const selectedDiscordUserLabel = normalizeRosterText(input.selectedDiscordUserLabel ?? null) ?? `<@${selectedDiscordUserId}>`;
    const linkedAccounts = await listPlayerLinksForDiscordUser({ discordUserId: selectedDiscordUserId });
    const linkedTags = [...new Set(linkedAccounts.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean))];
    if (linkedTags.length <= 0) {
      return { outcome: "no_linked_accounts", rosterId: view.roster.id };
    }

    const rosterSignupsByTag = new Map(
      view.signups.map((signup) => [normalizePlayerTag(signup.playerTag), signup] as const).filter((entry) => Boolean(entry[0])),
    );
    const playerCurrentRows = await playerCurrentService.listPlayerCurrentByTags(linkedTags);
    const playerCurrentByTag = new Map(Array.from(playerCurrentRows.entries()).map(([tag, row]) => [tag, row] as const));
    const playerOptions: RosterSelectionOption[] = [];
    const blockedPlayerOptions: Array<{ value: string; label: string; reason: string }> = [];

    for (const account of linkedAccounts) {
      const playerTag = normalizePlayerTag(account.playerTag);
      if (!playerTag) continue;
      const playerName = account.linkedName ?? rosterSignupsByTag.get(playerTag)?.playerName ?? null;
      const label = buildRosterManagePlayerLabel({ playerName, playerTag });
      const isSignedUp = rosterSignupsByTag.has(playerTag);
      const townHall = normalizeRosterInt(playerCurrentByTag.get(playerTag)?.townHall ?? null);

      if (input.action === "add") {
        if (isSignedUp) {
          blockedPlayerOptions.push({ value: playerTag, label, reason: "Already signed up on this roster" });
          continue;
        }
        playerOptions.push({
          value: playerTag,
          label,
          description: townHall !== null ? `TH${townHall}` : "Linked account",
        });
        continue;
      }

      if (!isSignedUp) {
        blockedPlayerOptions.push({ value: playerTag, label, reason: "Not signed up on this roster" });
        continue;
      }
      playerOptions.push({
        value: playerTag,
        label,
        description: townHall !== null ? `TH${townHall}` : "Roster signup",
      });
    }

    const groupOptions = view.groups.map((group) => ({
      value: group.key,
      label: group.name,
      description: group.description,
    }));
    const targetRosterOptions =
      input.action === "change_roster"
        ? (await this.listGuildRosters({ guildId: view.roster.guildId, limit: 25 }))
            .filter((roster) => roster.id !== view.roster.id)
            .filter((roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED)
            .map((roster) => ({
              value: roster.id,
              label: roster.title,
              description: `${roster.rosterType} ${roster.lifecycleState}`,
            }))
        : [];

    const session = createRosterManageSession({
      action: input.action,
      guildId: view.roster.guildId,
      rosterId: view.roster.id,
      rosterTitle: view.roster.title,
      rosterLifecycleState: view.roster.lifecycleState,
      rosterClanTag: view.roster.clanTag ?? null,
      rosterClanName: normalizeRosterText(view.clanDisplayName ?? null),
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      selectedDiscordUserId,
      selectedDiscordUserLabel,
      rosterSignups: view.signups,
      selectedPlayerTags: [],
      selectedGroupKey:
        input.action === "add"
          ? groupOptions[0]?.value ?? null
          : input.action === "move"
            ? groupOptions.find((group) => group.value === normalizeRosterGroupKey("confirmed"))?.value ??
              groupOptions[0]?.value ??
              null
            : null,
      selectedTargetRosterId: null,
      selectedTargetGroupKey: null,
      playerOptions,
      blockedPlayerOptions,
      groupOptions: input.action === "change_roster" ? [] : groupOptions,
      targetRosterOptions,
      targetGroupOptions: [],
      playerPageWindowStart: 0,
    });

    return {
      outcome: "ready",
      panel: buildRosterManagePayload(session),
    };
  }

  async createRosterPostChangeGroupPanel(input: {
    rosterId: string;
    discordUserId: string;
  }): Promise<
    | { outcome: "ready"; panel: RosterManagePanel }
    | { outcome: "roster_not_found"; rosterId: string }
    | { outcome: "roster_archived"; rosterId: string }
  > {
    const view = await loadRosterView(input.rosterId);
    if (!view) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }
    if (view.roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
      return { outcome: "roster_archived", rosterId: view.roster.id };
    }

    const guildRosters = await this.listGuildRosters({
      guildId: view.roster.guildId,
      limit: 25,
    });
    const rosterMap = new Map(guildRosters.map((roster) => [roster.id, roster] as const));
    rosterMap.set(view.roster.id, {
      ...view.roster,
      groupCount: view.groups.length,
      signupCount: view.totalSignupCount,
    } as RosterSummaryRecord);
    const rosterOptions = buildRosterPostChangeGroupRosterOptions(
      [...rosterMap.values()].filter((roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED),
      view.roster.id,
    );
    const groupOptions = buildRosterPostChangeGroupGroupOptions(view);
    const selectedCurrentGroupKey = resolveRosterPostChangeGroupDefaultCurrentGroupKey(view);
    const selectedTargetGroupKey = resolveRosterPostChangeGroupDefaultTargetGroupKey(view);
    const playerOptions = buildRosterPostChangeGroupPlayerOptions(view, selectedCurrentGroupKey);
    const session = createRosterPostChangeGroupSession({
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      guildId: view.roster.guildId,
      currentRosterId: view.roster.id,
      selectedCurrentRosterId: view.roster.id,
      selectedCurrentGroupKey,
      selectedTargetGroupKey,
      selectedPlayerTags: [],
      rosterOptions,
      groupOptions,
      playerOptions,
      playerPageWindowStart: 0,
    });
    return {
      outcome: "ready",
      panel: buildRosterPostChangeGroupPanel(session),
    };
  }

  async updateRosterPostChangeGroupPanel(input: {
    sessionId: string;
    discordUserId: string;
    selectedCurrentRosterId?: string | null;
    selectedCurrentGroupKey?: string | null;
    selectedTargetGroupKey?: string | null;
    selectedPlayerTags?: string[] | null;
    selectedPlayerPageIndex?: number | null;
    playerPageWindowDelta?: number | null;
  }): Promise<RosterManageUpdateResult> {
    const session = getRosterPostChangeGroupSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }

    const rosterChanged = input.selectedCurrentRosterId !== undefined;
    if (rosterChanged) {
      const nextRosterId = String(input.selectedCurrentRosterId ?? "").trim();
      if (!nextRosterId) {
        session.selectedCurrentRosterId = "";
        session.groupOptions = [];
        session.playerOptions = [];
        session.selectedCurrentGroupKey = null;
        session.selectedTargetGroupKey = null;
        session.selectedPlayerTags = [];
        session.playerPageWindowStart = 0;
        rosterPostChangeGroupSessions.set(session.sessionId, session);
        return { outcome: "updated", panel: buildRosterPostChangeGroupPanel(session) };
      }

      const nextRosterView = await loadRosterView(nextRosterId);
      if (!nextRosterView || nextRosterView.roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
        return { outcome: "session_not_found" };
      }

      const guildRosters = await this.listGuildRosters({
        guildId: nextRosterView.roster.guildId,
        limit: 25,
      });
      const rosterMap = new Map(guildRosters.map((roster) => [roster.id, roster] as const));
      rosterMap.set(nextRosterView.roster.id, {
        ...nextRosterView.roster,
        groupCount: nextRosterView.groups.length,
        signupCount: nextRosterView.totalSignupCount,
      } as RosterSummaryRecord);
      session.rosterOptions = buildRosterPostChangeGroupRosterOptions(
        [...rosterMap.values()].filter((roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED),
        nextRosterView.roster.id,
      );
      session.currentRosterId = nextRosterView.roster.id;
      session.selectedCurrentRosterId = nextRosterView.roster.id;
      session.groupOptions = buildRosterPostChangeGroupGroupOptions(nextRosterView);
      session.selectedCurrentGroupKey = resolveRosterPostChangeGroupDefaultCurrentGroupKey(nextRosterView);
      session.selectedTargetGroupKey = resolveRosterPostChangeGroupDefaultTargetGroupKey(nextRosterView);
      session.playerOptions = buildRosterPostChangeGroupPlayerOptions(nextRosterView, session.selectedCurrentGroupKey);
      session.selectedPlayerTags = [];
      session.playerPageWindowStart = 0;
    }

    const currentRosterView =
      rosterChanged || !session.selectedCurrentRosterId
        ? null
        : await loadRosterView(session.selectedCurrentRosterId);
    if (session.selectedCurrentRosterId && !currentRosterView) {
      return { outcome: "session_not_found" };
    }

    if (currentRosterView) {
      const guildRosters = await this.listGuildRosters({
        guildId: currentRosterView.roster.guildId,
        limit: 25,
      });
      const rosterMap = new Map(guildRosters.map((roster) => [roster.id, roster] as const));
      rosterMap.set(currentRosterView.roster.id, {
        ...currentRosterView.roster,
        groupCount: currentRosterView.groups.length,
        signupCount: currentRosterView.totalSignupCount,
      } as RosterSummaryRecord);
      session.rosterOptions = buildRosterPostChangeGroupRosterOptions(
        [...rosterMap.values()].filter((roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED),
        currentRosterView.roster.id,
      );
      session.groupOptions = buildRosterPostChangeGroupGroupOptions(currentRosterView);
      if (input.selectedCurrentGroupKey !== undefined) {
        const nextCurrentGroupKey = normalizeRosterGroupKey(input.selectedCurrentGroupKey ?? "");
        session.selectedCurrentGroupKey =
          nextCurrentGroupKey && session.groupOptions.some((group) => group.value === nextCurrentGroupKey)
            ? nextCurrentGroupKey
            : resolveRosterPostChangeGroupDefaultCurrentGroupKey(currentRosterView);
        session.selectedPlayerTags = [];
        session.playerPageWindowStart = 0;
      } else if (
        !session.selectedCurrentGroupKey ||
        !session.groupOptions.some((group) => group.value === session.selectedCurrentGroupKey)
      ) {
        session.selectedCurrentGroupKey = resolveRosterPostChangeGroupDefaultCurrentGroupKey(currentRosterView);
        session.selectedPlayerTags = [];
        session.playerPageWindowStart = 0;
      }
      session.playerOptions = buildRosterPostChangeGroupPlayerOptions(currentRosterView, session.selectedCurrentGroupKey);
      if (input.selectedTargetGroupKey !== undefined) {
        const nextTargetGroupKey = normalizeRosterGroupKey(input.selectedTargetGroupKey ?? "");
        session.selectedTargetGroupKey =
          nextTargetGroupKey && session.groupOptions.some((group) => group.value === nextTargetGroupKey)
            ? nextTargetGroupKey
            : resolveRosterPostChangeGroupDefaultTargetGroupKey(currentRosterView);
      } else if (
        rosterChanged ||
        !session.selectedTargetGroupKey ||
        !session.groupOptions.some((group) => group.value === session.selectedTargetGroupKey)
      ) {
        session.selectedTargetGroupKey = resolveRosterPostChangeGroupDefaultTargetGroupKey(currentRosterView);
      }
      if (!rosterChanged && input.selectedCurrentGroupKey === undefined && Array.isArray(input.selectedPlayerTags)) {
        const playerSelectionTags = session.playerOptions.map((option) => option.value);
        if (input.selectedPlayerPageIndex !== undefined) {
          const pageIndex = Math.max(0, Math.trunc(Number(input.selectedPlayerPageIndex ?? 0)));
          const pageStart = pageIndex * ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT;
          const pageOptions = session.playerOptions
            .slice(pageStart, pageStart + ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT)
            .map((option) => option.value);
          const remaining = session.selectedPlayerTags.filter((tag) => !pageOptions.includes(tag));
          session.selectedPlayerTags = normalizeRosterSelectionTags(
            [...remaining, ...input.selectedPlayerTags],
            playerSelectionTags,
          );
        } else {
          session.selectedPlayerTags = normalizeRosterSelectionTags(input.selectedPlayerTags, playerSelectionTags);
        }
      }
      if (input.playerPageWindowDelta !== undefined) {
        const totalPages = Math.max(1, Math.ceil(session.playerOptions.length / ROSTER_POST_CHANGE_GROUP_PLAYER_SELECT_LIMIT));
        const maxWindowStart = Math.max(0, totalPages - 1);
        const delta = Math.trunc(Number(input.playerPageWindowDelta ?? 0)) || 0;
        session.playerPageWindowStart = Math.max(
          0,
          Math.min(Math.trunc(session.playerPageWindowStart || 0) + delta, maxWindowStart),
        );
      }
    }

    rosterPostChangeGroupSessions.set(session.sessionId, session);
    return {
      outcome: "updated",
      panel: buildRosterPostChangeGroupPanel(session),
    };
  }

  async confirmRosterPostChangeGroupPanel(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<RosterPostChangeGroupCommitResult> {
    const session = getRosterPostChangeGroupSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    if (!session.selectedCurrentRosterId) {
      return { outcome: "missing_roster" };
    }
    if (!session.selectedCurrentGroupKey) {
      return { outcome: "missing_current_group" };
    }
    if (!session.selectedTargetGroupKey) {
      return { outcome: "missing_target_group" };
    }
    if (session.selectedPlayerTags.length <= 0) {
      return { outcome: "missing_players" };
    }

    const moveResult = await this.moveRosterSignups({
      rosterId: session.selectedCurrentRosterId,
      groupKey: session.selectedTargetGroupKey,
      playerTags: session.selectedPlayerTags,
      updatedByDiscordUserId: session.ownerDiscordUserId,
    });
    console.info(
      [
        "[roster] change_group_panel_confirm",
        `rosterId=${session.selectedCurrentRosterId}`,
        `currentGroup=${session.selectedCurrentGroupKey}`,
        `targetGroup=${session.selectedTargetGroupKey}`,
        `selectedCount=${session.selectedPlayerTags.length}`,
        `outcome=${moveResult.outcome}`,
      ].join(" "),
    );
    deleteRosterPostChangeGroupSession(session.sessionId);
    return {
      outcome: "completed",
      rosterId: session.selectedCurrentRosterId,
      currentGroupKey: session.selectedCurrentGroupKey,
      targetGroupKey: session.selectedTargetGroupKey,
      selectedCount: session.selectedPlayerTags.length,
      moveResult,
      summary: buildRosterMoveResultSummary(moveResult),
    };
  }

  async cancelRosterPostChangeGroupPanel(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<RosterPostChangeGroupCancelResult> {
    const session = getRosterPostChangeGroupSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    deleteRosterPostChangeGroupSession(session.sessionId);
    return { outcome: "cancelled" };
  }

  async createRosterPostChangeRosterPanel(input: {
    rosterId: string;
    discordUserId: string;
  }): Promise<RosterPostChangeRosterOpenResult> {
    const sourceView = await loadRosterView(input.rosterId);
    if (!sourceView) {
      return { outcome: "roster_not_found", rosterId: input.rosterId };
    }
    if (sourceView.roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
      return { outcome: "roster_archived", rosterId: sourceView.roster.id };
    }

    const guildRosters = await this.listGuildRosters({
      guildId: sourceView.roster.guildId,
      limit: 25,
    });
    const rosterMap = new Map(guildRosters.map((roster) => [roster.id, roster] as const));
    rosterMap.set(sourceView.roster.id, {
      ...sourceView.roster,
      groupCount: sourceView.groups.length,
      signupCount: sourceView.totalSignupCount,
    } as RosterSummaryRecord);
    const currentRosterOptions = buildRosterPostChangeGroupRosterOptions(
      [...rosterMap.values()].filter((roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED),
      sourceView.roster.id,
    );
    const targetRosterOptions = buildRosterPostChangeGroupRosterOptions(
      [...rosterMap.values()]
        .filter((roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED)
        .filter((roster) => roster.id !== sourceView.roster.id),
      "",
    );
    const selectedCurrentRosterId = sourceView.roster.id;
    const selectedTargetRosterId = targetRosterOptions[0]?.value ?? null;
    const targetRosterView = selectedTargetRosterId ? await loadRosterView(selectedTargetRosterId) : null;
    const targetGroupOptions = targetRosterView ? buildRosterPostChangeGroupGroupOptions(targetRosterView) : [];
    const selectedTargetGroupKey = targetRosterView ? resolveRosterPostChangeRosterDefaultTargetGroupKey(targetRosterView) : null;
    const playerState = await buildRosterPostChangeRosterPlayerOptions(sourceView, targetRosterView);
    const session = createRosterPostChangeRosterSession({
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      guildId: sourceView.roster.guildId,
      sourceRosterId: sourceView.roster.id,
      selectedCurrentRosterId,
      selectedTargetRosterId,
      selectedTargetGroupKey,
      selectedPlayerTags: [],
      currentRosterOptions,
      targetRosterOptions,
      targetGroupOptions,
      eligiblePlayerOptions: playerState.eligiblePlayerOptions,
      blockedPlayerOptions: playerState.blockedPlayerOptions,
      playerPageWindowStart: 0,
    });
    return {
      outcome: "ready",
      panel: buildRosterPostChangeRosterPanel(session),
    };
  }

  async updateRosterPostChangeRosterPanel(input: {
    sessionId: string;
    discordUserId: string;
    selectedCurrentRosterId?: string | null;
    selectedTargetRosterId?: string | null;
    selectedTargetGroupKey?: string | null;
    selectedPlayerTags?: string[] | null;
    selectedPlayerPageIndex?: number | null;
    playerPageWindowDelta?: number | null;
  }): Promise<RosterManageUpdateResult> {
    const session = getRosterPostChangeRosterSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }

    const currentRosterChanged = input.selectedCurrentRosterId !== undefined;
    if (currentRosterChanged) {
      const nextCurrentRosterId = String(input.selectedCurrentRosterId ?? "").trim();
      if (!nextCurrentRosterId) {
        return { outcome: "session_not_found" };
      }
      session.selectedCurrentRosterId = nextCurrentRosterId;
      session.sourceRosterId = nextCurrentRosterId;
      session.selectedPlayerTags = [];
      session.playerPageWindowStart = 0;
    }

    const currentRosterView = await loadRosterView(session.selectedCurrentRosterId);
    if (!currentRosterView) {
      return { outcome: "session_not_found" };
    }
    if (currentRosterView.roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
      return { outcome: "session_not_found" };
    }

    const guildRosters = await this.listGuildRosters({
      guildId: currentRosterView.roster.guildId,
      limit: 25,
    });
    const rosterMap = new Map(guildRosters.map((roster) => [roster.id, roster] as const));
    rosterMap.set(currentRosterView.roster.id, {
      ...currentRosterView.roster,
      groupCount: currentRosterView.groups.length,
      signupCount: currentRosterView.totalSignupCount,
    } as RosterSummaryRecord);
    const mutableRosters = [...rosterMap.values()].filter(
      (roster) => roster.lifecycleState !== ROSTER_LIFECYCLE_STATE.ARCHIVED,
    );
    session.currentRosterOptions = buildRosterPostChangeGroupRosterOptions(
      mutableRosters,
      currentRosterView.roster.id,
    );

    const validTargetRosterIds = new Set(
      mutableRosters.filter((roster) => roster.id !== currentRosterView.roster.id).map((roster) => roster.id),
    );
    const targetRosterChanged = input.selectedTargetRosterId !== undefined;
    if (targetRosterChanged) {
      const nextTargetRosterId = String(input.selectedTargetRosterId ?? "").trim();
      if (!nextTargetRosterId) {
        return { outcome: "session_not_found" };
      }
      session.selectedTargetRosterId = nextTargetRosterId;
      session.selectedPlayerTags = [];
      session.playerPageWindowStart = 0;
    }
    if (!session.selectedTargetRosterId || !validTargetRosterIds.has(session.selectedTargetRosterId)) {
      session.selectedTargetRosterId = mutableRosters.find((roster) => roster.id !== currentRosterView.roster.id)?.id ?? null;
    }

    const targetRosterView = session.selectedTargetRosterId ? await loadRosterView(session.selectedTargetRosterId) : null;
    if (!targetRosterView || targetRosterView.roster.lifecycleState === ROSTER_LIFECYCLE_STATE.ARCHIVED) {
      session.targetRosterOptions = buildRosterPostChangeGroupRosterOptions(
        mutableRosters.filter((roster) => roster.id !== currentRosterView.roster.id),
        session.selectedTargetRosterId ?? "",
      );
      session.targetGroupOptions = [];
      session.selectedTargetGroupKey = null;
      session.eligiblePlayerOptions = [];
      session.blockedPlayerOptions = [];
      rosterPostChangeRosterSessions.set(session.sessionId, session);
      return {
        outcome: "updated",
        panel: buildRosterPostChangeRosterPanel(session),
      };
    }

    const targetRosterOptions = buildRosterPostChangeGroupRosterOptions(
      mutableRosters.filter((roster) => roster.id !== currentRosterView.roster.id),
      targetRosterView.roster.id,
    );
    session.targetRosterOptions = targetRosterOptions;
    session.targetGroupOptions = buildRosterPostChangeGroupGroupOptions(targetRosterView);

    if (input.selectedTargetGroupKey !== undefined) {
      const nextTargetGroupKey = normalizeRosterGroupKey(input.selectedTargetGroupKey ?? "");
      session.selectedTargetGroupKey =
        nextTargetGroupKey && session.targetGroupOptions.some((group) => group.value === nextTargetGroupKey)
          ? nextTargetGroupKey
          : resolveRosterPostChangeRosterDefaultTargetGroupKey(targetRosterView);
    } else if (
      !session.selectedTargetGroupKey ||
      !session.targetGroupOptions.some((group) => group.value === session.selectedTargetGroupKey)
    ) {
      session.selectedTargetGroupKey = resolveRosterPostChangeRosterDefaultTargetGroupKey(targetRosterView);
    }

    const playerState = await buildRosterPostChangeRosterPlayerOptions(currentRosterView, targetRosterView);
    session.eligiblePlayerOptions = playerState.eligiblePlayerOptions;
    session.blockedPlayerOptions = playerState.blockedPlayerOptions;

    if (currentRosterChanged || targetRosterChanged) {
      session.selectedPlayerTags = [];
      session.playerPageWindowStart = 0;
    } else if (input.selectedTargetGroupKey !== undefined) {
      session.selectedPlayerTags = normalizeRosterSelectionTags(
        session.selectedPlayerTags,
        session.eligiblePlayerOptions.map((option) => option.value),
      );
    } else if (Array.isArray(input.selectedPlayerTags)) {
      const pageIndex = Math.max(0, Math.trunc(Number(input.selectedPlayerPageIndex ?? 0)));
      const pageStart = pageIndex * ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT;
      const pageOptions = session.eligiblePlayerOptions
        .slice(pageStart, pageStart + ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT)
        .map((option) => option.value);
      const remaining = session.selectedPlayerTags.filter((tag) => !pageOptions.includes(tag));
      session.selectedPlayerTags = normalizeRosterSelectionTags(
        [...remaining, ...input.selectedPlayerTags],
        session.eligiblePlayerOptions.map((option) => option.value),
      );
    }
    if (input.playerPageWindowDelta !== undefined) {
      const totalPages = Math.max(
        1,
        Math.ceil(session.eligiblePlayerOptions.length / ROSTER_POST_CHANGE_ROSTER_PLAYER_SELECT_LIMIT),
      );
      const maxWindowStart = Math.max(0, totalPages - 1);
      const delta = Math.trunc(Number(input.playerPageWindowDelta ?? 0)) || 0;
      session.playerPageWindowStart = Math.max(
        0,
        Math.min(Math.trunc(session.playerPageWindowStart || 0) + delta, maxWindowStart),
      );
    }

    rosterPostChangeRosterSessions.set(session.sessionId, session);
    return {
      outcome: "updated",
      panel: buildRosterPostChangeRosterPanel(session),
    };
  }

  async confirmRosterPostChangeRosterPanel(input: {
    sessionId: string;
    discordUserId: string;
    cocService?: CoCService | null;
  }): Promise<RosterPostChangeRosterCommitResult> {
    const session = getRosterPostChangeRosterSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    if (!session.selectedCurrentRosterId) {
      return { outcome: "missing_source_roster" };
    }
    if (!session.selectedTargetRosterId) {
      return { outcome: "missing_target_roster" };
    }
    if (!session.selectedTargetGroupKey) {
      return { outcome: "missing_target_group" };
    }
    if (session.selectedPlayerTags.length <= 0) {
      return { outcome: "missing_players" };
    }

    const changeResult = await this.changeRosterSignups({
      sourceRosterId: session.selectedCurrentRosterId,
      targetRosterId: session.selectedTargetRosterId,
      targetGroupKey: session.selectedTargetGroupKey,
      playerTags: session.selectedPlayerTags,
      updatedByDiscordUserId: session.ownerDiscordUserId,
      cocService: input.cocService ?? null,
    });
    console.info(
      [
        "[roster] change_roster_panel_confirm",
        `sourceRosterId=${session.selectedCurrentRosterId}`,
        `targetRosterId=${session.selectedTargetRosterId}`,
        `targetGroup=${session.selectedTargetGroupKey}`,
        `selectedCount=${session.selectedPlayerTags.length}`,
        `outcome=${changeResult.outcome}`,
      ].join(" "),
    );
    deleteRosterPostChangeRosterSession(session.sessionId);
    return {
      outcome: "completed",
      sourceRosterId: session.selectedCurrentRosterId,
      targetRosterId: session.selectedTargetRosterId,
      targetGroupKey: session.selectedTargetGroupKey,
      selectedCount: session.selectedPlayerTags.length,
      changeResult,
      summary: buildRosterChangeResultSummary(changeResult),
    };
  }

  async cancelRosterPostChangeRosterPanel(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<RosterPostChangeRosterCancelResult> {
    const session = getRosterPostChangeRosterSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    deleteRosterPostChangeRosterSession(session.sessionId);
    return { outcome: "cancelled" };
  }

  async createRosterPingSelectionPanel(input: {
    rosterId: string;
    discordUserId: string;
    pingOption?: string | null;
    groupKey?: string | null;
    message?: string | null;
    cocService?: CoCService | null;
    holders?: VisibleRosterHolders;
  }): Promise<RosterPingOpenResult> {
    const pingOption = normalizeRosterPingOption(input.pingOption) ?? "everyone";
    const selectedGroupKey = input.groupKey ? normalizeRosterGroupKey(input.groupKey) : null;
    const loaded = await loadRosterPingTargets({
      rosterId: input.rosterId,
      pingOption,
      groupKey: selectedGroupKey,
      cocService: input.cocService ?? null,
      holders: input.holders,
    });
    if (loaded.outcome !== "ready") {
      return loaded;
    }
    if (loaded.targets.length <= 0) {
      return {
        outcome: "no_targets",
        rosterId: loaded.roster.id,
        pingOption,
        groupKey: loaded.groupKey,
      };
    }

    const session = createRosterPingSession({
      rosterId: loaded.roster.id,
      rosterTitle: loaded.roster.title,
      clanName: loaded.clanName,
      clanTag: normalizeRosterText(loaded.roster.clanTag ?? null) ?? loaded.roster.clanTag ?? "unknown",
      pingOption,
      groupKey: loaded.groupKey,
      groupName: loaded.groupName,
      message: String(input.message ?? "").trim() || null,
      ownerDiscordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      targets: loaded.targets,
    });

    return {
      outcome: "ready",
      panel: buildRosterPingSelectionPayload(session),
    };
  }

  async updateRosterSelectionPanel(input: {
    sessionId: string;
    discordUserId: string;
    selectedTags?: string[];
    selectedGroupKey?: string | null;
    selectedDiscordUserId?: string | null;
    selectedDiscordUserLabel?: string | null;
    selectedPlayerTags?: string[];
    playerPageIndex?: number | null;
    groupPickerVisible?: boolean;
    playerPageWindowDelta?: number | null;
  }): Promise<RosterSelectionUpdateResult> {
    const session = getRosterSelectionSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }

    if ((session.mode === "add_user" || session.mode === "remove_user") && input.selectedDiscordUserId !== undefined) {
      const normalizedSelectedUserId = normalizeDiscordUserId(input.selectedDiscordUserId ?? "") ?? null;
      const previousUserId = session.selectedDiscordUserId;
      session.selectedDiscordUserId = normalizedSelectedUserId;
      session.selectedDiscordUserLabel = normalizeRosterText(input.selectedDiscordUserLabel ?? null);
      session.groupPickerVisible = false;

      if (normalizedSelectedUserId) {
        const linkedAccounts = await listPlayerLinksForDiscordUser({ discordUserId: normalizedSelectedUserId });
        session.options = linkedAccounts.map((account) => ({
          value: account.playerTag,
          label: account.linkedName ? `${account.linkedName} (${account.playerTag})` : account.playerTag,
          description: account.linkedName ? "Linked player account" : "Linked player account",
        }));
      } else {
        session.options = [];
      }

      if (previousUserId !== normalizedSelectedUserId) {
        session.selectedTags = [];
        session.playerPageWindowStart = 0;
      } else {
        session.selectedTags = normalizeRosterSelectionTags(
          session.selectedTags,
          session.options.filter(isRosterSelectionOptionSelectable).map((option) => option.value),
        );
      }
    }

    if (Array.isArray(input.selectedTags)) {
      session.selectedTags = normalizeRosterSelectionTags(
        input.selectedTags,
        session.options.filter(isRosterSelectionOptionSelectable).map((option) => option.value),
      );
    }
    if (Array.isArray(input.selectedPlayerTags)) {
      const pageIndex = Math.max(0, Math.trunc(Number(input.playerPageIndex ?? 0)));
      const pageStart = pageIndex * 25;
      const pageOptions = session.options
        .slice(pageStart, pageStart + 25)
        .filter(isRosterSelectionOptionSelectable)
        .map((option) => option.value);
      const remaining = session.selectedTags.filter((tag) => !pageOptions.includes(tag));
      session.selectedTags = normalizeRosterSelectionTags(
        [...remaining, ...input.selectedPlayerTags],
        session.options.filter(isRosterSelectionOptionSelectable).map((option) => option.value),
      );
    }
    if (input.selectedGroupKey !== undefined) {
      const normalizedGroupKey = input.selectedGroupKey ? normalizeRosterGroupKey(input.selectedGroupKey) : "";
      const selectedGroup = normalizedGroupKey
        ? session.groupOptions.find((option) => option.value === normalizedGroupKey) ?? null
        : null;
      if (selectedGroup) {
        session.selectedGroupKey = selectedGroup.value;
        session.groupKey = selectedGroup.value;
        session.groupName = selectedGroup.label;
        session.groupPickerVisible = false;
      }
    }
    if (input.groupPickerVisible !== undefined) {
      session.groupPickerVisible = input.groupPickerVisible && session.mode === "add_user";
    }
    if (input.playerPageWindowDelta !== undefined) {
      const totalChunks = Math.max(1, Math.ceil(session.options.length / 25));
      const maxWindowStart = Math.max(0, totalChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
      const delta = Math.trunc(Number(input.playerPageWindowDelta ?? 0)) || 0;
      const nextWindowStart = Math.max(0, Math.min(Math.trunc(session.playerPageWindowStart || 0) + delta * ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT, maxWindowStart));
      session.playerPageWindowStart = nextWindowStart;
    }
    rosterSelectionSessions.set(session.sessionId, session);
    return {
      outcome: "updated",
      panel: buildRosterSelectionPayload(session),
    };
  }

  async updateRosterManageSession(input: {
    sessionId: string;
    discordUserId: string;
    selectedPlayerTags?: string[] | null;
    selectedGroupKey?: string | null;
    selectedTargetRosterId?: string | null;
    selectedTargetGroupKey?: string | null;
    playerPageWindowDelta?: number | null;
  }): Promise<RosterManageUpdateResult> {
    const session = getRosterManageSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }

    if (Array.isArray(input.selectedPlayerTags)) {
      session.selectedPlayerTags = normalizeRosterSelectionTags(
        input.selectedPlayerTags,
        session.playerOptions.map((option) => option.value),
      );
    }
    if (input.selectedGroupKey !== undefined) {
      const normalizedGroupKey = input.selectedGroupKey ? normalizeRosterGroupKey(input.selectedGroupKey) : null;
      if (session.action === "change_roster") {
        session.selectedTargetGroupKey = normalizedGroupKey;
      } else {
        session.selectedGroupKey = normalizedGroupKey;
      }
    }
    if (input.selectedTargetRosterId !== undefined) {
      const normalizedTargetRosterId = String(input.selectedTargetRosterId ?? "").trim() || null;
      session.selectedTargetRosterId = normalizedTargetRosterId;
      session.selectedTargetGroupKey = null;
      if (normalizedTargetRosterId) {
        const targetRoster = await this.findGuildRosterById({
          guildId: session.guildId,
          rosterId: normalizedTargetRosterId,
        });
        if (targetRoster) {
          const targetGroups = await prisma.rosterGroup.findMany({
            where: { rosterId: targetRoster.id },
            orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
            select: {
              id: true,
              key: true,
              name: true,
              description: true,
              sortOrder: true,
            },
          });
          session.targetGroupOptions = targetGroups.map((group) => ({
            value: group.key,
            label: group.name,
            description: group.description,
          }));
        } else {
          session.targetGroupOptions = [];
        }
      } else {
        session.targetGroupOptions = [];
      }
    }
    if (input.selectedTargetGroupKey !== undefined) {
      session.selectedTargetGroupKey = input.selectedTargetGroupKey ? normalizeRosterGroupKey(input.selectedTargetGroupKey) : null;
    }
    if (input.playerPageWindowDelta !== undefined) {
      const totalChunks = Math.max(1, Math.ceil(session.playerOptions.length / 25));
      const maxWindowStart = Math.max(0, totalChunks - ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT);
      const delta = Math.trunc(Number(input.playerPageWindowDelta ?? 0)) || 0;
      session.playerPageWindowStart = Math.max(
        0,
        Math.min(
          Math.trunc(session.playerPageWindowStart || 0) + delta * ROSTER_MANAGER_PLAYER_PAGE_ROW_COUNT,
          maxWindowStart,
        ),
      );
    }
    rosterManageSessions.set(session.sessionId, session);
    return {
      outcome: "updated",
      panel: buildRosterManagePayload(session),
    };
  }

  async confirmRosterManageSession(input: {
    sessionId: string;
    discordUserId: string;
    holders?: VisibleRosterHolders;
    cocService?: CoCService | null;
  }): Promise<RosterManageCommitResult> {
    const session = getRosterManageSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }

    try {
      if (session.selectedPlayerTags.length <= 0) {
        return { outcome: "missing_players" };
      }

      if (session.action === "add") {
        if (!session.selectedGroupKey) {
          return { outcome: "missing_group" };
        }
        const result = await this.addRosterSignupsForManager({
          rosterId: session.rosterId,
          groupKey: session.selectedGroupKey,
          playerTags: session.selectedPlayerTags,
          updatedByDiscordUserId: session.ownerDiscordUserId,
          bypassEligibility: true,
          holders: input.holders,
          cocService: input.cocService ?? null,
        });
        deleteRosterManageSession(session.sessionId);
        return {
          outcome: "completed",
          action: session.action,
          rosterId: session.rosterId,
          targetRosterId: null,
          summary: appendRosterWarnings(
            `Processed ${result.createdTags.length} add request(s) for ${session.rosterTitle}.`,
            result.warnings,
          ),
        };
      }

      if (session.action === "remove") {
        const result = await this.removeRosterSignupsAsManager({
          rosterId: session.rosterId,
          playerTags: session.selectedPlayerTags,
          updatedByDiscordUserId: session.ownerDiscordUserId,
        });
        deleteRosterManageSession(session.sessionId);
        return {
          outcome: "completed",
          action: session.action,
          rosterId: session.rosterId,
          targetRosterId: null,
          summary: `Processed ${result.removedTags.length} removal(s) for ${session.rosterTitle}.`,
        };
      }

      if (session.action === "move") {
        const destinationGroupKey = resolveRosterManageMoveDestinationGroupKey(session);
        if (!destinationGroupKey) {
          return { outcome: "missing_group" };
        }
        const result = await this.moveRosterSignups({
          rosterId: session.rosterId,
          groupKey: destinationGroupKey,
          playerTags: session.selectedPlayerTags,
          updatedByDiscordUserId: session.ownerDiscordUserId,
        });
        deleteRosterManageSession(session.sessionId);
        return {
          outcome: "completed",
          action: session.action,
          rosterId: session.rosterId,
          targetRosterId: null,
          summary: buildRosterMoveResultSummary(result),
        };
      }

      if (session.action === "change_roster") {
        if (!session.selectedTargetRosterId) {
          return { outcome: "missing_target_roster" };
        }
        const result = await this.changeRosterSignups({
          sourceRosterId: session.rosterId,
          targetRosterId: session.selectedTargetRosterId,
          targetGroupKey: session.selectedTargetGroupKey,
          playerTags: session.selectedPlayerTags,
          updatedByDiscordUserId: session.ownerDiscordUserId,
          bypassEligibility: true,
          cocService: input.cocService ?? null,
        });
        deleteRosterManageSession(session.sessionId);
        return {
          outcome: "completed",
          action: session.action,
          rosterId: session.rosterId,
          targetRosterId: session.selectedTargetRosterId,
          summary: appendRosterWarnings(
            `Processed ${result.movedTags.length} roster change(s) for ${session.rosterTitle}.`,
            result.warnings,
          ),
        };
      }

      if (session.action === "set_weight") {
        return { outcome: "missing_group" };
      }

      return { outcome: "missing_players" };
    } catch (error) {
      deleteRosterManageSession(session.sessionId);
      throw error;
    }
  }

  async cancelRosterManageSession(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<RosterManageUpdateResult> {
    const session = getRosterManageSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    deleteRosterManageSession(session.sessionId);
    return {
      outcome: "updated",
      panel: buildRosterManagePayload({
        ...session,
        selectedPlayerTags: [],
      }),
    };
  }

  async confirmRosterPingSelectionPanel(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<RosterPingConfirmResult> {
    const session = getRosterPingSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found", sessionId: input.sessionId };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden", sessionId: input.sessionId };
    }

    deleteRosterPingSession(session.sessionId);
    return {
      outcome: "posted",
      rosterId: session.rosterId,
      targetCount: session.targets.length,
      messageContents: buildRosterPingPublicMessageContents(session),
    };
  }

  async confirmRosterSelectionPanel(input: {
    sessionId: string;
    discordUserId: string;
    holders?: VisibleRosterHolders;
    discordClient?: Client | null;
    cocService?: CoCService | null;
  }): Promise<RosterSelectionCommitResult> {
    const session = getRosterSelectionSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }

    try {
      if (session.mode === "signup") {
        const result = await this.signupLinkedAccounts({
          rosterId: session.rosterId,
          groupKey: session.groupKey ?? "",
          discordUserId: session.ownerDiscordUserId,
          playerTags: session.selectedTags,
          discordClient: input.discordClient ?? null,
          cocService: input.cocService ?? null,
        });
        deleteRosterSelectionSession(session.sessionId);
        return { outcome: "signup", result };
      }

      if (session.mode === "remove") {
        const result = await this.removeRosterSignups({
          rosterId: session.rosterId,
          discordUserId: session.ownerDiscordUserId,
          playerTags: session.selectedTags,
        });
        deleteRosterSelectionSession(session.sessionId);
        return { outcome: "remove", result };
      }

      if (!session.selectedDiscordUserId) {
        return { outcome: "missing_user" };
      }
      if (session.selectedTags.length <= 0) {
        return { outcome: "missing_players" };
      }
      if (session.mode === "add_user") {
        if (!session.selectedGroupKey) {
          return { outcome: "missing_group" };
        }
        const result = await this.addRosterSignupsForManager({
          rosterId: session.rosterId,
          groupKey: session.selectedGroupKey,
          playerTags: session.selectedTags,
          updatedByDiscordUserId: session.ownerDiscordUserId,
          holders: input.holders,
          cocService: input.cocService ?? null,
          bypassEligibility: true,
        });
        deleteRosterSelectionSession(session.sessionId);
        return { outcome: "add_user", result };
      }

      const result = await this.removeRosterSignupsAsManager({
        rosterId: session.rosterId,
        playerTags: session.selectedTags,
        updatedByDiscordUserId: session.ownerDiscordUserId,
      });
      deleteRosterSelectionSession(session.sessionId);
      return { outcome: "remove_user", result };
    } catch (error) {
      deleteRosterSelectionSession(session.sessionId);
      throw error;
    }
  }

  async peekRosterSelectionSession(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<
    | { outcome: "ready"; session: RosterSelectionSessionSummary }
    | { outcome: "session_not_found" }
    | { outcome: "forbidden" }
  > {
    const session = getRosterSelectionSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    return {
      outcome: "ready",
      session: {
        sessionId: session.sessionId,
        mode: session.mode,
        rosterId: session.rosterId,
        ownerDiscordUserId: session.ownerDiscordUserId,
        selectedDiscordUserId: session.selectedDiscordUserId,
        selectedGroupKey: session.selectedGroupKey,
      },
    };
  }

  async cancelRosterSelectionPanel(input: {
    sessionId: string;
    discordUserId: string;
  }): Promise<RosterSelectionUpdateResult> {
    const session = getRosterSelectionSession(input.sessionId);
    if (!session) {
      return { outcome: "session_not_found" };
    }
    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    if (session.ownerDiscordUserId !== normalizedDiscordUserId) {
      return { outcome: "forbidden" };
    }
    deleteRosterSelectionSession(session.sessionId);
    return {
      outcome: "updated",
      panel: buildRosterSelectionPayload({
        ...session,
        selectedTags: [],
      }),
    };
  }

  async signupLinkedAccounts(input: {
    rosterId: string;
    groupKey: string;
    discordUserId: string;
    playerTags?: string[] | null;
    discordClient?: Client | null;
    cocService?: CoCService | null;
  }): Promise<SignupLinkedAccountsResult> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: {
        id: true,
        guildId: true,
        lifecycleState: true,
        endsAt: true,
        rosterType: true,
        rosterCategory: true,
        clanTag: true,
        maxMembers: true,
        maxAccountsPerUser: true,
        minTownhall: true,
        maxTownhall: true,
        minimumWeight: true,
        maximumWeight: true,
        requiredSignupRoleId: true,
        noRoleSignupLimit: true,
        allowMultiSignup: true,
      },
    });
    const requestedTags = [
      ...new Set(
        (Array.isArray(input.playerTags) && input.playerTags.length > 0 ? input.playerTags : [])
          .map((tag) => normalizePlayerTag(tag))
          .filter(Boolean),
      ),
    ];

    const linkedAccounts = await listPlayerLinksForDiscordUser({
      discordUserId: input.discordUserId,
    });
    const linkedByTag = new Map(linkedAccounts.map((entry) => [entry.playerTag, entry]));
    const selectedTags =
      requestedTags.length > 0
        ? requestedTags.filter((tag) => linkedByTag.has(tag))
        : linkedAccounts.map((entry) => entry.playerTag);
    const missingLinkedTags =
      requestedTags.length > 0
        ? requestedTags.filter((tag) => !linkedByTag.has(tag))
        : [];
    const group = roster ? await getRosterGroupByKey({ rosterId: roster.id, groupKey: input.groupKey }) : null;
    const overrideWarnings: string[] = [];

    if (!roster) {
      return {
        outcome: "roster_not_found",
        rosterId: input.rosterId,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        linkedTags: selectedTags,
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags,
      };
    }

    if (!isRosterSignupWindowOpen(roster)) {
      return {
        outcome: "roster_closed",
        rosterId: roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        linkedTags: selectedTags,
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags,
      };
    }

    if (!group) {
      return {
        outcome: "group_not_found",
        rosterId: roster.id,
        groupKey: normalizeRosterGroupKey(input.groupKey),
        groupName: null,
        requestedTags,
        linkedTags: selectedTags,
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags,
      };
    }

    if (selectedTags.length === 0) {
      return {
        outcome: "no_linked_accounts",
        rosterId: roster.id,
        groupKey: group.key,
        groupName: group.name,
        requestedTags,
        linkedTags: [],
        createdTags: [],
        createdAccounts: [],
        duplicateTags: [],
        missingLinkedTags,
      } as const;
    }

    const existing = await prisma.rosterSignup.findMany({
      where: {
        rosterId: roster.id,
        playerTag: { in: selectedTags },
      },
      select: { playerTag: true },
    });
    const existingTags = new Set(existing.map((row) => normalizePlayerTag(row.playerTag)).filter(Boolean));
    const createdCandidates = selectedTags.filter((tag) => !existingTags.has(tag));
    const duplicateTags = selectedTags.filter((tag) => existingTags.has(tag));
    const linkedNameSources = createdCandidates.length > 0 ? await loadRosterSignupNameSourceMaps(createdCandidates) : null;

    if (createdCandidates.length > 0 && roster.requiredSignupRoleId) {
      const memberRoleIds = await resolveDiscordMemberRoleIds({
        discordClient: input.discordClient ?? null,
        guildId: roster.guildId,
        userId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
      });
      const memberHasRequiredRole = memberRoleIds.includes(roster.requiredSignupRoleId);
      if (!memberHasRequiredRole) {
        const currentNoRoleSignupCount = await countRosterSignupRowsWithoutRequiredRole({
          rosterId: roster.id,
          guildId: roster.guildId,
          requiredSignupRoleId: roster.requiredSignupRoleId,
          discordClient: input.discordClient ?? null,
        });
        const noRoleSignupLimit = normalizeRosterNonNegativeInt(roster.noRoleSignupLimit) ?? 0;
        if (currentNoRoleSignupCount + createdCandidates.length > noRoleSignupLimit) {
          const blockedAccounts = createdCandidates.map((playerTag) => ({
            playerTag,
            playerName: resolveBestRosterPlayerName({
              playerTag,
              playerCurrentName: linkedNameSources?.playerCurrentNameByTag.get(playerTag) ?? null,
              fwaPlayerName: linkedNameSources?.fwaPlayerNameByTag.get(playerTag) ?? null,
              snapshotPlayerName: linkedNameSources?.snapshotByTag.get(playerTag)?.playerName ?? null,
              playerLinkPlayerName: linkedNameSources?.linkByTag.get(playerTag)?.playerName ?? null,
            }),
          }));
          return {
            outcome: "signup_role_required",
            rosterId: roster.id,
            groupKey: group.key,
            groupName: group.name,
            requestedTags,
            linkedTags: selectedTags,
            createdTags: [],
            createdAccounts: [],
            duplicateTags,
            missingLinkedTags,
            blockedTags: createdCandidates,
            blockedAccounts,
            requiredSignupRoleId: roster.requiredSignupRoleId,
            noRoleSignupLimit,
            currentNoRoleSignupCount,
            remainingNoRoleSignupSlots: Math.max(0, noRoleSignupLimit - currentNoRoleSignupCount),
          };
        }
      }
    }

    const resolvedCurrentCandidates =
      createdCandidates.length > 0
        ? await playerCurrentService.resolveCurrentPlayersForTags({
            playerTags: createdCandidates,
            cocService: input.cocService ?? null,
            requireFields: isRosterTownHallGated(roster) ? ["townHall"] : ["playerName"],
            refreshPolicy: "missing_or_stale",
            maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
          })
        : new Map();

    const activeRosterSignups = await prisma.rosterSignup.count({
      where: {
        rosterId: roster.id,
      },
    });

    if (createdCandidates.length > 0) {
      const maxMembers = normalizeRosterInt(roster.maxMembers);
      if (maxMembers !== null && activeRosterSignups + createdCandidates.length > maxMembers) {
        return {
          outcome: "roster_full",
          rosterId: roster.id,
          groupKey: group.key,
          groupName: group.name,
          requestedTags,
          linkedTags: selectedTags,
          createdTags: [],
          createdAccounts: [],
          duplicateTags,
          missingLinkedTags,
          blockedTags: createdCandidates,
        };
      }

      const effectiveMaxAccountsPerUser =
        roster.allowMultiSignup === false
          ? 1
          : normalizeRosterInt(roster.maxAccountsPerUser);
      if (effectiveMaxAccountsPerUser !== null) {
        const ownedCount = await prisma.rosterSignup.count({
          where: {
            rosterId: roster.id,
            discordUserId: normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId,
          },
        });
        if (ownedCount + createdCandidates.length > effectiveMaxAccountsPerUser) {
          return {
            outcome: "account_limit_exceeded",
            rosterId: roster.id,
            groupKey: group.key,
            groupName: group.name,
            requestedTags,
            linkedTags: selectedTags,
            createdTags: [],
            createdAccounts: [],
            duplicateTags,
            missingLinkedTags,
            blockedTags: createdCandidates,
          };
        }
      }

      const minimumWeight = normalizeRosterInt(roster.minimumWeight);
      const maximumWeight = normalizeRosterInt(roster.maximumWeight);
      const eligibilityIssues: RosterSignupEligibilityIssue[] = [];
      const eligibilityIssuesByTag = new Map<string, RosterSignupEligibilityIssue[]>();
      const recordEligibilityIssue = (issue: RosterSignupEligibilityIssue) => {
        const normalizedPlayerTag = normalizePlayerTag(issue.playerTag);
        if (!normalizedPlayerTag) return;
        const entry = eligibilityIssuesByTag.get(normalizedPlayerTag) ?? [];
        const accountName = resolveBestRosterPlayerName({
          playerTag: normalizedPlayerTag,
          rosterPlayerName: null,
          playerCurrentName: linkedNameSources?.playerCurrentNameByTag.get(normalizedPlayerTag) ?? null,
          fwaPlayerName: linkedNameSources?.fwaPlayerNameByTag.get(normalizedPlayerTag) ?? null,
          snapshotPlayerName: linkedNameSources?.snapshotByTag.get(normalizedPlayerTag)?.playerName ?? null,
          playerLinkPlayerName: linkedNameSources?.linkByTag.get(normalizedPlayerTag)?.playerName ?? null,
        });
        const existingIssues = entry.filter((existing) => existing.reason === issue.reason && existing.rosterTitle === issue.rosterTitle);
        if (existingIssues.length > 0) {
          return;
        }
        const normalizedIssue: RosterSignupEligibilityIssue = {
          playerTag: normalizedPlayerTag,
          playerName: accountName,
          reason: issue.reason,
          rosterId: issue.rosterId ?? null,
          rosterTitle: normalizeRosterText(issue.rosterTitle ?? null),
        };
        entry.push(normalizedIssue);
        eligibilityIssuesByTag.set(normalizedPlayerTag, entry);
        eligibilityIssues.push(normalizedIssue);
      };

      if (isRosterTownHallGated(roster)) {
        const minTownhall = normalizeRosterInt(roster.minTownhall);
        const maxTownhall = normalizeRosterInt(roster.maxTownhall);
        for (const tag of createdCandidates) {
          const townHall = normalizeRosterInt(resolvedCurrentCandidates.get(tag)?.townHall ?? null);
          if (townHall === null) {
            recordEligibilityIssue({
              playerTag: tag,
              playerName: null,
              reason: "townhall_unavailable",
            });
            continue;
          }
          if ((minTownhall !== null && townHall < minTownhall) || (maxTownhall !== null && townHall > maxTownhall)) {
            recordEligibilityIssue({
              playerTag: tag,
              playerName: null,
              reason: "townhall_out_of_range",
            });
          }
        }
      }

      if (roster.rosterType === "CWL") {
        const conflictLookup = await loadCwlRosterSignupConflictLookup({
          guildId: roster.guildId,
          currentRosterId: roster.id,
          playerTags: createdCandidates,
        });
        for (const tag of createdCandidates) {
          const conflict = conflictLookup.get(tag) ?? null;
          if (!conflict) {
            continue;
          }
          recordEligibilityIssue({
            playerTag: tag,
            playerName: null,
            reason: "cwl_roster_conflict",
            rosterId: conflict.conflictingRosterId,
            rosterTitle: conflict.conflictingRosterTitle,
          });
        }
      } else {
        const conflictingRows = await prisma.rosterSignup.findMany({
          where: {
            playerTag: { in: createdCandidates },
            rosterId: { not: roster.id },
            roster: {
              guildId: roster.guildId,
              rosterType: roster.rosterType,
              rosterCategory: roster.rosterCategory,
              lifecycleState: { in: ROSTER_CONFLICT_LIFECYCLE_STATES.filter(isRosterConflictEligible) },
            },
          },
          select: {
            playerTag: true,
            rosterId: true,
          },
        });
        for (const row of conflictingRows) {
          recordEligibilityIssue({
            playerTag: row.playerTag,
            playerName: null,
            reason: "roster_conflict",
            rosterId: row.rosterId,
          });
        }
      }

      if ((minimumWeight !== null || maximumWeight !== null) && createdCandidates.length > 0) {
        const weightLookup = await loadRosterSignupWeightLookup({
          playerTags: createdCandidates,
          minimumWeight,
          maximumWeight,
          guildId: roster.guildId,
          clanTag: roster.clanTag,
        });
        for (const tag of createdCandidates) {
          const weightRecord = weightLookup.get(tag) ?? null;
          if (!weightRecord || weightRecord.status === "unavailable") {
            recordEligibilityIssue({
              playerTag: tag,
              playerName: null,
              reason: "minimum_weight_unavailable",
            });
            continue;
          }
          if (weightRecord.status === "below_minimum") {
            recordEligibilityIssue({
              playerTag: tag,
              playerName: null,
              reason: "minimum_weight_below_minimum",
            });
          }
          if (weightRecord.status === "above_maximum") {
            recordEligibilityIssue({
              playerTag: tag,
              playerName: null,
              reason: "maximum_weight_exceeded",
            });
          }
        }
      }
      const eligibleTags = createdCandidates.filter((tag) => !eligibilityIssuesByTag.has(tag));
      const createdTags = eligibleTags;

      if (createdTags.length > 0) {
        const signupRows = createdTags.map((playerTag) => ({
          rosterId: roster.id,
          groupId: group.id,
          playerTag,
          playerName: resolveBestRosterPlayerName({
            playerTag,
            rosterPlayerName: null,
            playerCurrentName: linkedNameSources?.playerCurrentNameByTag.get(playerTag) ?? null,
            fwaPlayerName: linkedNameSources?.fwaPlayerNameByTag.get(playerTag) ?? null,
            snapshotPlayerName: linkedNameSources?.snapshotByTag.get(playerTag)?.playerName ?? null,
            playerLinkPlayerName: linkedNameSources?.linkByTag.get(playerTag)?.playerName ?? null,
          }),
          discordUserId:
            normalizeDiscordUserId(linkedNameSources?.linkByTag.get(playerTag)?.discordUserId ?? null) ??
            input.discordUserId,
        }));

        const finalSignupWrite = await prisma.$transaction(async (tx) => {
          // Lock the lifecycle owner before evaluating its current state. The lock
          // serializes this final write against manual and scheduler lifecycle updates.
          const lockedRosters = await tx.$queryRaw<
            Array<Pick<RosterRecord, "id" | "lifecycleState" | "endsAt" | "minimumWeight" | "maximumWeight">>
          >(
            Prisma.sql`
              SELECT "id", "lifecycleState", "endsAt", "minimumWeight", "maximumWeight"
              FROM "Roster"
              WHERE "id" = ${roster.id}
              FOR UPDATE
            `,
          );
          const lockedRoster = lockedRosters[0] ?? null;
          const finalNow = new Date();
          if (!lockedRoster || !isRosterSignupWindowOpen(lockedRoster, finalNow)) {
            return { outcome: "roster_closed" as const };
          }
          if (
            normalizeRosterInt(lockedRoster.minimumWeight) !== minimumWeight ||
            normalizeRosterInt(lockedRoster.maximumWeight) !== maximumWeight
          ) {
            return { outcome: "roster_settings_changed" as const };
          }

          await tx.rosterSignup.createMany({
            data: signupRows,
            skipDuplicates: true,
          });
          return { outcome: "created" as const };
        });

        if (finalSignupWrite.outcome === "roster_closed") {
          return {
            outcome: "roster_closed",
            rosterId: roster.id,
            groupKey: group.key,
            groupName: group.name,
            requestedTags,
            linkedTags: selectedTags,
            createdTags: [],
            createdAccounts: [],
            duplicateTags,
            missingLinkedTags,
          };
        }
        if (finalSignupWrite.outcome === "roster_settings_changed") {
          return {
            outcome: "roster_settings_changed",
            rosterId: roster.id,
            groupKey: group.key,
            groupName: group.name,
            requestedTags,
            linkedTags: selectedTags,
            createdTags: [],
            createdAccounts: [],
            duplicateTags,
            missingLinkedTags,
          };
        }
      }

      const buildBlockedAccounts = (issues: RosterSignupEligibilityIssue[]): RosterAccountIdentity[] => {
        const accountsByTag = new Map<string, RosterAccountIdentity>();
        for (const issue of issues) {
          if (!accountsByTag.has(issue.playerTag)) {
            accountsByTag.set(issue.playerTag, {
              playerTag: issue.playerTag,
              playerName: issue.playerName,
            });
          }
        }
        return [...accountsByTag.values()];
      };

      const buildBlockedTags = (issues: RosterSignupEligibilityIssue[]): string[] => [
        ...new Set(issues.map((issue) => issue.playerTag)),
      ];

      const buildBlockedOutcomeResult = (): SignupLinkedAccountsResult => {
        const primaryIssue = eligibilityIssues[0] ?? null;
        const primaryReason = primaryIssue?.reason ?? null;
        const eligibilityIssueWarnings =
          eligibilityIssues.length > 0 ? [formatRosterSignupEligibilityIssueBlock(eligibilityIssues)] : [];
        const blockedOutcome: SignupLinkedAccountsResult["outcome"] =
          primaryReason === "townhall_unavailable"
            ? "townhall_unavailable"
            : primaryReason === "townhall_out_of_range"
              ? "townhall_out_of_range"
              : primaryReason === "cwl_roster_conflict"
                ? "cwl_roster_conflict"
                : primaryReason === "roster_conflict"
                  ? "roster_conflict"
                  : primaryReason === "minimum_weight_unavailable"
                    ? "minimum_weight_unavailable"
                    : primaryReason === "maximum_weight_exceeded"
                      ? "maximum_weight_exceeded"
                    : "minimum_weight_below_minimum";
        const blockedIssues = eligibilityIssues.filter((issue) => issue.reason === primaryReason);
        const blockedTags = buildBlockedTags(blockedIssues.length > 0 ? blockedIssues : eligibilityIssues);
        const blockedAccounts = buildBlockedAccounts(blockedIssues.length > 0 ? blockedIssues : eligibilityIssues);
        const baseResult = {
          rosterId: roster.id,
          groupKey: group.key,
          groupName: group.name,
          requestedTags,
          linkedTags: selectedTags,
          createdTags: [],
          createdAccounts: [],
          duplicateTags,
          missingLinkedTags,
          eligibilityIssues,
          warnings: [...overrideWarnings, ...eligibilityIssueWarnings].filter((warning) => Boolean(warning)),
        };
        if (blockedOutcome === "cwl_roster_conflict") {
          const conflictingIssues = (blockedIssues.length > 0 ? blockedIssues : eligibilityIssues).filter(
            (issue) => issue.reason === "cwl_roster_conflict",
          );
          return {
            ...baseResult,
            outcome: "cwl_roster_conflict",
            blockedTags,
            blockedAccounts,
            conflictingAccounts: conflictingIssues.map((issue) => ({
              playerTag: issue.playerTag,
              playerName: issue.playerName,
              conflictingRosterId: issue.rosterId ?? "",
              conflictingRosterTitle: issue.rosterTitle ?? "Unknown Roster",
            })),
            conflictingRosterIds: [
              ...new Set(
                conflictingIssues
                  .map((issue) => normalizeRosterText(issue.rosterId ?? null))
                  .filter((value): value is string => Boolean(value)),
              ),
            ],
          };
        }
        if (blockedOutcome === "roster_conflict") {
          const conflictingIssues = (blockedIssues.length > 0 ? blockedIssues : eligibilityIssues).filter(
            (issue) => issue.reason === "roster_conflict",
          );
          return {
            ...baseResult,
            outcome: "roster_conflict",
            blockedTags,
            conflictingRosterIds: [
              ...new Set(
                conflictingIssues
                  .map((issue) => normalizeRosterText(issue.rosterId ?? null))
                  .filter((value): value is string => Boolean(value)),
              ),
            ],
          };
        }
        const blockedAccountsForOutcome = buildBlockedAccounts(blockedIssues.length > 0 ? blockedIssues : eligibilityIssues);
        const blockedTagsForOutcome = buildBlockedTags(blockedIssues.length > 0 ? blockedIssues : eligibilityIssues);
        if (blockedOutcome === "townhall_unavailable" || blockedOutcome === "townhall_out_of_range") {
          return {
            ...baseResult,
            outcome: blockedOutcome,
            blockedTags: blockedTagsForOutcome,
            blockedAccounts: blockedAccountsForOutcome,
          };
        }
        if (blockedOutcome === "minimum_weight_unavailable" || blockedOutcome === "minimum_weight_below_minimum") {
          return {
            ...baseResult,
            outcome: blockedOutcome,
            blockedTags: blockedTagsForOutcome,
            blockedAccounts: blockedAccountsForOutcome,
            minimumWeight: minimumWeight ?? 0,
          };
        }
        if (blockedOutcome === "maximum_weight_exceeded") {
          return {
            ...baseResult,
            outcome: "maximum_weight_exceeded",
            blockedTags: blockedTagsForOutcome,
            blockedAccounts: blockedAccountsForOutcome,
            maximumWeight: maximumWeight ?? 0,
          };
        }
        return {
          ...baseResult,
          outcome: blockedOutcome,
          blockedTags: blockedTagsForOutcome,
          blockedAccounts: blockedAccountsForOutcome,
        } as SignupLinkedAccountsResult;
      };

      if (createdTags.length > 0) {
        return {
          outcome: "created",
          rosterId: roster.id,
          groupKey: group.key,
          groupName: group.name,
          requestedTags,
          linkedTags: selectedTags,
          createdTags,
          createdAccounts: createdTags.map((playerTag) => {
            return {
              playerTag,
              playerName: resolveBestRosterPlayerName({
                playerTag,
                rosterPlayerName: null,
                playerCurrentName: linkedNameSources?.playerCurrentNameByTag.get(playerTag) ?? null,
                fwaPlayerName: linkedNameSources?.fwaPlayerNameByTag.get(playerTag) ?? null,
                snapshotPlayerName: linkedNameSources?.snapshotByTag.get(playerTag)?.playerName ?? null,
                playerLinkPlayerName: linkedNameSources?.linkByTag.get(playerTag)?.playerName ?? null,
              }),
            };
          }),
          duplicateTags,
          missingLinkedTags,
          eligibilityIssues: eligibilityIssues.length > 0 ? eligibilityIssues : undefined,
          warnings: [...overrideWarnings, ...(eligibilityIssues.length > 0 ? [formatRosterSignupEligibilityIssueBlock(eligibilityIssues)] : [])].filter(
            (warning) => Boolean(warning),
          ),
        };
      }

      if (eligibilityIssues.length > 0) {
        return buildBlockedOutcomeResult();
      }
    }

    return {
      outcome: "already_signed_up",
      rosterId: roster.id,
      groupKey: group.key,
      groupName: group.name,
      requestedTags,
      linkedTags: selectedTags,
      createdTags: [],
      createdAccounts: [],
      duplicateTags,
      missingLinkedTags,
      eligibilityIssues: undefined,
      warnings: overrideWarnings,
    };
  }

  async removeRosterSignups(input: {
    rosterId: string;
    discordUserId: string;
    playerTags?: string[] | null;
  }): Promise<RemoveRosterSignupsResult> {
    const roster = await prisma.roster.findUnique({
      where: { id: input.rosterId },
      select: { id: true },
    });
    const selectedTags = [
      ...new Set(
        (Array.isArray(input.playerTags) && input.playerTags.length > 0 ? input.playerTags : [])
          .map((tag) => normalizePlayerTag(tag))
          .filter(Boolean),
      ),
    ];

    if (selectedTags.length <= 0) {
      return {
        outcome: "nothing_removed",
        rosterId: input.rosterId,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: [],
        notOwnedTags: [],
      };
    }

    if (!roster) {
      return {
        outcome: "roster_not_found",
        rosterId: input.rosterId,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: selectedTags,
        notOwnedTags: [],
      };
    }

    const normalizedDiscordUserId = normalizeDiscordUserId(input.discordUserId) ?? input.discordUserId;
    const ownedEntries = await prisma.rosterSignup.findMany({
      where: {
        rosterId: roster.id,
        discordUserId: normalizedDiscordUserId,
        playerTag: selectedTags.length > 0 ? { in: selectedTags } : undefined,
      },
      select: {
        playerTag: true,
        playerName: true,
      },
    });
    const ownedTags = [...new Set(ownedEntries.map((entry) => normalizePlayerTag(entry.playerTag)).filter(Boolean))];
    const ownedTagSet = new Set(ownedTags);
    const notOwnedTags = selectedTags.filter((tag) => !ownedTagSet.has(tag));
    const ownedAccounts = ownedTags.map((playerTag) => {
      const ownedEntry = ownedEntries.find((entry) => normalizePlayerTag(entry.playerTag) === playerTag) ?? null;
      return {
        playerTag,
        playerName: normalizeRosterText(ownedEntry?.playerName ?? null),
      };
    });

    if (ownedTags.length <= 0) {
      return {
        outcome: "nothing_removed",
        rosterId: roster.id,
        removedTags: [],
        removedAccounts: [],
        ignoredTags: selectedTags,
        notOwnedTags,
      };
    }

    const deleteResult = await prisma.rosterSignup.deleteMany({
      where: {
        rosterId: roster.id,
        discordUserId: normalizedDiscordUserId,
        playerTag: { in: ownedTags },
      },
    });

    return {
      outcome: deleteResult.count > 0 ? "removed" : "nothing_removed",
      rosterId: roster.id,
      removedTags: ownedTags,
      removedAccounts: ownedAccounts,
      ignoredTags: selectedTags.filter((tag) => !ownedTagSet.has(tag)),
      notOwnedTags,
    };
  }
}

export const rosterService = new RosterService();

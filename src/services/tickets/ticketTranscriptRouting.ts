/**
 * Purpose: resolve where one ticket type's transcripts go and which roles may read them. A type's
 * own setting overrides the guild-wide `/ticket setup` default independently for the channel and the
 * roles; an unset field inherits. This only resolves; callers validate the result and must never
 * fall back to the default when an override turns out to be unusable.
 */
export type TranscriptRouting = {
  channelId: string;
  viewerRoleIds: string[];
  channelSource: "type" | "guild";
  rolesSource: "type" | "guild";
};

type GuildDefaults = { transcriptChannelId: string; transcriptViewerRoleIds: string[] };
type TypeOverride = { transcriptChannelId: string | null; transcriptViewerRoleIds: string[] | null };

/** Purpose: the effective transcript channel and roles for a type. */
export function effectiveTranscriptRouting(guild: GuildDefaults, type: TypeOverride): TranscriptRouting {
  const ownRoles = type.transcriptViewerRoleIds ?? [];
  return {
    channelId: type.transcriptChannelId ?? guild.transcriptChannelId,
    viewerRoleIds: ownRoles.length > 0 ? ownRoles : guild.transcriptViewerRoleIds,
    channelSource: type.transcriptChannelId ? "type" : "guild",
    rolesSource: ownRoles.length > 0 ? "type" : "guild",
  };
}

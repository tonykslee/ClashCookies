import { LayoutAlertMode } from "@prisma/client";
import { SHARED_FWA_COLLECTIONS } from "./LayoutCollectionService";

export const LAYOUT_ALERT_DEFAULT_DAYS = 28;
export const LAYOUT_ALERT_MIN_DAYS = 1;
export const LAYOUT_ALERT_MAX_DAYS = 60;
export const LAYOUT_ALERT_MAX_PINGS = 5;

/** What one alert does once it applies to a layout. */
export type LayoutAlertSettings = {
  mode: LayoutAlertMode;
  customChannelId: string | null;
  days: number;
  userIds: string[];
  roleIds: string[];
  pingPoster: boolean;
};

export type LayoutAlertConfigRow = {
  mode: LayoutAlertMode;
  customChannelId: string | null;
  days?: number | null;
  off?: boolean | null;
  pingPoster?: boolean | null;
  guildId?: string | null;
  pings?: string | null;
};

export type LayoutCollectionAlertRow = {
  guildId: string;
  collectionKey: string;
  mode: LayoutAlertMode;
  customChannelId: string | null;
  days: number;
  pings: string | null;
};

/** The parts of a LayoutRecord that decide where its alert goes. */
export type LayoutAlertTarget = {
  discordGuildId?: string | null;
  discordChannelId?: string | null;
  discordMessageId?: string | null;
  ownerGuildId?: string | null;
  collectionEntries?: { collection: { id: string; name: string; guildId: string } }[];
  fwaLayouts?: { Type: string }[];
};

/** The relations `LayoutAlertTarget` needs on a LayoutRecord read. */
export const LAYOUT_ALERT_TARGET_INCLUDE = {
  collectionEntries: { select: { collection: { select: { id: true, name: true, guildId: true } } } },
  fwaLayouts: { select: { Type: true } },
} as const;

export type EffectiveLayoutAlert =
  | { source: "none" }
  | { source: "off" }
  | {
      source: "own" | "default";
      settings: LayoutAlertSettings;
      guildId: string;
      collectionName: string | null;
    };

/** Purpose: pack the chosen people and roles into the single additive column. */
export function encodeLayoutAlertPings(userIds: readonly string[], roleIds: readonly string[]): string | null {
  const value = [...userIds.map((id) => `u:${id}`), ...roleIds.map((id) => `r:${id}`)].join(",");
  return value || null;
}

export function decodeLayoutAlertPings(value: string | null | undefined): { userIds: string[]; roleIds: string[] } {
  const parts = (value ?? "").split(",").map((part) => part.split(":"));
  return {
    userIds: parts.filter(([kind, id]) => kind === "u" && id).map(([, id]) => id),
    roleIds: parts.filter(([kind, id]) => kind === "r" && id).map(([, id]) => id),
  };
}

export function layoutAlertSettings(row: LayoutAlertConfigRow): LayoutAlertSettings {
  return {
    mode: row.mode,
    customChannelId: row.customChannelId,
    days: row.days ?? LAYOUT_ALERT_DEFAULT_DAYS,
    ...decodeLayoutAlertPings(row.pings),
    pingPoster: row.pingPoster ?? false,
  };
}

/** The collections that hold a layout, with the server whose default applies to each. */
function holders(layout: LayoutAlertTarget, homeGuildId: string): { key: string; name: string; guildId: string }[] {
  const designated = new Set((layout.fwaLayouts ?? []).map((row) => row.Type));
  return [
    ...SHARED_FWA_COLLECTIONS.filter((collection) => designated.has(collection.fwaType)).map((collection) => ({
      key: collection.id as string,
      name: collection.name as string,
      guildId: homeGuildId,
    })),
    ...(layout.collectionEntries ?? [])
      .map(({ collection }) => ({ key: collection.id, name: collection.name, guildId: collection.guildId }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

/** Purpose: the server an alert sends in: the canonical post's, then the layout's owner, then home. */
function alertGuildId(layout: LayoutAlertTarget, homeGuildId: string): string {
  const posted =
    layout.discordGuildId?.trim() && layout.discordChannelId?.trim() && layout.discordMessageId?.trim()
      ? layout.discordGuildId.trim()
      : "";
  return posted || layout.ownerGuildId?.trim() || homeGuildId;
}

/**
 * Purpose: decide the one alert a layout has. Its own setting (or off) wins. Otherwise the default of a
 * collection that holds it applies; with several, the one due soonest, so a countdown alerts once.
 */
export function resolveEffectiveLayoutAlert(input: {
  layout: LayoutAlertTarget;
  config: LayoutAlertConfigRow | null | undefined;
  defaults: readonly LayoutCollectionAlertRow[];
  homeGuildId: string;
}): EffectiveLayoutAlert {
  const { layout, config, homeGuildId } = input;
  const held = holders(layout, homeGuildId);
  if (config) {
    if (config.off) return { source: "off" };
    const guildId = config.guildId?.trim() || alertGuildId(layout, homeGuildId);
    return {
      source: "own",
      settings: { ...layoutAlertSettings(config), pingPoster: config.pingPoster ?? true },
      guildId,
      collectionName: held.find((collection) => collection.guildId === guildId)?.name ?? null,
    };
  }
  const [chosen] = held
    .flatMap((collection) => {
      const row = input.defaults.find(
        (candidate) => candidate.collectionKey === collection.key && candidate.guildId === collection.guildId,
      );
      return row ? [{ collection, row }] : [];
    })
    .sort((a, b) => a.row.days - b.row.days || a.collection.name.localeCompare(b.collection.name));
  if (!chosen) return { source: "none" };
  return {
    source: "default",
    settings: layoutAlertSettings(chosen.row),
    guildId: chosen.collection.guildId,
    collectionName: chosen.collection.name,
  };
}

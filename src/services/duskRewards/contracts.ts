/**
 * Purpose: the frozen interfaces shared by the Dusk Market reward slices (shop roles, clean nickname,
 * clan-wide sponsorship). Contract: docs/specs/dusk-market-expansion.md.
 */
import type { DuskRewardGrant } from "@prisma/client";
import type { Client, MessageComponentInteraction } from "discord.js";
import type { DuskRoleGateway, DuskRoleGrant } from "../DuskEntitlementService";

export const DUSK_GRANT_SOURCES = ["shop", "nickname", "sponsorship"] as const;
export type DuskGrantSource = (typeof DUSK_GRANT_SOURCES)[number];

export const DUSK_TIMED_ROLE_DAYS = 30;
export const DUSK_CLEAN_NICKNAME_DAYS = 7;
export const DUSK_SECONDS_PER_DAY = 86_400;

/** One open grant per guild, member and effect key. */
export const duskRoleEffectKey = (roleId: string): string => `role:${roleId}`;
export const DUSK_NICKNAME_EFFECT_KEY = "nickname";
export const DUSK_CLAN_PLUS_ONE_EFFECT_KEY = "clan-plus-one";

/** A role gateway that can also take back a role Dusk applied. "rejected" and "unknown" mean as for grant. */
export interface DuskTimedRoleGateway extends DuskRoleGateway {
  remove(userId: string, roleId: string): Promise<DuskRoleGrant>;
}

export type DuskNicknameRead =
  /** `nickname` is the server nickname (null when none); `displayName` is what the server shows. Never cached. */
  | { status: "present"; nickname: string | null; displayName: string }
  | { status: "member_absent" }
  | { status: "unknown" };

export interface DuskNicknameGateway {
  /** Why the bot may not change this member's nickname, or null when it safely can. */
  problem(userId: string): Promise<string | null>;
  read(userId: string): Promise<DuskNicknameRead>;
  /** Sends one request with no retry. `null` clears the server nickname. */
  set(userId: string, nickname: string | null): Promise<DuskRoleGrant>;
}

/** "done" means the handler recorded a final or active state itself; "retry" is recorded by the scheduler. */
export type DuskGrantStep = { status: "done" } | { status: "retry"; problem: string };

export interface DuskGrantHandler {
  /** Resolve a PENDING grant from fresh reads only. Must never send the original grant. */
  reconcile(grant: DuskRewardGrant, now: Date): Promise<DuskGrantStep>;
  /** Remove the effect of an ACTIVE grant past `expiresAt`, only if it is still the one Dusk applied. */
  expire(grant: DuskRewardGrant, now: Date): Promise<DuskGrantStep>;
}

export type DuskGrantHandlers = Partial<Record<DuskGrantSource, DuskGrantHandler>>;
export type DuskGrantHandlerFactory = (client: Client) => DuskGrantHandler;

/** One built-in Market item as `/duskit` lists it. A null price is never buyable. */
export type DuskCatalogEntry = {
  key: string;
  name: string;
  detail: string;
  priceDuskits: number | null;
  availability: { status: "on_sale" } | { status: "off_sale"; reason: string };
};

/** A slice's own Market screen. `/duskit` routes `${prefix}:<slice action>` buttons and menus to it. */
export type DuskMarketViewHandler = (
  component: MessageComponentInteraction,
  scope: { prefix: string; guildId: string; discordUserId: string },
) => Promise<void>;

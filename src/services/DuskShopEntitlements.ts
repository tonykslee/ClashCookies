/**
 * Pure rules for the planned Dusk shop items: expiry, nickname restoration and clan-wide recipients.
 * Nothing here is wired to a command or scheduler, and nothing charges, grants or writes. Prices,
 * durations, recipient limits and moderation rules are deliberately absent until the owner decides them.
 * See docs/diagnostics/dusk-shop-entitlements.md.
 */

/** "until_win" ends when a leader records a giveaway win; "timed" ends at its stored expiry. */
export type DuskShopLifetime = "until_win" | "timed" | "undecided";

/** Each item has its own key, so the one-open-entitlement-per-item rule lets different items stack. */
export const DUSK_SHOP_ITEMS = Object.freeze({
  personalPlusOne: Object.freeze({ key: "DUSKITS_PLUS_ONE", lifetime: "until_win" }),
  clanPlusOne: Object.freeze({ key: "DUSKITS_CLAN_PLUS_ONE", lifetime: "undecided" }),
  temporaryNickname: Object.freeze({ key: "DUSK_TEMPORARY_NICKNAME", lifetime: "timed" }),
  customResponse: Object.freeze({ key: "DUSK_CUSTOM_RESPONSE", lifetime: "undecided" }),
} satisfies Record<string, { key: string; lifetime: DuskShopLifetime }>);

/**
 * Purpose: the expiry of a timed item, counted from verified delivery so time spent pending is not lost.
 * Null when the duration is not a positive whole number of milliseconds that yields a real date.
 */
export function duskEntitlementExpiry(activatedAt: Date, durationMs: number): Date | null {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return null;
  const expiresAt = new Date(activatedAt.getTime() + durationMs);
  return Number.isNaN(expiresAt.getTime()) ? null : expiresAt;
}

export type DuskEntitlementPhase = "pending" | "active" | "expired" | "ended" | "unknown";

/**
 * Purpose: where a stored entitlement stands now. "expired" only means its time is up; the effect still
 * has to be removed and verified. A stored expiry that does not fit the lifetime is "unknown".
 */
export function duskEntitlementPhase(
  entitlement: { state: "PENDING" | "ACTIVE" | "FAILED" | "CONSUMED" | "REVOKED"; expiresAt: Date | null },
  lifetime: DuskShopLifetime,
  now: Date,
): DuskEntitlementPhase {
  if (entitlement.state === "PENDING") return "pending";
  if (entitlement.state !== "ACTIVE") return "ended";
  const { expiresAt } = entitlement;
  if (lifetime === "until_win") return expiresAt === null ? "active" : "unknown";
  if (lifetime !== "timed" || expiresAt === null || Number.isNaN(expiresAt.getTime())) return "unknown";
  return now.getTime() < expiresAt.getTime() ? "active" : "expired";
}

/**
 * Purpose: undo a temporary nickname without overwriting a later change. The earlier value is restored only
 * while the member still shows exactly what Dusk applied. Null means no server nickname.
 */
export function planNicknameRestore(input: {
  appliedNickname: string;
  previousNickname: string | null;
  currentNickname: string | null;
}): { action: "restore"; nickname: string | null } | { action: "leave" } {
  if (input.currentNickname !== input.appliedNickname) return { action: "leave" };
  return { action: "restore", nickname: input.previousNickname };
}

export type DuskRecipientEligibility = "eligible" | "ineligible" | "unknown";

/** Discord IDs and player tags, each list sorted. */
export type DuskClanSponsorshipPlan = {
  grant: string[];
  alreadyHeld: string[];
  ineligible: string[];
  unknown: string[];
  unlinkedPlayerTags: string[];
};

/**
 * Purpose: who one clan-wide +1 would reach: each eligible Discord member once, however many accounts they
 * have in the clan. A member without an eligibility verdict is "unknown" and gets nothing. The caller must
 * supply a complete roster, `holders` (members who already have an open clan-wide entry) and the verdicts.
 * Skipping holders follows today's one-open-entitlement-per-item rule; whether two sponsors may stack on
 * one member is still the owner's decision.
 */
export function planClanSponsorship(input: {
  accounts: ReadonlyArray<{ playerTag: string; discordUserId: string | null }>;
  eligibility: ReadonlyMap<string, DuskRecipientEligibility>;
  holders: ReadonlySet<string>;
}): DuskClanSponsorshipPlan {
  const plan: DuskClanSponsorshipPlan = {
    grant: [],
    alreadyHeld: [],
    ineligible: [],
    unknown: [],
    unlinkedPlayerTags: input.accounts
      .filter((account) => account.discordUserId === null)
      .map((account) => account.playerTag)
      .sort(),
  };
  const members = new Set(input.accounts.flatMap((account) => account.discordUserId ?? []));
  for (const member of [...members].sort()) {
    if (input.holders.has(member)) {
      plan.alreadyHeld.push(member);
      continue;
    }
    const verdict = input.eligibility.get(member) ?? "unknown";
    plan[verdict === "eligible" ? "grant" : verdict].push(member);
  }
  return plan;
}

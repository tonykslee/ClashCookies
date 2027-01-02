/**
 * Purpose: one answer to "may a new reward purchase start here". It gates new reservations only; admitted
 * grants, reconciliation and expiry never ask it.
 */
import type { Prisma } from "@prisma/client";
import { findDuskEnrollment } from "../DuskGuildEnrollmentService";
import { getDuskGuildEconomyAuthority } from "../DuskGuildEconomySettings";
import {
  assertDuskMarketPurchaseOpenForReservation,
  getDuskMarketPurchaseControl,
} from "../DuskMarketPurchaseControl";
import { isDuskMarketActiveRuntime } from "../DuskMarketService";
import { policyDecision } from "../platformPolicy/activePolicy";

export type DuskRewardAdmission =
  | { status: "open"; databaseConfigured: boolean }
  | { status: "closed"; reason: "duskit_off" | "inactive_runtime" | "not_enrolled" | "held" | "unavailable" };

export async function checkDuskRewardAdmission(input: {
  guildId: string;
  discordUserId: string;
  /** True for anything timed or built in, which only the active production runtime can finish. */
  requiresActiveRuntime: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<DuskRewardAdmission> {
  const env = input.env ?? process.env;
  if (policyDecision("duskit", { guildId: input.guildId, userId: input.discordUserId }) === "refused") {
    return { status: "closed", reason: "duskit_off" };
  }
  if (input.requiresActiveRuntime && !isDuskMarketActiveRuntime(env)) return { status: "closed", reason: "inactive_runtime" };
  const authority = await getDuskGuildEconomyAuthority(input.guildId, undefined, env);
  if (authority.source === "unavailable") return { status: "closed", reason: "unavailable" };
  const control = await getDuskMarketPurchaseControl(input.guildId, undefined, env);
  if (control !== "open" && control !== "uncontrolled") return { status: "closed", reason: "held" };
  if (!(await findDuskEnrollment(input.guildId, input.discordUserId))) return { status: "closed", reason: "not_enrolled" };
  return { status: "open", databaseConfigured: authority.source === "database" };
}

/** Pass as the `beforeReservation` hook of `DuskLedgerService.reserve`, so a hold that just landed wins. */
export function assertDuskRewardPurchaseOpenInTx(
  guildId: string,
  tx: Prisma.TransactionClient,
  databaseConfigured: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  return assertDuskMarketPurchaseOpenForReservation(guildId, tx, env, databaseConfigured);
}

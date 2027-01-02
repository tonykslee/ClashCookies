/**
 * Purpose: the operator's default-off approval for new reward types. It gates new purchases only; expiry and
 * reconciliation never ask it. A server's own price and settings cannot open a type the operator has not.
 */
export type DuskRewardSaleType = "timed-role" | "clean-nickname";

export function isDuskRewardSaleApproved(type: DuskRewardSaleType, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DUSK_REWARD_SALES ?? "").split(",").some((entry) => entry.trim() === type);
}

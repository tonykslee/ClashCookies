import { duskLedgerService } from "./DuskLedgerService";

/**
 * Dusk Market, first slice: a read-only preview of the one agreed item.
 *
 * There is deliberately no purchase path. A safe purchase must reserve funds and the member's single slot
 * before granting, spend only after verified fulfilment, and release the reservation on a definite failure.
 * The ledger cannot do that today: its only debit guard is `balance >= amount`, so a market-side hold would
 * not stop another debit (for example an administrator correction) from draining the wallet during the grant,
 * and finalising the spend could then fail after the role was granted. Honouring holds in every debit path
 * is a ledger contract change that needs owner approval (see the economy roadmap, M3a). Until then nothing
 * here charges, grants or writes.
 */

export const DUSK_MARKET_ITEM = Object.freeze({
  key: "DUSKITS_PLUS_ONE",
  name: "Duskits +1 giveaway entry",
  priceDuskits: 100,
  /** The dedicated, user-confirmed role. Resolved by ID, never by display text. */
  roleId: "1570682697649754142",
});

export type DuskMarketEligibility =
  | { status: "eligible" }
  | { status: "ineligible"; reason: string }
  | { status: "unavailable"; reason: string };

/** Purpose: the only source of "may this member buy". It must never infer eligibility from missing data. */
export interface DuskMarketEligibilityProvider {
  evaluate(input: { guildId: string; discordUserId: string }): Promise<DuskMarketEligibility>;
}

/** Eligibility evidence (tenure, 30-day compliance, swaps, base errors) is not implemented, so it is unavailable. */
export const unavailableEligibilityProvider: DuskMarketEligibilityProvider = {
  async evaluate() {
    return {
      status: "unavailable",
      reason: "Dusk cannot yet verify alliance tenure and 30-day compliance evidence for purchases.",
    };
  },
};

export type DuskMarketPreview = {
  item: typeof DUSK_MARKET_ITEM;
  balance: number;
  eligibility: DuskMarketEligibility;
};

export type DuskMarketServiceOptions = {
  ledger?: Pick<typeof duskLedgerService, "getBalance">;
  eligibilityProvider?: DuskMarketEligibilityProvider;
};

export class DuskMarketService {
  private readonly ledger: NonNullable<DuskMarketServiceOptions["ledger"]>;
  private readonly eligibilityProvider: DuskMarketEligibilityProvider;

  constructor(options: DuskMarketServiceOptions = {}) {
    this.ledger = options.ledger ?? duskLedgerService;
    this.eligibilityProvider = options.eligibilityProvider ?? unavailableEligibilityProvider;
  }

  /** Purpose: read-only member preview. It never creates a wallet, row or ledger entry and never calls Discord. */
  async getPreview(input: { guildId: string; discordUserId: string }): Promise<DuskMarketPreview> {
    const [balance, eligibility] = await Promise.all([
      this.ledger.getBalance(input.guildId, input.discordUserId),
      this.eligibilityProvider.evaluate(input),
    ]);
    return { item: DUSK_MARKET_ITEM, balance, eligibility };
  }
}

export const duskMarketService = new DuskMarketService();

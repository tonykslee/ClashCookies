import { prisma } from "../prisma";
import { CoCService } from "./CoCService";
import {
  commitVerifiedPlayerLinkOwnership,
  normalizeDiscordUserId,
  normalizePlayerTag,
} from "./PlayerLinkService";

export type PlayerLinkVerificationOutcome =
  | "verified"
  | "invalid_tag"
  | "invalid_user"
  | "invalid_token"
  | "service_error"
  | "concurrent_change";

export type PlayerLinkVerificationResult = {
  outcome: PlayerLinkVerificationOutcome;
  playerTag: string;
  discordUserId: string | null;
  verificationFailureReason?: string | null;
};

export class PlayerLinkVerificationService {
  /** Purpose: initialize service dependencies. */
  constructor(private readonly cocService = new CoCService()) {}

  /** Purpose: validate ownership with CoC before creating or conditionally transferring a link. */
  async verifyPlayerToken(input: {
    playerTag: string;
    discordUserId: string;
    token: string;
    discordUsername?: string | null;
  }): Promise<PlayerLinkVerificationResult> {
    let normalizedTag = "";
    let normalizedUserId: string | null = null;
    try {
      normalizedTag = normalizePlayerTag(input.playerTag);
      if (!normalizedTag) {
        return { outcome: "invalid_tag", playerTag: "", discordUserId: null };
      }

      normalizedUserId = normalizeDiscordUserId(input.discordUserId);
      if (!normalizedUserId) {
        return { outcome: "invalid_user", playerTag: normalizedTag, discordUserId: null };
      }

      const existing = await prisma.playerLink.findUnique({
        where: { playerTag: normalizedTag },
        select: { discordUserId: true, updatedAt: true },
      });
      const verification = await this.cocService.verifyPlayerToken(
        normalizedTag,
        input.token,
      );
      if (!verification || verification.status !== "ok") {
        return { outcome: "invalid_token", playerTag: normalizedTag, discordUserId: normalizedUserId };
      }
      const returnedTag = normalizePlayerTag(String(verification?.tag ?? ""));
      if (!returnedTag || returnedTag !== normalizedTag) return { outcome: "invalid_token", playerTag: normalizedTag, discordUserId: normalizedUserId };

      const verifiedAt = new Date();
      const changed = await commitVerifiedPlayerLinkOwnership({
        playerTag: normalizedTag,
        expectedLinkExists: Boolean(existing),
        expectedDiscordUserId: existing?.discordUserId ?? null,
        expectedUpdatedAt: existing?.updatedAt ?? null,
        discordUserId: normalizedUserId,
        discordUsername: input.discordUsername,
        verifiedAt,
      });
      if (!changed) return { outcome: "concurrent_change", playerTag: normalizedTag, discordUserId: normalizedUserId };

      return {
        outcome: "verified",
        playerTag: normalizedTag,
        discordUserId: normalizedUserId,
      };
    } catch {
      if (normalizedTag) {
        return {
          outcome: "service_error",
          playerTag: normalizedTag,
          discordUserId: normalizedUserId,
        };
      }
      return { outcome: "service_error", playerTag: "", discordUserId: null };
    }
  }
}

/** Purpose: the scheduler's side of sponsored entries. It reads Discord and never sends a grant. */
import type { Client } from "discord.js";
import { createDiscordRoleGateway, DuskRoleGateway } from "../DuskEntitlementService";
import type { DuskGrantHandler, DuskGrantHandlerFactory } from "./contracts";
import { DuskSponsorshipService, duskSponsorshipService } from "./sponsorshipService";

export function createSponsorshipHandler(
  rolesFor: (guildId: string) => Promise<DuskRoleGateway>,
  service: DuskSponsorshipService = duskSponsorshipService,
): DuskGrantHandler {
  return {
    async reconcile(grant) {
      const roles = await rolesFor(grant.guildId);
      const role = await roles.read(grant.discordUserId, grant.roleId!);
      if (role === "unknown") return { status: "retry", problem: "Discord could not be read" };
      // A role Dusk never sent, or was refused, is not a delivered entry even when the member has it.
      if (grant.grantAttemptedAt === null) {
        await service.resolve(grant, { delivered: false, proof: "never_attempted", reason: "The role was never sent" });
      } else if (grant.grantRejectedAt) {
        await service.resolve(grant, { delivered: false, proof: "rejected", reason: "Discord refused the role grant" });
      } else if (role === "present") await service.resolve(grant, { delivered: true });
      else return { status: "retry", problem: "delivery is unconfirmed" };
      return { status: "done" };
    },
    // Sponsored entries are kept until a win, so none ever reaches an expiry.
    async expire() {
      return { status: "retry", problem: "sponsored entries do not expire" };
    },
  };
}

export const createSponsorshipGrantHandler: DuskGrantHandlerFactory = (client: Client) =>
  createSponsorshipHandler(async (guildId) => createDiscordRoleGateway(await client.guilds.fetch(guildId)));

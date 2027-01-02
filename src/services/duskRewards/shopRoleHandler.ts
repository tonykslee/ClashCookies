/** Purpose: plugs server shop role orders into the shared reward scheduler. */
import { DuskGrantHandlerFactory, DuskGrantStep, DuskTimedRoleGateway } from "./contracts";
import { expireShopRoleGrant, reconcileShopRoleOrder } from "./shopRoleDelivery";
import { createShopRoleGateway } from "./shopRoleSafety";

export const createShopGrantHandler: DuskGrantHandlerFactory = (client) => {
  const withRoles = async (
    guildId: string,
    step: (roles: DuskTimedRoleGateway) => Promise<DuskGrantStep>,
  ): Promise<DuskGrantStep> => {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    return guild ? step(createShopRoleGateway(guild)) : { status: "retry", problem: "the server is not reachable" };
  };
  return {
    reconcile: (grant) => withRoles(grant.guildId, (roles) => reconcileShopRoleOrder(grant, roles, client.user?.id ?? "system")),
    expire: (grant, now) => withRoles(grant.guildId, (roles) => expireShopRoleGrant(grant, roles, now)),
  };
};

/** Purpose: connects the shared grant scheduler to the clean nickname's evidence and restore rules. */
import type { Client } from "discord.js";
import type { DuskRewardGrant } from "@prisma/client";
import type { DuskGrantHandlerFactory, DuskGrantStep, DuskNicknameGateway } from "./contracts";
import { createDiscordNicknameGateway } from "./nicknameGateway";
import { expireDuskNicknameGrant, reconcileDuskNicknameGrant } from "./nicknameService";

export const createNicknameGrantHandler: DuskGrantHandlerFactory = (client: Client) => {
  const withGateway = async (
    grant: DuskRewardGrant,
    step: (gateway: DuskNicknameGateway) => Promise<DuskGrantStep>,
  ): Promise<DuskGrantStep> => {
    const guild = await client.guilds.fetch(grant.guildId).catch(() => null);
    return guild ? step(createDiscordNicknameGateway(guild)) : { status: "retry", problem: "the server is not reachable" };
  };
  return {
    reconcile: (grant, now) => withGateway(grant, (gateway) => reconcileDuskNicknameGrant(grant, gateway, now)),
    expire: (grant, now) => withGateway(grant, (gateway) => expireDuskNicknameGrant(grant, gateway, now)),
  };
};

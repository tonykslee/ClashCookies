/** Purpose: the clean nickname's only Discord access. Reads are forced; a change is sent once. */
import { DiscordAPIError, Guild, PermissionFlagsBits, REST, Routes } from "discord.js";
import { createSingleAttemptRest } from "../DuskEntitlementService";
import type { DuskNicknameGateway } from "./contracts";

const UNKNOWN_MEMBER = 10007;

const clients = new WeakMap<Guild["client"], REST>();

function singleAttemptRest(client: Guild["client"]): REST {
  let rest = clients.get(client);
  if (!rest) {
    rest = createSingleAttemptRest(client.token!);
    clients.set(client, rest);
  }
  return rest;
}

export function createDiscordNicknameGateway(guild: Guild, rest?: Pick<REST, "patch">): DuskNicknameGateway {
  return {
    async problem(userId) {
      try {
        const [bot, member] = await Promise.all([
          guild.members.fetchMe({ force: true }),
          guild.members.fetch({ user: userId, force: true }),
        ]);
        if (!bot.permissions.has(PermissionFlagsBits.ManageNicknames)) return "Dusk lacks the Manage Nicknames permission.";
        if (member.id === guild.ownerId) return "Discord does not let a bot change the server owner's nickname.";
        return bot.roles.highest.comparePositionTo(member.roles.highest) > 0
          ? null
          : "Your highest role is not below Dusk's highest role, so Dusk cannot change your nickname.";
      } catch {
        return "Your nickname permissions could not be checked.";
      }
    },
    async read(userId) {
      try {
        const member = await guild.members.fetch({ user: userId, force: true });
        return { status: "present", nickname: member.nickname ?? null, displayName: member.displayName };
      } catch (error) {
        const absent = error instanceof DiscordAPIError && error.code === UNKNOWN_MEMBER;
        return { status: absent ? "member_absent" : "unknown" };
      }
    },
    async set(userId, nickname) {
      try {
        await (rest ?? singleAttemptRest(guild.client)).patch(Routes.guildMember(guild.id, userId), {
          body: { nick: nickname },
          reason: "Dusk clean nickname",
        });
        return "accepted";
      } catch (error) {
        // A 400, 403 or 404 answer is Discord refusing this one request; anything else may still apply.
        return error instanceof DiscordAPIError && [400, 403, 404].includes(error.status) ? "rejected" : "unknown";
      }
    },
  };
}

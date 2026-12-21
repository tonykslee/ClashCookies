import { BATTLE_DAY_DASHBOARD_FEATURE, changeDashboardClaim } from "../services/SyncClaimEpochService";
import { runtimeLifecycle } from "../services/RuntimeLifecycle";
import { Client, MessageReaction, PartialMessageReaction, PartialUser, User } from "discord.js";
import { formatError } from "../helper/formatError";
import {
  trackedMessageService,
  TRACKED_MESSAGE_FEATURE_TYPE,
  resolveFwaMatchChecklistViewType,
} from "../services/TrackedMessageService";

let isRegistered = false;

async function materializeReaction(
  reaction: MessageReaction | PartialMessageReaction,
): Promise<MessageReaction | null> {
  if (reaction.partial) {
    try {
      return await reaction.fetch();
    } catch {
      return null;
    }
  }
  return reaction;
}

async function materializeUser(user: User | PartialUser): Promise<User | null> {
  if (user.partial) {
    try {
      return await user.fetch();
    } catch {
      return null;
    }
  }
  return user;
}

export default (client: Client): void => {
  if (isRegistered) {
    console.warn("messageReactionRemove already registered, skipping");
    return;
  }

  isRegistered = true;

  client.on("messageReactionRemove", runtimeLifecycle.intake("messageReactionRemove", async (reaction, user) => {
    try {
      const fullReaction = await materializeReaction(reaction);
      const fullUser = await materializeUser(user);
      if (!fullReaction || !fullUser) {
        return;
      }
      const tracked = await trackedMessageService.getActiveByMessageId(fullReaction.message.id);
      const isChecklist =
        tracked?.status === "ACTIVE" &&
        tracked.featureType === TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST;
      if (isChecklist) {
        console.debug(
          `[fwa_checklist_reaction_received] guildId=${tracked.guildId} messageId=${fullReaction.message.id} featureType=${tracked.featureType} viewType=${resolveFwaMatchChecklistViewType(tracked.metadata)} emojiId=${fullReaction.emoji.id ?? "none"} emojiName=${fullReaction.emoji.name ?? "none"} reactionCount=${fullReaction.count ?? 0}`,
        );
      }
      if (fullUser.bot) {
        if (isChecklist) {
          console.debug(
            `[fwa_checklist_reaction_matched] guildId=${tracked.guildId} messageId=${fullReaction.message.id} matched=false reason=bot_user`,
          );
        }
        return;
      }
      if (!tracked || tracked.status !== "ACTIVE") return;

      if (tracked.featureType === BATTLE_DAY_DASHBOARD_FEATURE) {
        const message = fullReaction.message;
        if (!message.guildId) return;
        await changeDashboardClaim({
          guildId: message.guildId,
          channelId: message.channelId,
          messageId: message.id,
          userId: fullUser.id,
          emoji: fullReaction.emoji,
          action: "REMOVE",
        });
        return;
      }
      if (tracked.featureType === TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST) {
        const removed = await trackedMessageService.removeSyncClaim(
          fullReaction.message.id,
          fullUser.id,
          fullReaction,
        );
        if (removed) {
          const rootMessageId = tracked.referenceId ?? tracked.messageId;
          await trackedMessageService.refreshSyncSpinStatusMessages(client, rootMessageId);
        }
        return;
      }

      if ((tracked.featureType as string) === TRACKED_MESSAGE_FEATURE_TYPE.FWA_MATCH_CHECKLIST) {
        await trackedMessageService.refreshFwaMatchChecklistMessage(fullReaction.message, {
          kind: "remove",
          reactorUserId: fullUser.id,
          reaction: {
            emoji: {
              id: fullReaction.emoji.id,
              name: fullReaction.emoji.name,
            },
            count: fullReaction.count ?? null,
          },
        });
      }
    } catch (err) {
      console.error(`messageReactionRemove failed: ${formatError(err)}`);
    }
  }));
};

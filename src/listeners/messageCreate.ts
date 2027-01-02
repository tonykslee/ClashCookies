/** Purpose: pass typed messages to the `!` command router, which ignores everything else. */
import { runtimeLifecycle } from "../services/RuntimeLifecycle";
import { Client } from "discord.js";
import { dozzleLog } from "../helper/dozzleLogger";
import { prefixCommandService } from "../services/prefix/PrefixCommandService";
import { describeTicketError } from "../services/tickets/ticketErrorLog";
import { discordActivityService } from "../services/discordLeveling/DiscordActivityService";

const registeredClients = new WeakSet<Client>();

export default (client: Client): void => {
  if (registeredClients.has(client)) return;
  registeredClients.add(client);

  client.on("messageCreate", runtimeLifecycle.intake("messageCreate", async (message) => {
    try {
      await discordActivityService.receiveMessage(message);
    } catch {
      // Activity failures never include message content or block existing prefix routing.
      dozzleLog.warn("[discord-level] event=intake_failed");
    }
    try {
      await prefixCommandService.handleMessage(message);
    } catch (error) {
      // Message text is never logged.
      dozzleLog.error(`[prefix] event=command_failed channel=${message.channelId} ${describeTicketError(error)}`);
    }
  }));
};

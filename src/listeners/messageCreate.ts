/** Purpose: pass typed messages to the ticket shortcut handler, which ignores everything else. */
import { Client } from "discord.js";
import { dozzleLog } from "../helper/dozzleLogger";
import { ticketCommandService } from "../services/tickets/TicketCommandService";
import { describeTicketError } from "../services/tickets/ticketErrorLog";

const registeredClients = new WeakSet<Client>();

export default (client: Client): void => {
  if (registeredClients.has(client)) return;
  registeredClients.add(client);

  client.on("messageCreate", async (message) => {
    try {
      await ticketCommandService.handleMessage(message);
    } catch (error) {
      // Message text is never logged.
      dozzleLog.error(`[ticket] event=command_failed channel=${message.channelId} ${describeTicketError(error)}`);
    }
  });
};

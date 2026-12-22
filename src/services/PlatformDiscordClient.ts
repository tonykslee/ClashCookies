import { Client, ClientEvents, DefaultRestOptions, Message } from "discord.js";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { isActivePollingMode } from "./PollingModeService";

const ownerPrefix = "!guild-access ";
const guildEvents = new Set([
  "interactionCreate", "messageCreate", "messageDelete",
  "messageReactionAdd", "messageReactionRemove", "guildMemberAdd",
]);

/** Gate before EventEmitter fan-out, including collectors attached outside the main listeners. */
export class PlatformDiscordClient extends Client {
  override emit<Event extends keyof ClientEvents>(event: Event, ...args: ClientEvents[Event]): boolean;
  override emit<Event extends string | symbol>(event: Exclude<Event, keyof ClientEvents>, ...args: unknown[]): boolean;
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (typeof event === "string" && guildEvents.has(event)) {
      const source = args[0] as {
        guildId?: string; guild?: { id: string }; message?: { guildId?: string };
      };
      if (event === "messageCreate" && !source?.guildId) {
        void this.ownerMessage(args[0] as Message);
        return false;
      }
      const id = event === "guildMemberAdd" ? source?.guild?.id
        : event.startsWith("messageReaction") ? source?.message?.guildId : source?.guildId;
      if (!platformGuildAccess.allows(id)) return false;
    }
    return super.emit(event, ...args);
  }

  private readonly ownerMessage = runtimeLifecycle.intake("guildPolicy", async (message: Message) => {
    if (!message?.author || message.author.bot || message.webhookId || !message.channel.isDMBased() ||
        !isActivePollingMode() || message.author.id !== process.env.DUSK_PLATFORM_OWNER_ID ||
        !message.content?.startsWith(ownerPrefix)) return;
    try {
      const owner = (await this.application?.fetch())?.owner;
      const id = owner && ("ownerId" in owner ? owner.ownerId : owner.id);
      const result = await platformGuildAccess.control(message.author.id, id ?? undefined, message.content.slice(ownerPrefix.length));
      if (result) await message.reply({ content: result, allowedMentions: { parse: [], repliedUser: false } });
    } catch {
      console.warn("[platform-guild] owner request failed; inspect before retry");
    }
  });
}

/** Last check at actual REST dispatch, including queued writes and edits from older jobs. */
export function guildRestRequest(client: () => Client): typeof DefaultRestOptions.makeRequest {
  return async (url, init) => {
    if (init.method !== "GET" && platformGuildAccess.needsChannelResolution()) {
      const route = new URL(url).pathname.match(/^\/api(?:\/v\d+)?\/(guilds|channels)\/(\d+)(?:\/|$)/);
      if (route) {
        const [, resource, id] = route;
        const channel = resource === "channels" ? client().channels.cache.get(id) : null;
        const guildId = resource === "guilds" ? id : channel && "guildId" in channel ? channel.guildId : undefined;
        if (!channel?.isDMBased() && !platformGuildAccess.allows(guildId)) {
          throw new Error("Guild delivery unavailable");
        }
      }
    }
    return DefaultRestOptions.makeRequest(url, init);
  };
}

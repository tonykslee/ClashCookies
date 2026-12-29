import { ChannelType, Client, ClientEvents, DefaultRestOptions, InteractionContextType, Message, REST, Routes } from "discord.js";
import { platformGuildAccess } from "./PlatformGuildAccess";
import { runtimeLifecycle } from "./RuntimeLifecycle";
import { isActivePollingMode } from "./PollingModeService";
import { refusedByPolicy } from "./platformPolicy/policyGate";

const ownerPrefix = "!guild-access ";
const guildEvents = new Set([
  "interactionCreate", "messageCreate", "messageDelete",
  "messageReactionAdd", "messageReactionRemove", "guildMemberAdd",
]);

/** Gate before EventEmitter fan-out, including collectors attached outside the main listeners. Bans first, then the feature policy. */
export class PlatformDiscordClient extends Client {
  override emit<Event extends keyof ClientEvents>(event: Event, ...args: ClientEvents[Event]): boolean;
  override emit<Event extends string | symbol>(event: Exclude<Event, keyof ClientEvents>, ...args: unknown[]): boolean;
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (typeof event === "string" && guildEvents.has(event)) {
      const source = args[0] as {
        guildId?: string | null;
        guild?: { id: string };
        content?: string;
        context?: InteractionContextType;
        channel?: { isDMBased(): boolean };
        message?: Message;
        authorizingIntegrationOwners?: Record<string, string>;
      };
      const origin = event.startsWith("messageReaction") ? source?.message : source;
      const id = origin?.guildId ?? origin?.guild?.id;
      if (id != null) {
        if (!platformGuildAccess.allows(id)) return false;
      } else {
        // Discord can supply a DM interaction context even when its channel is not cached.
        const privateInteraction = event === "interactionCreate" &&
          (source?.context === InteractionContextType.BotDM || source?.context === InteractionContextType.PrivateChannel);
        if (event === "guildMemberAdd" || source?.context === InteractionContextType.Guild ||
            (!privateInteraction && !origin?.channel?.isDMBased?.())) return false;
        if (event === "messageCreate" && source.content?.startsWith(ownerPrefix)) {
          void this.ownerMessage(args[0] as Message);
          return false;
        }
        const installation = source?.authorizingIntegrationOwners?.["0"];
        if (installation && installation !== "0" && !platformGuildAccess.allows(installation)) return false;
        if (source?.message?.guildId && !platformGuildAccess.allows(source.message.guildId)) return false;
      }
    }
    if (event === "interactionCreate" && refusedByPolicy(args[0])) return true;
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

type Destination = { dm: true } | { dm: false; guildId: string };

/** A separate read queue avoids waiting on the very channel bucket whose write we are checking. */
function channelResolver(client: () => Client) {
  const pending = new Map<string, Promise<Destination | null>>();
  let reader: REST | undefined;
  async function read(id: string, token: string): Promise<Destination | null> {
    reader ??= new REST({ timeout: 2500, retries: 0, rejectOnRateLimit: () => true });
    const channel = await reader.setToken(token).get(Routes.channel(id), {
      signal: AbortSignal.timeout(3000),
    }) as { id: string; guild_id?: string; type: ChannelType };
    if (channel?.id !== id) return null;
    if (channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM) {
      return channel.guild_id == null ? { dm: true } : null;
    }
    const guildId = channel.guild_id;
    return typeof guildId === "string" && /^[1-9]\d{16,19}$/.test(guildId) ? { dm: false, guildId } : null;
  }

  return (id: string): Promise<Destination | null> => {
    const active = pending.get(id);
    if (active) return active;
    const token = client().token;
    if (!token || pending.size >= 8) return Promise.resolve(null);
    const request = read(id, token).catch(() => null).finally(() => pending.delete(id));
    pending.set(id, request);
    return request;
  };
}

/** Last check at actual REST dispatch, including queued writes and edits from older jobs. */
export function guildRestRequest(client: () => Client): typeof DefaultRestOptions.makeRequest {
  const resolveChannel = channelResolver(client);
  return async (url, init) => {
    if (init.method !== "GET" && platformGuildAccess.needsChannelResolution()) {
      const route = new URL(url).pathname.match(/^\/api(?:\/v\d+)?\/(guilds|channels)\/(\d+)(?:\/|$)/);
      if (route) {
        const [, resource, id] = route;
        const channel = resource === "channels" ? client().channels.cache.get(id) : null;
        const destination: Destination | null = resource === "guilds" ? { dm: false, guildId: id }
          : channel?.isDMBased() ? { dm: true }
          : channel && "guildId" in channel && channel.guildId ? { dm: false, guildId: channel.guildId }
          : await resolveChannel(id);
        if (!destination || (!destination.dm && !platformGuildAccess.allows(destination.guildId))) {
          throw new Error("Guild delivery unavailable");
        }
      }
    }
    return DefaultRestOptions.makeRequest(url, init);
  };
}

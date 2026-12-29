/**
 * Purpose: whether Dusk can actually do its jobs in one server, from the bot's real permissions and channel
 * access, with a plain fix for each job it cannot. Anything that cannot be read is reported as not working.
 */
import { PermissionFlagsBits, type Guild } from "discord.js";

export type SetupCheck = { ok: boolean; job: string; fix: string[] };

type Permission = { bit: bigint; name: string };

const VIEW = { bit: PermissionFlagsBits.ViewChannel, name: "View Channel" };
const SEND = { bit: PermissionFlagsBits.SendMessages, name: "Send Messages" };
const EMBED = { bit: PermissionFlagsBits.EmbedLinks, name: "Embed Links" };
const ATTACH = { bit: PermissionFlagsBits.AttachFiles, name: "Attach Files" };
const HISTORY = { bit: PermissionFlagsBits.ReadMessageHistory, name: "Read Message History" };
const THREADS = { bit: PermissionFlagsBits.SendMessagesInThreads, name: "Send Messages in Threads" };

/** The install permissions, grouped by what Dusk uses them for. */
const SERVER_JOBS: Array<{ job: string; needs: Permission[] }> = [
  { job: "Post messages and reports", needs: [VIEW, SEND, EMBED] },
  { job: "Attach exports and images", needs: [ATTACH] },
  { job: "Update its own posts", needs: [HISTORY] },
  { job: "Post in threads", needs: [THREADS] },
];

const bold = (needs: Permission[]) => needs.map((need) => `**${need.name}**`).join(", ");

async function botMember(guild: Guild) {
  return guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
}

/** One channel Dusk was asked to post in. */
export async function checkChannelPosting(guild: Guild, channelId: string): Promise<SetupCheck> {
  const job = `Post in <#${channelId}>`;
  const [me, channel] = await Promise.all([botMember(guild), guild.channels.fetch(channelId).catch(() => null)]);
  const permissions = me && channel ? channel.permissionsFor(me) : null;
  const missing = [VIEW, SEND, EMBED].filter((need) => !permissions?.has(need.bit));
  if (!missing.length) return { ok: true, job, fix: [] };
  return {
    ok: false,
    job,
    fix: ["Open the channel settings, then Permissions", "Add the **Dusk** role", `Allow ${bold(missing)}`],
  };
}

export async function checkServerPermissions(guild: Guild): Promise<SetupCheck[]> {
  const me = await botMember(guild);
  return SERVER_JOBS.map(({ job, needs }) => {
    const missing = needs.filter((need) => !me?.permissions.has(need.bit));
    return {
      ok: missing.length === 0,
      job,
      fix: missing.length ? ["Open Server Settings, then Roles, then **Dusk**", `Turn on ${bold(missing)}`] : [],
    };
  });
}

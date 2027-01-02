import {
  Client,
  DiscordAPIError,
  GatewayIntentBits,
  type APIEmbed,
  type ChatInputCommandInteraction,
  type TextChannel,
} from "discord.js";
import { packDiscordEmbeds } from "../src/helper/discordMessagePacker";

const COMMAND_NAME = "message-limit-probe";
const SENTINEL = "DUSK_LIMIT_PROBE_END";
const ALLOWED_MENTIONS = { parse: [] as [] };

type ProbeResult = { name: string; accepted: boolean; units: string };

function requiredEnvironment(name: string): string {
  const value = String(process.env[name] ?? "").trim();
  if (!value) throw new Error(`missing_required_environment:${name}`);
  return value;
}

function exactText(length: number): string {
  return `${"x".repeat(Math.max(0, length - SENTINEL.length))}${SENTINEL}`;
}

function resultCategory(error: unknown): string {
  if (error instanceof DiscordAPIError) return `discord_api_rejected:${error.status}:${error.code}`;
  const errorName = error instanceof Error ? error.constructor.name : typeof error;
  if (/ValidationError|CombinedPropertyError|ExpectedConstraintError/i.test(errorName)) {
    return "discord_js_client_validation";
  }
  return `client_or_transport_error:${errorName}`;
}

function printResult(result: ProbeResult): void {
  console.log(`[discord-limit-probe] case=${result.name} result=${result.accepted ? "accepted" : "rejected"} detail=${result.units}`);
}

async function attempt(
  name: string,
  send: () => Promise<{ content?: string | null; embeds?: Array<{ description?: string | null; fields?: Array<{ value?: string }> }> }>,
  sentinelPath: "content" | "description" | "field",
): Promise<void> {
  try {
    const message = await send();
    const visible = sentinelPath === "content"
      ? String(message.content ?? "").endsWith(SENTINEL)
      : sentinelPath === "description"
        ? (message.embeds ?? []).some((embed) => String(embed.description ?? "").endsWith(SENTINEL))
        : (message.embeds ?? []).some((embed) => (embed.fields ?? []).some((field) => String(field.value ?? "").endsWith(SENTINEL)));
    printResult({ name, accepted: visible, units: visible ? "sentinel_readback=visible" : "sentinel_readback=missing" });
  } catch (error) {
    printResult({ name, accepted: false, units: resultCategory(error) });
  }
}

function metadataEmbed(total: number): APIEmbed[] {
  const content = exactText(total - 256 - 256 - 256 - 256 - 1024);
  return [{
    title: "t".repeat(256),
    description: content,
    author: { name: "a".repeat(256) },
    footer: { text: "f".repeat(1024) },
    fields: [{ name: "n".repeat(256), value: "v".repeat(256) }],
  }];
}

async function runInteractionProbe(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = requiredEnvironment("DISCORD_TEST_GUILD_ID");
  const channelId = requiredEnvironment("DISCORD_TEST_CHANNEL_ID");
  const authorizedUserId = requiredEnvironment("DISCORD_TEST_PROBE_USER_ID");
  if (interaction.guildId !== guildId || interaction.channelId !== channelId || interaction.user.id !== authorizedUserId) {
    await interaction.reply({ ephemeral: true, content: "Probe refused: use the configured test guild/channel and authorized test user." });
    return;
  }
  const visibility = interaction.options.getString("visibility", true);
  const acknowledgement = interaction.options.getString("ack", true);
  const ephemeral = visibility === "ephemeral";
  const mode = acknowledgement === "defer-edit" ? "defer-edit" : "reply";

  const initialPayload: { content?: string; embeds?: APIEmbed[] } = mode === "defer-edit"
    ? { embeds: [{ description: exactText(4095) }] }
    : { content: exactText(1999) };
  if (mode === "defer-edit") {
    await interaction.deferReply({ ephemeral });
    const message = await interaction.editReply({ ...initialPayload, allowedMentions: ALLOWED_MENTIONS });
    printResult({ name: "initial-deferred-edit", accepted: String(message.embeds?.[0]?.description ?? "").endsWith(SENTINEL), units: `visibility=${visibility};description=4095` });
  } else {
    await interaction.reply({ ...initialPayload, ephemeral, allowedMentions: ALLOWED_MENTIONS });
    const message = await interaction.fetchReply();
    printResult({ name: "initial-reply", accepted: String(message.content ?? "").endsWith(SENTINEL), units: `visibility=${visibility};content=1999` });
  }

  const followup = (payload: { content?: string; embeds?: APIEmbed[] }) =>
    interaction.followUp({ ...payload, ephemeral, allowedMentions: ALLOWED_MENTIONS });
  const channel = await interaction.client.channels.fetch(channelId);
  if (!channel?.isTextBased() || !("send" in channel) || !interaction.guildId || channel.guildId !== guildId) {
    await followup({ content: "Probe stopped: configured test channel was not a guild text channel." });
    return;
  }
  const textChannel = channel as TextChannel;

  await attempt("content-1999", () => followup({ content: exactText(1999) }), "content");
  await attempt("content-2000", () => followup({ content: exactText(2000) }), "content");
  await attempt("content-2001", () => followup({ content: exactText(2001) }), "content");

  for (const length of [4095, 4096, 4097]) {
    await attempt(`description-${length}`, () => followup({ embeds: [{ description: exactText(length) }] }), "description");
  }
  for (const length of [1023, 1024, 1025]) {
    await attempt(`field-${length}`, () => followup({ embeds: [{ fields: [{ name: "field", value: exactText(length) }] }] }), "field");
  }
  for (const total of [5999, 6000, 6001]) {
    await attempt(`aggregate-${total}`, () => followup({ embeds: metadataEmbed(total) }), "description");
  }
  for (const count of [10, 11]) {
    const embeds = Array.from({ length: count }, (_, index): APIEmbed => ({
      title: `Embed ${index + 1}`,
      ...(index === count - 1 ? { description: SENTINEL } : {}),
    }));
    await attempt(`embeds-${count}`, () => followup({ embeds }), "description");
  }
  await attempt("unicode-readback", () => followup({ embeds: [{ description: `é😀👩‍👩‍👧‍👦${SENTINEL}` }] }), "description");

  const continuationEmbeds = Array.from({ length: 11 }, (_, index): APIEmbed => ({
    title: `Continuation ${index + 1}`,
    description: index === 10 ? SENTINEL : `continuation-${index + 1}`,
  }));
  const packed = packDiscordEmbeds(continuationEmbeds);
  if (!packed.ok) {
    await followup({ content: `Continuation packing failed: ${packed.reason}.` });
  } else {
    for (let index = 0; index < packed.messages.length; index += 1) {
      const payload = packed.messages[index]!;
      const sent = await followup({ embeds: payload.embeds });
      const last = index === packed.messages.length - 1;
      const markerVisible = !last || sent.embeds.some((embed) => embed.description === SENTINEL);
      printResult({ name: `positive-continuation-${index + 1}`, accepted: markerVisible, units: `embeds=${payload.embeds.length};sentinel_readback=${markerVisible ? "visible" : "missing"}` });
    }
  }

  await attempt("channel-content-2000", async () => {
    const sent = await textChannel.send({ content: exactText(2000), allowedMentions: ALLOWED_MENTIONS });
    return textChannel.messages.fetch(sent.id);
  }, "content");
  await attempt("channel-description-4096", async () => {
    const sent = await textChannel.send({ embeds: [{ description: exactText(4096) }], allowedMentions: ALLOWED_MENTIONS });
    return textChannel.messages.fetch(sent.id);
  }, "description");
  await followup({ content: "Probe finished. Remove its own messages in the dedicated test channel when readback review is complete." });
}

async function main(): Promise<void> {
  const token = requiredEnvironment("DISCORD_TEST_BOT_TOKEN");
  const applicationId = requiredEnvironment("DISCORD_TEST_APPLICATION_ID");
  const guildId = requiredEnvironment("DISCORD_TEST_GUILD_ID");
  requiredEnvironment("DISCORD_TEST_CHANNEL_ID");
  requiredEnvironment("DISCORD_TEST_PROBE_USER_ID");
  if (process.env.DISCORD_TEST_PROBE_OPT_IN !== "YES_I_APPROVE_TEST_CHANNEL_MESSAGES") {
    throw new Error("explicit_test_channel_opt_in_required: set DISCORD_TEST_PROBE_OPT_IN=YES_I_APPROVE_TEST_CHANNEL_MESSAGES");
  }
  if (process.env.GUILD_ID && process.env.GUILD_ID === guildId) {
    throw new Error("probe_guild_must_not_equal_primary_runtime_guild");
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  await client.login(token);
  await new Promise<void>((resolve) => client.once("ready", () => resolve()));
  if (client.application.id !== applicationId) {
    await client.destroy();
    throw new Error("test_token_application_id_mismatch");
  }

  const command = {
    name: COMMAND_NAME,
    description: "Run opt-in Discord message limit tests in this dedicated test channel",
    options: [
      { type: 3, name: "visibility", description: "Interaction response visibility", required: true, choices: [{ name: "Public", value: "public" }, { name: "Ephemeral", value: "ephemeral" }] },
      { type: 3, name: "ack", description: "Initial interaction acknowledgement path", required: true, choices: [{ name: "Reply", value: "reply" }, { name: "Defer then edit", value: "defer-edit" }] },
    ],
  };

  if (process.argv.includes("--register")) {
    await client.application.commands.create(command, guildId);
    console.log(`[discord-limit-probe] registered guild-scoped command app=${applicationId} guild=${guildId}`);
    await client.destroy();
    return;
  }
  if (process.argv.includes("--unregister")) {
    const commands = await client.application.commands.fetch({ guildId });
    const probe = commands.find((candidate) => candidate.name === COMMAND_NAME);
    if (probe) await client.application.commands.delete(probe.id, guildId);
    console.log(`[discord-limit-probe] unregistered guild-scoped command app=${applicationId} guild=${guildId}`);
    await client.destroy();
    return;
  }

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== COMMAND_NAME) return;
    try {
      await runInteractionProbe(interaction);
    } catch (error) {
      console.error(`[discord-limit-probe] run_failed reason=${resultCategory(error)}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ ephemeral: true, content: "Probe failed. Check sanitized local output." }).catch(() => undefined);
      }
    }
  });
  console.log(`[discord-limit-probe] listening app=${applicationId} guild=${guildId}; run /${COMMAND_NAME} visibility:<public|ephemeral> ack:<reply|defer-edit>`);
}

main().catch((error) => {
  console.error(`[discord-limit-probe] startup_failed reason=${resultCategory(error)}`);
  process.exitCode = 1;
});

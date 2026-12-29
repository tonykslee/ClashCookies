/**
 * Purpose: `/developer`, the private hub for developer API access. One command shows each person only what
 * they may do: developers manage their own applications, a server's Administrators allow or stop its data,
 * and the platform owner reviews. The service checks every change again.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { Command } from "../Command";
import { dozzleLog } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { isActivePollingMode } from "../services/PollingModeService";
import { duskApiApplicationsEnabled } from "../services/api/DuskApiServer";
import { isCurrentAdditionalGuildCommandAllowed } from "../services/AdditionalGuildCommandRegistration";
import { ApiAccessError, ApiApplicationService, type ApiApplicationDetail } from "../services/apiAccess/ApiApplicationService";
import { API_SCOPES, isApiScope, plainText as clean, splitList } from "../services/apiAccess/apiScopes";

const PREFIX = "developer:";
const REVIEW_PREFIX = "developer-review:";
const PANEL_TIMEOUT_MS = 10 * 60 * 1000;
const CLOSED = "Developer API access is not open yet.";

type ViewName = "mine" | "server" | "waiting" | "APPROVED" | "SUSPENDED" | "all";
type Draft = {
  /** Set when asking for more access; unset for a new application. */
  applicationId: string | null;
  name: string; contact: string; purpose: string; type: string; scopes: string[]; guildIds: string[];
};
type Confirm = { action: string; question: string; credentialId?: string };
type State = {
  view: ViewName;
  appId: string | null;
  draft: Draft | null;
  confirm: Confirm | null;
  approveScopes: string[] | null;
  /** Credentials on screen, so a resume cannot cover one swapped in afterwards. */
  seenCredentials: string[];
  /** The request revision the reviewer is looking at. */
  shown: { requestId: string; revision: number } | null;
  notice: string | null;
};
type Context = {
  client: Client;
  userId: string;
  guild: any;
  service: ApiApplicationService;
  state: State;
  isAdmin: boolean;
};

const livePanels = new Set<string>();

/** A control from a panel this process no longer serves. */
export function isDeadDeveloperControl(customId: string): boolean {
  return customId.startsWith(PREFIX) && !livePanels.has(customId.split(":").slice(0, 2).join(":"));
}

export function isDeveloperReviewButton(customId: string): boolean {
  return customId.startsWith(REVIEW_PREFIX);
}

const isOpen = (): boolean => duskApiApplicationsEnabled(process.env) && isActivePollingMode();
const stamp = (at: Date): string => `<t:${Math.floor(at.getTime() / 1000)}:R>`;
const text = (content: string): TextDisplayBuilder => new TextDisplayBuilder().setContent(content.slice(0, 1500));
const row = (...components: any[]): ActionRowBuilder<any> => new ActionRowBuilder<any>().addComponents(...components);
const button = (id: string, label: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const scopeLabel = (scope: string): string => (isApiScope(scope) ? API_SCOPES[scope].label : scope);
const notice = (content: string) => ({
  flags: MessageFlags.IsComponentsV2 as const,
  components: [new ContainerBuilder().addTextDisplayComponents(text(content))],
});

async function isFreshAdministrator(interaction: { guild: any; user: { id: string } }): Promise<boolean> {
  if (!interaction.guild) return false;
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
  return Boolean(member?.permissions.has(PermissionFlagsBits.Administrator)) || interaction.guild.ownerId === interaction.user.id;
}

async function sendPrivate(client: Client, userId: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const user = await client.users.fetch(userId);
    await user.send({ ...payload, allowedMentions: { parse: [] } });
  } catch (error) {
    dozzleLog.warn(`[developer] event=private_message_failed error=${formatError(error)}`);
  }
}

/**
 * A server's name is shown only once it has consented, or to the platform owner: anyone can type an ID.
 * The list is capped so the panel stays within Discord's text limit.
 */
function serverList(context: Context, guildIds: readonly string[], named: boolean): string {
  const shown = guildIds.slice(0, 5).map((guildId) => {
    const name = named ? context.client.guilds?.cache.get(guildId)?.name : undefined;
    return name ? `${clean(name, 60)} (${guildId})` : guildId;
  });
  if (guildIds.length > shown.length) shown.push(`and ${guildIds.length - shown.length} more`);
  return shown.join(", ");
}

function viewOptions(context: Context): Array<{ value: ViewName; label: string }> {
  const options: Array<{ value: ViewName; label: string }> = [{ value: "mine", label: "My applications" }];
  if (context.isAdmin) options.push({ value: "server", label: "Applications using this server" });
  if (context.service.isPlatformOwner(context.userId)) {
    options.push(
      { value: "waiting", label: "Waiting for review" },
      { value: "APPROVED", label: "Approved applications" },
      { value: "SUSPENDED", label: "Suspended applications" },
      { value: "all", label: "All applications" },
    );
  }
  return options;
}

async function listEntries(context: Context) {
  const { service, state, userId, guild } = context;
  if (state.view === "mine") return service.listOwned(userId);
  if (state.view === "server") return (await service.listForGuild(guild.id)).map((entry) => entry.application);
  return service.listForReview(userId, state.view);
}

function usageLines(detail: ApiApplicationDetail): string {
  const total = detail.usage.reduce((sum, entry) => sum + entry.count, 0);
  if (!total) return "**Usage, 7 days:** none";
  const failed = detail.usage.filter((entry) => entry.status >= 400).sort((a, b) => b.count - a.count);
  const errors = failed.slice(0, 4).map((entry) => `${entry.operation} ${entry.status} ×${entry.count}`).join(", ");
  return `**Usage, 7 days:** ${total} requests, ${failed.reduce((sum, entry) => sum + entry.count, 0)} refused or failed` +
    (errors ? `\n**Errors:** ${errors}` : "");
}

function credentialLines(detail: ApiApplicationDetail): string {
  if (!detail.credentials.length) return "**Credential:** none";
  return detail.credentials.map((credential) => {
    const what = credential.kind === "SERVICE_KEY"
      ? `Key ${credential.publicId}`
      : `Google identity · client ${credential.googleClientId} · account ${credential.googleSubject}`;
    const expiry = credential.expiresAt ? ` · expires ${stamp(credential.expiresAt)}` : "";
    const used = credential.lastUsedAt ? ` · used ${stamp(credential.lastUsedAt)} (request ${credential.lastRequestId})` : " · never used";
    return `**Credential:** ${what}${expiry}${used}`;
  }).join("\n");
}

function detailBlocks(context: Context, detail: ApiApplicationDetail, reviewing: boolean): string[] {
  const { application, request } = detail;
  const open = request && (request.status === "PENDING" || request.status === "NEEDS_INFO") ? request : null;
  const blocks = [
    `### ${clean(application.name, 60)}\n${application.status} · ${application.type === "APPS_SCRIPT" ? "Apps Script" : "Backend service"}` +
      (reviewing ? ` · developer <@${application.ownerDiscordId}>\n**Contact:** ${clean(application.contact ?? "removed", 120)}` : "") +
      `\n**Declared purpose (not verified):** ${clean(application.purpose, 300)}`,
    `**Approved scopes:** ${detail.scopes.map(scopeLabel).join(", ") || "none"}\n` +
      `**Servers that allow it:** ${serverList(context, detail.guildIds, true) || "none"}`,
  ];
  if (open) {
    blocks.push(
      `**${open.status === "NEEDS_INFO" ? "Question for the developer" : "Request waiting"}**\n` +
      `Scopes: ${splitList(open.scopes).map(scopeLabel).join(", ")}\n` +
      (open.guildIds ? `Servers: ${serverList(context, splitList(open.guildIds), context.service.isPlatformOwner(context.userId))}\n` : "") +
      (open.note ? `${open.status === "NEEDS_INFO" ? "Question" : "Answer"}: ${clean(open.note, 300)}` : ""),
    );
  } else if (request?.status === "REJECTED" && request.note) {
    blocks.push(`**Rejected:** ${clean(request.note, 500)}`);
  }
  blocks.push(`${credentialLines(detail)}\n${usageLines(detail)}`);
  if (reviewing && detail.events.length) {
    blocks.push(`**Audit**\n${detail.events.slice(0, 5).map((event) => `${stamp(event.createdAt)} ${event.action} by <@${event.actorId}>`).join("\n")}`);
  }
  return blocks;
}

function developerRows(detail: ApiApplicationDetail, id: (action: string) => string): Array<ActionRowBuilder<any>> {
  const { application, request, credentials } = detail;
  const buttons: ButtonBuilder[] = [];
  if (request?.status === "NEEDS_INFO") buttons.push(button(id("answer"), "Answer", ButtonStyle.Primary));
  if (application.status === "APPROVED" && application.type === "BACKEND") {
    buttons.push(button(id("ask-key"), credentials.length ? "Replace key" : "Create key", ButtonStyle.Primary));
    if (credentials.length) buttons.push(button(id("ask-key-now"), "Replace and cut off old", ButtonStyle.Danger));
  }
  if (application.type === "APPS_SCRIPT" && ["PENDING", "APPROVED", "SUSPENDED"].includes(application.status)) {
    buttons.push(button(id("identity"), "Set Google identity"));
  }
  if (application.status === "APPROVED" && request?.status !== "PENDING" && request?.status !== "NEEDS_INFO") {
    buttons.push(button(id("more"), "Ask for more access"));
  }
  if (request?.status === "PENDING" || request?.status === "NEEDS_INFO") buttons.push(button(id("ask-withdraw"), "Withdraw request"));
  const rows: Array<ActionRowBuilder<any>> = [];
  for (let start = 0; start < buttons.length; start += 5) rows.push(row(...buttons.slice(start, start + 5)));
  if (credentials.length) rows.push(revokeSelect(detail, id));
  return rows;
}

function revokeSelect(detail: ApiApplicationDetail, id: (action: string) => string): ActionRowBuilder<any> {
  return row(new StringSelectMenuBuilder()
    .setCustomId(id("revoke-credential"))
    .setPlaceholder("Revoke a credential")
    .addOptions(detail.credentials.map((credential) => ({
      label: credential.kind === "SERVICE_KEY" ? `Revoke key ${credential.publicId}` : "Revoke Google identity",
      value: credential.id,
    }))));
}

function reviewRows(context: Context, detail: ApiApplicationDetail, id: (action: string) => string): Array<ActionRowBuilder<any>> {
  const { application, request } = detail;
  const rows: Array<ActionRowBuilder<any>> = [];
  if (request?.status === "PENDING" || request?.status === "NEEDS_INFO") {
    const requested = splitList(request.scopes);
    const chosen = context.state.approveScopes ?? requested;
    rows.push(row(new StringSelectMenuBuilder()
      .setCustomId(id("scopes"))
      .setPlaceholder("Scopes to approve")
      .setMinValues(1)
      .setMaxValues(requested.length)
      .addOptions(requested.map((scope) => ({ label: scopeLabel(scope), value: scope, default: chosen.includes(scope) })))));
    rows.push(row(
      button(id("ask-approve"), `Approve ${chosen.length} of ${requested.length}`, ButtonStyle.Success),
      button(id("question"), "Ask a question"),
      button(id("reject"), "Reject", ButtonStyle.Danger),
    ));
  }
  const actions: ButtonBuilder[] = [];
  if (application.status === "APPROVED") actions.push(button(id("ask-suspend"), "Suspend"));
  if (application.status === "SUSPENDED") actions.push(button(id("ask-resume"), "Resume", ButtonStyle.Success));
  if (["APPROVED", "SUSPENDED"].includes(application.status)) {
    if (detail.credentials.length) actions.push(button(id("ask-require-key"), "Require new key"));
    actions.push(button(id("ask-revoke"), "Revoke", ButtonStyle.Danger));
  }
  if (actions.length) rows.push(row(...actions));
  return rows;
}

function draftView(context: Context, draft: Draft, id: (action: string) => string) {
  const container = new ContainerBuilder().setAccentColor(0x7560ad);
  container.addTextDisplayComponents(text(
    draft.applicationId
      ? `## Ask for more access\n${clean(draft.name, 60)}`
      : `## New application\n**${clean(draft.name, 60)}** · ${clean(draft.contact, 120)}\n${clean(draft.purpose, 500)}`,
  ));
  if (!draft.applicationId) {
    container.addActionRowComponents(row(new StringSelectMenuBuilder().setCustomId(id("type")).setPlaceholder("How does it run?").addOptions(
      { label: "Backend service", value: "BACKEND", description: "Uses a service key kept on your server", default: draft.type === "BACKEND" },
      { label: "Google Apps Script", value: "APPS_SCRIPT", description: "Uses the script's Google identity; no key", default: draft.type === "APPS_SCRIPT" },
    )));
  }
  container.addActionRowComponents(row(new StringSelectMenuBuilder()
    .setCustomId(id("draft-scopes"))
    .setPlaceholder("Which data?")
    .setMinValues(1)
    .setMaxValues(Object.keys(API_SCOPES).length)
    .addOptions(Object.entries(API_SCOPES).map(([value, scope]) => ({
      label: scope.label, value, description: value, default: draft.scopes.includes(value),
    })))));
  container.addTextDisplayComponents(text(
    `**Servers:** ${serverList(context, draft.guildIds, false) || "none"}\n` +
    "Server data also needs each server's Administrator to allow it. Only the war archive is served to applications today.",
  ));
  container.addActionRowComponents(row(
    button(id("servers"), "Set server IDs"),
    button(id("submit"), "Submit for review", ButtonStyle.Success),
    button(id("discard"), "Cancel"),
  ));
  if (context.state.notice) container.addTextDisplayComponents(text(context.state.notice));
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container] };
}

async function buildHub(context: Context, id: (action: string) => string) {
  const { state, userId, service } = context;
  if (state.draft) return draftView(context, state.draft, id);
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(text("## Dusk developer access\nPrivate to you. API guide: <https://api.duskhq.xyz/docs>"));
  const views = viewOptions(context);
  if (views.length > 1) {
    container.addActionRowComponents(row(new StringSelectMenuBuilder().setCustomId(id("view"))
      .addOptions(views.map((view) => ({ ...view, default: view.value === state.view })))));
  }
  const entries = await listEntries(context);
  if (entries.length) {
    container.addActionRowComponents(row(new StringSelectMenuBuilder()
      .setCustomId(id("app"))
      .setPlaceholder("Choose an application")
      .addOptions(entries.map((entry) => ({
        label: clean(entry.name, 90) || entry.id, value: entry.id, description: entry.status, default: entry.id === state.appId,
      })))));
  } else {
    container.addTextDisplayComponents(text("Nothing here."));
  }
  state.shown = null;
  if (state.view === "server") {
    const entry = (await service.listForGuild(context.guild.id)).find((candidate) => candidate.application.id === state.appId);
    if (entry) {
      container.addSeparatorComponents(new SeparatorBuilder());
      container.addTextDisplayComponents(text(
        `### ${clean(entry.application.name, 60)}\n**Declared purpose (not verified):** ${clean(entry.application.purpose, 500)}\n` +
        `**Asks for this server's:** ${entry.scopes.map(scopeLabel).join(", ")}\n` +
        `**Right now:** ${entry.allowed ? "allowed" : "not allowed"}`,
      ));
      container.addActionRowComponents(row(entry.allowed
        ? button(id("ask-server-stop"), "Stop access", ButtonStyle.Danger)
        : button(id("ask-server-allow"), "Allow", ButtonStyle.Success)));
    }
  } else if (state.appId) {
    const detail = await service.detail(userId, state.appId);
    if (detail) {
      const reviewing = state.view !== "mine";
      state.seenCredentials = detail.credentials.map((credential) => credential.id);
      if (detail.request) state.shown = { requestId: detail.request.id, revision: detail.request.revision };
      container.addSeparatorComponents(new SeparatorBuilder());
      for (const block of detailBlocks(context, detail, reviewing)) container.addTextDisplayComponents(text(block));
      if (!state.confirm) {
        for (const actions of reviewing ? reviewRows(context, detail, id) : developerRows(detail, id)) {
          container.addActionRowComponents(actions);
        }
      }
    }
  }
  if (state.confirm) {
    container.addTextDisplayComponents(text(`**${state.confirm.question}**`));
    container.addActionRowComponents(row(
      button(id("confirm"), "Yes, do it", ButtonStyle.Danger),
      button(id("back"), "Back"),
    ));
  } else if (state.view === "mine") {
    container.addActionRowComponents(row(button(id("register"), "Register an application", ButtonStyle.Primary)));
  }
  if (state.notice) container.addTextDisplayComponents(text(state.notice));
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container] };
}

const QUESTIONS: Record<string, string> = {
  "key": "Make a new key? Older keys stop working in 24 hours. The new key is shown only once.",
  "key-now": "Make a new key and stop every older key immediately?",
  "withdraw": "Withdraw this request?",
  "approve": "Approve the chosen scopes?",
  "suspend": "Suspend this application? Its next request is refused.",
  "resume": "Resume this application?",
  "require-key": "Require a new credential? The current one stops in 24 hours.",
  "revoke": "Revoke this application for good? Its credentials stop working immediately.",
  "revoke-credential": "Revoke this credential now?",
  "server-allow": "Allow this application to read this server's data?",
  "server-stop": "Stop this application reading this server's data?",
};

async function announceRequest(context: Context, applicationId: string, name: string): Promise<void> {
  const owner = process.env.DUSK_PLATFORM_OWNER_ID;
  if (!owner) return;
  await sendPrivate(context.client, owner, {
    content: `API access request from "${clean(name, 60)}" is waiting for review.`,
    components: [row(button(`${REVIEW_PREFIX}${applicationId}`, "Review", ButtonStyle.Primary))],
  });
}

/** Apply one confirmed action. Returns what to tell the person; a new key is returned separately. */
async function apply(context: Context, confirm: Confirm): Promise<{ message: string; secret?: string }> {
  const { service, state, userId } = context;
  const appId = state.appId!;
  const action = confirm.action;
  if (action === "key" || action === "key-now") {
    const made = await service.createServiceKey(userId, appId, { cutOldNow: action === "key-now" });
    return { message: `Key ${made.publicId} created.`, secret: `Copy this key now. It is not shown again.\n\`\`\`\n${made.key}\n\`\`\`` };
  }
  if (action === "withdraw") return service.withdraw(userId, appId).then(() => ({ message: "Request withdrawn." }));
  if (action === "revoke-credential") {
    await service.revokeCredential(userId, appId, confirm.credentialId!);
    return { message: "Credential revoked." };
  }
  if (action === "server-allow" || action === "server-stop") {
    if (state.view !== "server" || !context.isAdmin) throw new ApiAccessError("Only this server's Administrator can do that.");
    await service.setGuildAccess(userId, context.guild.id, appId, action === "server-allow");
    return { message: action === "server-allow" ? "Allowed." : "Stopped. Its next request cannot read this server." };
  }
  if (action === "approve") {
    if (!state.shown) throw new ApiAccessError("Open the application again.");
    const detail = await service.detail(userId, appId);
    const scopes = state.approveScopes ?? splitList(detail?.request?.scopes ?? "");
    const decided = await service.decide(userId, state.shown.requestId, state.shown.revision, { kind: "approve", scopes });
    await sendPrivate(context.client, decided.ownerDiscordId, {
      content: `Your API application "${clean(decided.name, 60)}" was approved for: ${scopes.map(scopeLabel).join(", ")}. Open /developer.`,
    });
    return { message: "Approved. The developer has been told." };
  }
  const application = action === "require-key"
    ? await service.requireNewCredential(userId, appId)
    : await service.setStatus(userId, appId, action as "suspend" | "resume" | "revoke", state.seenCredentials);
  await sendPrivate(context.client, application.ownerDiscordId, {
    content: `Your API application "${clean(application.name, 60)}": ${
      action === "require-key" ? "replace its credential within 24 hours" : `it was ${action === "resume" ? "resumed" : action === "suspend" ? "suspended" : "revoked"}`
    }. Open /developer.`,
  });
  return { message: "Done." };
}

/** Run the hub on an interaction that has already been deferred privately. */
async function runHub(
  client: Client,
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  initial: Partial<State>,
  service: ApiApplicationService,
): Promise<void> {
  const context: Context = {
    client, service, userId: interaction.user.id, guild: interaction.guild,
    isAdmin: await isFreshAdministrator(interaction),
    state: { view: "mine", appId: null, draft: null, confirm: null, approveScopes: null, shown: null, seenCredentials: [], notice: null, ...initial },
  };
  const { state } = context;
  const panel = `${PREFIX}${interaction.id}`;
  const expiresAt = Date.now() + PANEL_TIMEOUT_MS;
  /** Bumped on every render, so a replayed or superseded control is refused. */
  let revision = 0;
  let busy = false;
  let active = true;

  const render = async () => {
    revision += 1;
    const id = (action: string) => `${panel}:${revision}:${action}`;
    let view;
    try {
      view = await buildHub(context, id);
    } catch (error) {
      if (!(error instanceof ApiAccessError)) dozzleLog.warn(`[developer] event=render_failed error=${formatError(error)}`);
      view = notice("That information is temporarily unavailable. Run `/developer` again.");
    }
    if (active) await interaction.editReply({ ...view, allowedMentions: { parse: [] } });
  };

  const tell = (component: any, content: string) =>
    component.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } });
  const failure = (error: unknown): string => {
    if (error instanceof ApiAccessError) return error.message;
    dozzleLog.warn(`[developer] event=action_failed error=${formatError(error)}`);
    return "Dusk could not complete that. Reopen `/developer` and check before trying again.";
  };

  /** A form must be the first response; nothing is kept unless the panel is still as it was. */
  const askForm = async (
    component: any,
    title: string,
    fields: Array<{ id: string; label: string; max: number; long?: boolean; value?: string; optional?: boolean }>,
    use: (values: Record<string, string>) => Promise<string | null>,
  ) => {
    const opened = revision;
    const customId = `${panel}:${opened}:form`;
    await component.showModal(new ModalBuilder().setCustomId(customId).setTitle(title).addComponents(...fields.map((field) => {
      const input = new TextInputBuilder().setCustomId(field.id).setLabel(field.label).setMaxLength(field.max)
        .setStyle(field.long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(!field.optional);
      if (field.value) input.setValue(field.value);
      return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
    })));
    const submitted = await component.awaitModalSubmit({
      time: Math.max(1, Math.min(5 * 60_000, expiresAt - Date.now())),
      filter: (modal: any) => modal.customId === customId && modal.user.id === interaction.user.id,
    }).catch(() => null);
    if (!submitted) return;
    await submitted.deferUpdate();
    if (!active || busy || revision !== opened) {
      return void (await tell(submitted, "The panel changed while this form was open. Nothing was recorded."));
    }
    busy = true;
    try {
      state.notice = await use(Object.fromEntries(fields.map((field) => [field.id, String(submitted.fields.getTextInputValue(field.id))])));
      await render();
    } catch (error) {
      await tell(submitted, failure(error));
    } finally {
      busy = false;
    }
  };

  /** Controls that open a form. Returns false when the action is not one of them. */
  const openForm = async (component: any, action: string): Promise<boolean> => {
    const appId = state.appId;
    if (action === "register") {
      await askForm(component, "New application", [
        { id: "name", label: "Application name", max: 60 },
        { id: "contact", label: "How can you be contacted?", max: 120 },
        { id: "purpose", label: "What will it do with the data?", max: 500, long: true },
      ], async (values) => {
        state.draft = { applicationId: null, name: values.name, contact: values.contact, purpose: values.purpose, type: "", scopes: [], guildIds: [] };
        return null;
      });
    } else if (action === "servers" && state.draft) {
      const draft = state.draft;
      await askForm(component, "Servers", [
        { id: "ids", label: "Discord server IDs, one per line", max: 400, long: true, optional: true, value: draft.guildIds.join("\n") },
      ], async (values) => {
        draft.guildIds = values.ids.split(/[\s,]+/).filter(Boolean);
        return null;
      });
    } else if (action === "identity" && appId) {
      await askForm(component, "Google identity", [
        { id: "client", label: "Script's OAuth client ID", max: 120 },
        { id: "subject", label: "Google account ID (digits)", max: 40 },
      ], async (values) => {
        const result = await service.setGoogleIdentity(context.userId, appId, values.client, values.subject);
        if (!result.needsReview) return "Google identity saved.";
        const detail = await service.detail(context.userId, appId);
        await announceRequest(context, appId, detail?.application.name ?? "");
        return "Saved. Access is paused until the new identity is reviewed.";
      });
    } else if (action === "answer" && appId) {
      await askForm(component, "Answer the question", [{ id: "text", label: "Your answer", max: 500, long: true }], async (values) => {
        await service.answer(context.userId, appId, values.text);
        const detail = await service.detail(context.userId, appId);
        await announceRequest(context, appId, detail?.application.name ?? "");
        return "Answer sent.";
      });
    } else if ((action === "question" || action === "reject") && state.shown) {
      const shown = state.shown;
      const rejecting = action === "reject";
      await askForm(component, rejecting ? "Reject request" : "Ask the developer", [
        { id: "text", label: rejecting ? "Reason (the developer sees it)" : "Question", max: 500, long: true },
      ], async (values) => {
        const decided = await service.decide(context.userId, shown.requestId, shown.revision,
          rejecting ? { kind: "reject", reason: values.text } : { kind: "ask", question: values.text });
        await sendPrivate(context.client, decided.ownerDiscordId, {
          content: `Your API application "${clean(decided.name, 60)}" ${rejecting ? "was not approved" : "has a question"}. Open /developer.`,
        });
        return rejecting ? "Rejected." : "Question sent.";
      });
    } else {
      return false;
    }
    return true;
  };

  livePanels.add(panel);
  await render();
  const message = await interaction.fetchReply();
  if (!("createMessageComponentCollector" in message)) return;
  const collector = message.createMessageComponentCollector({
    time: PANEL_TIMEOUT_MS, filter: (component: any) => component.customId.startsWith(`${panel}:`),
  });

  collector.on("collect", async (component: any) => {
    try {
      // The server can lose the command while a panel is open; the dispatcher answers that press.
      if (interaction.guildId && !isCurrentAdditionalGuildCommandAllowed(interaction.guildId, "developer")) return;
      if (component.user.id !== interaction.user.id) {
        await component.reply({ content: "This panel belongs to someone else.", ephemeral: true });
        return;
      }
      const [, , issued, action] = String(component.customId).split(":");
      if (action === "form") return;
      if (Number(issued) !== revision || busy) {
        await component.reply({ content: busy ? "Still working on the last action." : "That control is out of date.", ephemeral: true });
        return;
      }
      // A form can be dismissed without any event, so opening one never holds the panel busy.
      if (await openForm(component, action)) return;
      busy = true;
      let secret: string | undefined;
      try {
        await component.deferUpdate();
        state.notice = null;
        context.isAdmin = await isFreshAdministrator(component);
        if (state.view === "server" && !context.isAdmin) Object.assign(state, { view: "mine", appId: null, confirm: null });
        const value: string = component.values?.[0] ?? "";
        const draft = state.draft;
        if (action === "view") {
          const view = viewOptions(context).find((candidate) => candidate.value === value);
          if (view) Object.assign(state, { view: view.value, appId: null, confirm: null, approveScopes: null });
        } else if (action === "app") {
          Object.assign(state, { appId: value, confirm: null, approveScopes: null });
        } else if (action === "scopes") {
          state.approveScopes = [...component.values];
        } else if (action === "type" && draft) {
          draft.type = value;
        } else if (action === "draft-scopes" && draft) {
          draft.scopes = [...component.values];
        } else if (action === "discard") {
          state.draft = null;
        } else if (action === "submit" && draft) {
          if (draft.applicationId) {
            await service.requestMore(context.userId, draft.applicationId, draft);
            await announceRequest(context, draft.applicationId, draft.name);
          } else {
            const { application } = await service.register(context.userId, draft);
            state.appId = application.id;
            await announceRequest(context, application.id, application.name);
          }
          state.draft = null;
          state.notice = draft.type === "APPS_SCRIPT" && !draft.applicationId
            ? "Submitted. Add the script's Google identity now; it cannot be approved without it."
            : "Submitted for review.";
        } else if (action === "more" && state.appId) {
          const detail = await service.detail(context.userId, state.appId);
          if (detail) {
            state.draft = {
              applicationId: state.appId, name: detail.application.name, contact: "", purpose: "",
              type: detail.application.type, scopes: detail.scopes, guildIds: detail.guildIds,
            };
          }
        } else if (action === "back") {
          state.confirm = null;
        } else if (action === "revoke-credential") {
          state.confirm = { action, question: QUESTIONS[action], credentialId: value };
        } else if (action.startsWith("ask-")) {
          const wanted = action.slice(4);
          if (QUESTIONS[wanted]) state.confirm = { action: wanted, question: QUESTIONS[wanted] };
        } else if (action === "confirm" && state.confirm && state.appId) {
          const confirm = state.confirm;
          state.confirm = null;
          const outcome = await apply(context, confirm);
          state.approveScopes = null;
          state.notice = outcome.message;
          secret = outcome.secret;
        }
        await render();
        if (secret) await tell(component, secret);
      } catch (error) {
        state.confirm = null;
        await tell(component, failure(error));
        await render();
      } finally {
        busy = false;
      }
    } catch (error) {
      dozzleLog.warn(`[developer] event=component_failed error=${formatError(error)}`);
    }
  });
  collector.on("end", async () => {
    active = false;
    livePanels.delete(panel);
    await interaction.editReply(notice("This panel expired. Run `/developer` again.")).catch(() => undefined);
  });
}

/** The Review button on the platform owner's private message. */
export async function handleDeveloperReviewButton(
  client: Client,
  interaction: ButtonInteraction,
  service = new ApiApplicationService(),
): Promise<void> {
  if (!isOpen() || !service.isPlatformOwner(interaction.user.id)) {
    await interaction.reply({ content: "Only the platform owner can review applications.", ephemeral: true });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  await runHub(client, interaction, { view: "all", appId: interaction.customId.slice(REVIEW_PREFIX.length) }, service);
}

export async function runDeveloperHub(
  client: Client,
  interaction: ChatInputCommandInteraction,
  service = new ApiApplicationService(),
): Promise<void> {
  if (!isOpen()) {
    await interaction.reply({ content: CLOSED, ephemeral: true });
    return;
  }
  // Acknowledge first: every lookup below can outlast Discord's three-second window.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  await runHub(client, interaction, {}, service);
}

export const Developer: Command = {
  name: "developer",
  description: "Manage developer API applications and server access",
  run: async (client: Client, interaction: ChatInputCommandInteraction) => {
    await runDeveloperHub(client, interaction);
  },
};

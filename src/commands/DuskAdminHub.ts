/**
 * Purpose: `/dusk admin`, the Administrator-only panel for one member's eligibility, wallet, history and audit.
 * Guild settings stay in `/dusk setup`; this panel reads and changes member records through their owners.
 * Every change is chosen first and applied only by Save.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  AttachmentBuilder,
  ContainerBuilder,
  FileBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SeparatorBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from "discord.js";
import { prisma } from "../prisma";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { formatDuskits, getDuskitsEmoji } from "../helper/duskitsDisplay";
import { duskLedgerService, type DuskAuditEntryPage, type DuskLedgerEntryCursor } from "../services/DuskLedgerService";
import {
  DUSK_ELIGIBILITY_RULE_IDS,
  duskEligibilityRuleSetting,
  getDuskGuildEconomyAuthority,
  isDuskEligibilityRuleId,
  type DuskEligibilityRuleId,
  type DuskGuildEconomyConfig,
} from "../services/DuskGuildEconomySettings";
import { reviewDuskMemberEligibility, type DuskMemberEligibilityReview } from "../services/DuskMarketEligibilityService";
import {
  DUSK_EXCEPTION_REASON_MAX,
  listDuskEligibilityExceptionEvents,
  setDuskEligibilityException,
  type DuskEligibilityException,
} from "../services/DuskEligibilityExceptionService";
import {
  buildMutationReference,
  buildSourceEmbed,
  formatMutationError,
  isDuskMutationRuntimeAllowed,
  transactionLabel,
  type DuskAdminMutationDraft,
} from "./DuskAdmin";
import { ELIGIBILITY_RULE_TEXT } from "./DuskSetupPanelV2";

const PREFIX = "dusk-hub:";
const PANEL_TIMEOUT_MS = 10 * 60 * 1000;
const HISTORY_PAGE_SIZE = 6;
const DENIED = "A freshly verified Discord Administrator in this guild is required.";

const SECTIONS = [
  { value: "eligibility", label: "Eligibility", description: "Market requirements and member exceptions" },
  { value: "wallet", label: "Wallet", description: "Balance and Duskit adjustments" },
  { value: "history", label: "History", description: "Duskit transactions" },
  { value: "audit", label: "Audit", description: "Evidence behind a transaction and exception changes" },
] as const;
type Section = (typeof SECTIONS)[number]["value"];

type Member = { id: string; name: string };
type Pending =
  | { kind: "exception"; ruleId: DuskEligibilityRuleId; action: "GRANT" | "REMOVE"; reason: string; requestId: string }
  | { kind: "adjust"; amount: number; reason: string; requestId: string };

type HubState = {
  section: Section;
  member: Member | null;
  ruleId: DuskEligibilityRuleId | null;
  entryId: string | null;
  /** Cursor of each history page already passed; the last one is the page on screen. */
  cursors: Array<DuskLedgerEntryCursor | null>;
  pending: Pending | null;
  notice: string | null;
};

const livePanels = new Set<string>();

/** A control from a panel this process no longer serves, so no collector will answer it. */
export function isDeadDuskHubControl(customId: string): boolean {
  if (!customId.startsWith(PREFIX)) return false;
  return !livePanels.has(customId.split(":").slice(0, 2).join(":"));
}

const clean = (value: string, max: number): string =>
  value.replaceAll("@", "@\u200b").replaceAll(/[`*_~|]/g, "").replaceAll(/\s+/g, " ").trim().slice(0, max);
const stamp = (at: Date): string => `<t:${Math.floor(at.getTime() / 1000)}:f>`;
const ruleLabel = (ruleId: DuskEligibilityRuleId): string => ELIGIBILITY_RULE_TEXT[ruleId].label;
const text = (content: string): TextDisplayBuilder => new TextDisplayBuilder().setContent(content.slice(0, 3000));
const row = (...components: any[]): ActionRowBuilder<any> => new ActionRowBuilder<any>().addComponents(...components);

async function isFreshAdministrator(interaction: { guild: any; user: { id: string } }): Promise<boolean> {
  if (!interaction.guild) return false;
  const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
  return Boolean(member?.permissions.has(PermissionFlagsBits.Administrator));
}

async function fetchMember(guild: any, userId: string | undefined): Promise<Member | null> {
  if (!userId) return null;
  const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
  if (!member || member.id !== userId) return null;
  return { id: member.id, name: member.displayName || member.user?.username || member.id };
}

function ruleStatus(review: DuskMemberEligibilityReview, config: DuskGuildEconomyConfig | null, ruleId: DuskEligibilityRuleId): string {
  if (!duskEligibilityRuleSetting(config, ruleId).enabled) return "Off in setup";
  const blocked = review.remaining.find((blocker) => blocker.ruleIds.includes(ruleId));
  if (review.exceptions.has(ruleId)) {
    return review.actual.some((blocker) => blocker.ruleIds.includes(ruleId)) ? "Excepted (evidence not met)" : "Excepted";
  }
  if (blocked) return blocked.status === "ineligible" ? "Not met" : "Not proven";
  if (!review.audiences || review.remaining.some((blocker) => blocker.ruleIds.length === 0)) return "Not checked";
  return (ruleId.startsWith("fwa-") ? review.audiences.fwa : review.audiences.other) ? "No blocker found" : "Not applicable";
}

const canExcept = (review: DuskMemberEligibilityReview, ruleId: DuskEligibilityRuleId): boolean =>
  !review.exceptions.has(ruleId) && [...review.actual, ...review.remaining].some((blocker) => blocker.ruleIds.includes(ruleId));

function pendingText(pending: Pending, currencyEmoji: string | null): string {
  const change = pending.kind === "adjust"
    ? `${pending.amount > 0 ? "Add" : "Subtract"} ${formatDuskits(Math.abs(pending.amount), currencyEmoji)}`
    : `${pending.action === "GRANT" ? "Add" : "Remove"} exception for ${ruleLabel(pending.ruleId)}`;
  return `**Selected, not saved:** ${change}\n**Reason:** ${clean(pending.reason, DUSK_EXCEPTION_REASON_MAX)}`;
}

type View = { lines: string[]; rows: Array<ActionRowBuilder<any>>; attachment?: { name: string; content: string } };

/** Components V2 caps all text in one message at 4,000 characters; the rest is left for the panel around a record. */
const AUDIT_TEXT_BUDGET = 3_200;

async function eligibilityView(guildId: string, state: HubState, id: (action: string) => string): Promise<View> {
  const [authority, review] = await Promise.all([
    getDuskGuildEconomyAuthority(guildId),
    reviewDuskMemberEligibility({ guildId, discordUserId: state.member!.id }),
  ]);
  const config = authority.source === "database" ? authority.config : null;
  const result = review.verdict.status === "eligible" ? "Eligible" : `Not eligible. ${review.verdict.reason}`;
  const unmet = review.actual.length === 0 ? "All enabled requirements are proven." : review.actual.map((blocker) => blocker.reason).join(" ");
  const safeguards = review.remaining.filter((blocker) => blocker.ruleIds.length === 0).map((blocker) => blocker.reason);
  const lines = [
    `**Market result:** ${clean(result, 400)}\n**Actual compliance (ignoring exceptions):** ${clean(unmet, 600)}` +
      (safeguards.length ? `\n**Safeguard, cannot be excepted:** ${clean(safeguards.join(" "), 300)}` : ""),
    DUSK_ELIGIBILITY_RULE_IDS.map((ruleId) => `**${ruleLabel(ruleId)}:** ${ruleStatus(review, config, ruleId)}`).join("\n"),
  ];
  const selected = state.ruleId;
  const exception: DuskEligibilityException | undefined = selected ? review.exceptions.get(selected) : undefined;
  if (exception) lines.push(`**Exception reason:** ${clean(exception.reason, DUSK_EXCEPTION_REASON_MAX)} · added ${stamp(exception.createdAt)} · no expiry`);
  const rows = [
    row(new StringSelectMenuBuilder()
      .setCustomId(id("rule"))
      .setPlaceholder("Choose a requirement")
      .addOptions(DUSK_ELIGIBILITY_RULE_IDS.map((ruleId) => ({
        label: ruleLabel(ruleId),
        value: ruleId,
        description: ruleStatus(review, config, ruleId),
        default: ruleId === selected,
      })))),
  ];
  if (selected && !state.pending) {
    rows.push(row(exception
      ? new ButtonBuilder().setCustomId(id("remove-exception")).setLabel("Remove exception").setStyle(ButtonStyle.Secondary)
      : new ButtonBuilder().setCustomId(id("add-exception")).setLabel("Add exception").setStyle(ButtonStyle.Primary)
          .setDisabled(!canExcept(review, selected))));
  }
  return { lines, rows };
}

async function walletView(guildId: string, state: HubState, currencyEmoji: string | null, id: (action: string) => string): Promise<View> {
  const [balance, lifetime] = await Promise.all([
    duskLedgerService.getBalanceSummary(guildId, state.member!.id),
    duskLedgerService.getLifetimeEarned(guildId, state.member!.id),
  ]);
  const writable = isDuskMutationRuntimeAllowed();
  return {
    lines: [
      `**Available:** ${formatDuskits(balance.available, currencyEmoji)}\n` +
        (balance.reserved > 0 ? `**Held for a purchase:** ${formatDuskits(balance.reserved, currencyEmoji)}\n` : "") +
        `**Lifetime earned:** ${formatDuskits(lifetime, currencyEmoji)}` +
        (writable ? "" : "\nWallet changes are switched off on this runtime."),
    ],
    rows: state.pending ? [] : [row(new ButtonBuilder().setCustomId(id("adjust")).setLabel("Adjust Duskits").setStyle(ButtonStyle.Primary).setDisabled(!writable))],
  };
}

async function historyPage(guildId: string, state: HubState): Promise<DuskAuditEntryPage> {
  return duskLedgerService.listAuditEntryPage(guildId, state.member!.id, state.cursors.at(-1) ?? null, HISTORY_PAGE_SIZE);
}

function pagingRow(state: HubState, page: DuskAuditEntryPage, id: (action: string) => string): ActionRowBuilder<any> {
  return row(
    new ButtonBuilder().setCustomId(id("newer")).setLabel("Newer").setStyle(ButtonStyle.Secondary).setDisabled(state.cursors.length <= 1),
    new ButtonBuilder().setCustomId(id("older")).setLabel("Older").setStyle(ButtonStyle.Secondary).setDisabled(!page.hasMore || !page.nextCursor),
  );
}

async function historyView(guildId: string, state: HubState, currencyEmoji: string | null, id: (action: string) => string): Promise<View> {
  const page = await historyPage(guildId, state);
  const entries = page.entries.map((entry) =>
    `${stamp(entry.createdAt)} · **${entry.amount > 0 ? "+" : ""}${entry.amount}** ${currencyEmoji ?? "Duskits"} · ${transactionLabel(entry.transactionType)}\n` +
    `${clean(entry.reason, 160)} · \`${entry.id}\``);
  return { lines: [entries.join("\n") || "No transactions recorded."], rows: [pagingRow(state, page, id)] };
}

async function exceptionLog(guildId: string, discordUserId: string): Promise<string> {
  const events = await listDuskEligibilityExceptionEvents(guildId, discordUserId, 5);
  if (events.length === 0) return "**Exception changes:** none recorded.";
  const bindings = await prisma.duskIdentityBinding.findMany({
    where: { identityId: { in: events.map((event) => event.actorIdentityId) } },
    select: { identityId: true, discordUserId: true },
  });
  const actor = (identityId: string) => {
    const found = bindings.find((binding) => binding.identityId === identityId);
    return found ? `<@${found.discordUserId}>` : "a former administrator";
  };
  return `**Latest exception changes**\n${events.map((event) =>
    `${stamp(event.createdAt)} · ${event.action === "GRANT" ? "Added" : "Removed"} ${ruleLabel(event.ruleId)} by ${actor(event.actorIdentityId)}: ${clean(event.reason, 120)}`,
  ).join("\n")}`;
}

async function auditView(guildId: string, state: HubState, currencyEmoji: string | null, id: (action: string) => string): Promise<View> {
  const member = state.member!;
  const [page, log] = await Promise.all([historyPage(guildId, state), exceptionLog(guildId, member.id)]);
  const lines = [log];
  let attachment: View["attachment"];
  if (state.entryId) {
    const detail = await duskLedgerService.getSourceEventAudit(guildId, member.id, state.entryId);
    if (detail) {
      const embed = buildSourceEmbed({ id: member.id, displayName: member.name, username: member.name }, detail).toJSON();
      // Keep the selected transaction's complete source detail together. Each field is
      // rendered as its own bounded component so a long transaction is never cut mid-record.
      const record = (embed.fields ?? []).map((field) => `**${field.name}**\n${field.value}`);
      // A record too long for the panel goes out whole as a file rather than being cut.
      if (log.length + record.join("").length <= AUDIT_TEXT_BUDGET) {
        lines.push(...record);
      } else {
        attachment = { name: "transaction-detail.txt", content: record.join("\n\n") };
        lines.push("This transaction's full detail is too long to show here, so it is attached as a file.");
      }
    } else {
      lines.push("That transaction's source detail is unavailable.");
    }
  }
  const rows: Array<ActionRowBuilder<any>> = [];
  if (page.entries.length) {
    rows.push(row(new StringSelectMenuBuilder()
      .setCustomId(id("entry"))
      .setPlaceholder("Choose a transaction to inspect")
      .addOptions(page.entries.map((entry) => ({
        label: `${transactionLabel(entry.transactionType)} ${entry.amount > 0 ? "+" : ""}${entry.amount}${currencyEmoji ? "" : " Duskits"}`,
        description: clean(entry.reason, 100) || entry.id,
        value: entry.id,
        default: entry.id === state.entryId,
      })))));
  }
  rows.push(pagingRow(state, page, id));
  return { lines, rows, attachment };
}

async function buildHub(input: { guildId: string; guildName: string; state: HubState; currencyEmoji: string | null; id: (action: string) => string }) {
  const { guildId, state, currencyEmoji, id } = input;
  const container = new ContainerBuilder()
    .setAccentColor(0x7560ad)
    .addTextDisplayComponents(text(`## Dusk admin\n${clean(input.guildName, 100)} · private administrator panel`))
    .addActionRowComponents(row(new UserSelectMenuBuilder()
      .setCustomId(id("member"))
      .setPlaceholder("Select a member")
      .setDefaultUsers(state.member ? [state.member.id] : [])));
  if (!state.member) {
    container.addTextDisplayComponents(text(state.notice ?? "Select a member to see their eligibility, wallet, history and audit."));
    return { flags: MessageFlags.IsComponentsV2 as const, components: [container] };
  }
  container.addActionRowComponents(row(new StringSelectMenuBuilder()
    .setCustomId(id("section"))
    .addOptions(SECTIONS.map((section) => ({ ...section, default: section.value === state.section })))));
  const view = state.section === "eligibility" ? await eligibilityView(guildId, state, id)
    : state.section === "wallet" ? await walletView(guildId, state, currencyEmoji, id)
    : state.section === "history" ? await historyView(guildId, state, currencyEmoji, id)
    : await auditView(guildId, state, currencyEmoji, id);
  container.addSeparatorComponents(new SeparatorBuilder());
  container.addTextDisplayComponents(text(`### ${clean(state.member.name, 80)} · ${SECTIONS.find((section) => section.value === state.section)!.label}`));
  for (const line of view.lines) container.addTextDisplayComponents(text(line));
  if (view.attachment) {
    container.addFileComponents(new FileBuilder().setURL(`attachment://${view.attachment.name}`));
  }
  for (const actions of view.rows) container.addActionRowComponents(actions);
  if (state.pending) {
    container.addTextDisplayComponents(text(pendingText(state.pending, currencyEmoji)));
    container.addActionRowComponents(row(
      new ButtonBuilder().setCustomId(id("save")).setLabel("Save").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(id("cancel")).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
    ));
  }
  if (state.notice) container.addTextDisplayComponents(text(state.notice));
  const files = view.attachment
    ? [new AttachmentBuilder(Buffer.from(view.attachment.content, "utf8"), { name: view.attachment.name })]
    : [];
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container], files };
}

const notice = (content: string) => ({
  flags: MessageFlags.IsComponentsV2 as const,
  components: [new ContainerBuilder().addTextDisplayComponents(text(content))],
});

/** Apply the pending change the administrator saved; returns what to tell them. */
async function applyPending(guildId: string, actorId: string, member: Member, pending: Pending, currencyEmoji: string | null): Promise<string> {
  if (pending.kind === "exception") {
    const outcome = await setDuskEligibilityException({
      guildId,
      discordUserId: member.id,
      ruleId: pending.ruleId,
      action: pending.action,
      reason: pending.reason,
      actorDiscordUserId: actorId,
      requestId: pending.requestId,
    });
    if (outcome === "not_enrolled") return "That member has not opened `/duskit` yet, so no exception was recorded.";
    return outcome === "saved" ? "Saved." : "Nothing to change: that is already the current state.";
  }
  if (!isDuskMutationRuntimeAllowed()) return "Wallet changes are switched off on this runtime. Nothing was changed.";
  const draft: DuskAdminMutationDraft = {
    kind: "adjust",
    targetId: member.id,
    target: { id: member.id, displayName: member.name, username: member.name },
    amount: pending.amount,
    reason: pending.reason,
    sourceEventType: "admin-adjust",
    sourceEventId: pending.requestId,
    idempotencyKey: `admin-adjust:${pending.requestId}`,
  };
  try {
    const result = await duskLedgerService.recordCorrection({
      guildId,
      discordUserId: member.id,
      amount: draft.amount,
      reason: draft.reason,
      sourceEventType: draft.sourceEventType,
      sourceEventId: draft.sourceEventId,
      idempotencyKey: draft.idempotencyKey,
      actorDiscordUserId: actorId,
    });
    const reference = "entry" in result ? ` · \`${result.entry.id}\`` : "";
    return `Saved. New balance: ${formatDuskits(result.balance, currencyEmoji)}${reference}`;
  } catch (error) {
    return formatMutationError(error, buildMutationReference(draft));
  }
}

export async function runDuskAdminHub(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild;
  const guildId = interaction.guildId;
  if (!guild || !guildId) {
    await interaction.reply({ content: DENIED, ephemeral: true, allowedMentions: { parse: [] } });
    return;
  }
  // Acknowledge first: every lookup below can outlast Discord's three-second window.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  if (!(await isFreshAdministrator(interaction))) {
    await interaction.editReply(notice(DENIED));
    return;
  }
  const panel = `${PREFIX}${interaction.id}`;
  const currencyEmoji = getDuskitsEmoji(guild);
  const state: HubState = { section: "eligibility", member: null, ruleId: null, entryId: null, cursors: [null], pending: null, notice: null };
  const expiresAt = Date.now() + PANEL_TIMEOUT_MS;
  /** Bumped on every render, so a replayed or superseded control is refused. */
  let revision = 0;
  let busy = false;
  let active = true;

  const render = async () => {
    revision += 1;
    let view;
    try {
      view = await buildHub({ guildId, guildName: guild.name ?? "This guild", state, currencyEmoji, id: (action) => `${panel}:${revision}:${action}` });
    } catch (error) {
      logDozzle("warn", `[dusk] event=admin_hub_render_failed section=${state.section} error=${formatError(error)}`);
      state.pending = null;
      const container = new ContainerBuilder()
        .addTextDisplayComponents(text("That information is temporarily unavailable. Select the member again, or try another section."))
        .addActionRowComponents(row(new UserSelectMenuBuilder().setCustomId(`${panel}:${revision}:member`).setPlaceholder("Select a member")));
      view = { flags: MessageFlags.IsComponentsV2 as const, components: [container] };
    }
    // `attachments: []` drops the file of a record shown before.
    if (active) await interaction.editReply({ ...view, attachments: [], allowedMentions: { parse: [] } });
  };

  const tell = (component: any, content: string) =>
    component.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } });

  /** A form must be the first response; its submission is checked again before anything is kept. */
  const askForm = async (component: any, action: string) => {
    const section = state.section;
    const memberId = state.member!.id;
    const ruleId = state.ruleId;
    const openedRevision = revision;
    const isAdjust = action === "adjust";
    const customId = `${panel}:${openedRevision}:form-${action}`;
    const inputs = [
      ...(isAdjust ? [new TextInputBuilder().setCustomId("amount").setLabel("Duskits to add (negative subtracts)").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(11)] : []),
      new TextInputBuilder().setCustomId("reason").setLabel("Reason (kept in the audit history)").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(DUSK_EXCEPTION_REASON_MAX),
    ];
    await component.showModal(new ModalBuilder()
      .setCustomId(customId)
      .setTitle(isAdjust ? "Adjust Duskits" : action === "add-exception" ? "Add exception" : "Remove exception")
      .addComponents(...inputs.map((input) => new ActionRowBuilder<TextInputBuilder>().addComponents(input))));
    const submitted = await component.awaitModalSubmit({
      time: Math.max(1, Math.min(120_000, expiresAt - Date.now())),
      filter: (modal: any) => modal.customId === customId && modal.user.id === interaction.user.id,
    }).catch(() => null);
    if (!submitted) return;
    await submitted.deferReply({ ephemeral: true });
    const answer = (content: string) => submitted.editReply({ content, allowedMentions: { parse: [] } });
    if (submitted.guildId !== guildId || !(await isFreshAdministrator(submitted))) return void (await answer(DENIED));
    if (!active || busy || revision !== openedRevision || state.member?.id !== memberId || state.section !== section || state.ruleId !== ruleId) {
      return void (await answer("The panel changed while this form was open. Nothing was recorded; open the form again."));
    }
    const reason = String(submitted.fields.getTextInputValue("reason")).trim();
    if (!reason) return void (await answer("A reason is required. Nothing was recorded."));
    if (isAdjust) {
      const raw = String(submitted.fields.getTextInputValue("amount")).trim();
      const amount = Number(raw);
      if (!/^[+-]?\d+$/.test(raw) || amount === 0 || Math.abs(amount) > 2_147_483_647) {
        return void (await answer("Enter a whole number of Duskits, not zero. Nothing was recorded."));
      }
      state.pending = { kind: "adjust", amount, reason, requestId: component.id };
    } else {
      if (!ruleId) return void (await answer("Choose a requirement first. Nothing was recorded."));
      state.pending = { kind: "exception", ruleId, action: action === "add-exception" ? "GRANT" : "REMOVE", reason, requestId: component.id };
    }
    state.notice = null;
    await render();
    await answer("Check the change in the panel, then press Save.");
  };

  livePanels.add(panel);
  await render();
  const message = await interaction.fetchReply();
  if (!("createMessageComponentCollector" in message)) return;
  const collector = message.createMessageComponentCollector({ time: PANEL_TIMEOUT_MS, filter: (component: any) => component.customId.startsWith(`${panel}:`) });

  collector.on("collect", async (component: any) => {
    try {
      if (component.user.id !== interaction.user.id || component.guildId !== guildId) {
        await component.reply({ content: "This panel belongs to another administrator.", ephemeral: true });
        return;
      }
      const [, , issued, action] = String(component.customId).split(":");
      if (Number(issued) !== revision || busy) {
        await component.reply({ content: busy ? "Still working on the last action. Try again in a moment." : "That control is out of date. Use the panel as it is shown now.", ephemeral: true });
        return;
      }
      // A form can be dismissed without any event, so opening one never holds the panel busy.
      if (action === "adjust" || action === "add-exception" || action === "remove-exception") {
        if (state.member) await askForm(component, action);
        return;
      }
      busy = true;
      try {
        await component.deferUpdate();
        if (!(await isFreshAdministrator(component))) return void (await tell(component, DENIED));
        state.notice = null;
        if (action === "member") {
          state.member = await fetchMember(guild, component.values?.[0]);
          if (!state.member) state.notice = "That member could not be verified in this server. No member details were read.";
          Object.assign(state, { ruleId: null, entryId: null, cursors: [null], pending: null });
        } else if (!state.member || !(await fetchMember(guild, state.member.id))) {
          Object.assign(state, { member: null, pending: null, notice: "That member is no longer in this server. Select a member." });
        } else if (action === "section") {
          const section = SECTIONS.find((candidate) => candidate.value === component.values?.[0]);
          if (section) Object.assign(state, { section: section.value, ruleId: null, entryId: null, cursors: [null], pending: null });
        } else if (action === "rule") {
          const ruleId = component.values?.[0] ?? "";
          if (isDuskEligibilityRuleId(ruleId)) Object.assign(state, { ruleId, pending: null });
        } else if (action === "entry") {
          state.entryId = component.values?.[0] ?? null;
        } else if (action === "older") {
          const next = (await historyPage(guildId, state)).nextCursor;
          if (next) state.cursors.push(next);
          state.entryId = null;
        } else if (action === "newer") {
          if (state.cursors.length > 1) state.cursors.pop();
          state.entryId = null;
        } else if (action === "cancel") {
          state.pending = null;
          state.notice = "Cancelled. Nothing was changed.";
        } else if (action === "save" && state.pending) {
          const pending = state.pending;
          state.pending = null;
          state.notice = await applyPending(guildId, component.user.id, state.member, pending, currencyEmoji);
        }
        await render();
      } finally {
        busy = false;
      }
    } catch (error) {
      logDozzle("warn", `[dusk] event=admin_hub_component_failed error=${formatError(error)}`);
      const content = "Dusk could not complete that. Check History before repeating a change, or reopen `/dusk admin`.";
      if (!component.replied && !component.deferred) await component.reply({ content, ephemeral: true }).catch(() => undefined);
      else await tell(component, content).catch(() => undefined);
    }
  });
  collector.on("end", async () => {
    active = false;
    livePanels.delete(panel);
    await interaction.editReply({ ...notice("This admin panel expired. Run `/dusk admin` again."), attachments: [] }).catch(() => undefined);
  });
}

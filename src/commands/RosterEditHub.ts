/**
 * Controls of the `/roster edit` settings panel. A modal submit applies one change through
 * `RosterService.updateRoster`; every control re-reads the roster and re-checks permission.
 */
import { createHash } from "node:crypto";
import type { ButtonInteraction, ChatInputCommandInteraction, Client, ModalSubmitInteraction } from "discord.js";
import { formatError } from "../helper/formatError";
import { CommandPermissionService } from "../services/CommandPermissionService";
import { CwlSeasonError, parseWholeNumber } from "../services/CwlSeasonEdits";
import { isHomeRosterGuild } from "../services/RosterHomeGuild";
import { rosterRoleRefusal } from "../services/RosterGuildScope";
import { syncRosterRolesForRoster } from "../services/RosterPostingService";
import {
  parseRosterDateTimeInTimeZone,
  RosterStaleWriteError,
  rosterService,
  type RosterRecord,
} from "../services/RosterService";
import { normalizeSyncTimeZone } from "../services/syncTimeZone";
import {
  buildHubModal,
  formatWallTime,
  formatWeight,
  HUB_FIELDS,
  HUB_TABS,
  hubCustomId,
  renderClosedHub,
  renderHub,
  renderImportConfirmation,
  type HubField,
  type HubNotice,
  type HubTab,
  type HubView,
} from "./RosterEditHubView";

/** What `/roster` already does, handed in so the panel does not repeat it. */
export type RosterEditHubDeps = {
  refreshPost: (
    interaction: { client: Client; guild?: ButtonInteraction["guild"] },
    rosterId: string,
  ) => Promise<boolean>;
  listClanChoices: (guildId: string) => Promise<Array<{ value: string; name: string }>>;
  /** The refusal `/roster edit` gives for a category or clan change, or null when it is allowed. */
  clanCategoryError: (
    guildId: string,
    roster: RosterRecord,
    category: string | null,
    clanTag: string | null,
  ) => Promise<string | null>;
};

type RosterPatch = Partial<
  Pick<
    RosterRecord,
    | "title"
    | "rosterType"
    | "clanTag"
    | "maxMembers"
    | "maxAccountsPerUser"
    | "allowMultiSignup"
    | "minTownhall"
    | "maxTownhall"
    | "minimumWeight"
    | "maximumWeight"
    | "startsAt"
    | "endsAt"
    | "timezone"
    | "displayTimezone"
    | "visitorSignupOpensAt"
    | "requiredSignupRoleId"
    | "noRoleSignupLimit"
    | "rosterRoleId"
    | "sortBy"
    | "topWarWeightSize"
  >
>;

/** The stored values each row depends on; a change to any of them while its modal is open refuses the save. */
const GUARDS: Record<HubField, Array<keyof RosterPatch>> = {
  name: ["title"],
  category: ["rosterType", "clanTag"],
  clan: ["rosterType", "clanTag"],
  capacity: ["maxMembers", "maxAccountsPerUser", "allowMultiSignup"],
  townhall: ["minTownhall", "maxTownhall"],
  minweight: ["minimumWeight", "maximumWeight"],
  maxweight: ["minimumWeight", "maximumWeight"],
  start: ["startsAt", "endsAt", "timezone"],
  end: ["startsAt", "endsAt", "timezone"],
  timezone: ["timezone", "displayTimezone"],
  displaytz: ["displayTimezone"],
  visitor: ["visitorSignupOpensAt", "timezone"],
  reqrole: ["requiredSignupRoleId", "noRoleSignupLimit"],
  limit: ["noRoleSignupLimit"],
  rosterrole: ["rosterRoleId"],
  sort: ["sortBy"],
  topweight: ["topWarWeightSize"],
};

const permissionService = new CommandPermissionService();
const importing = new Set<string>();

class HubInputError extends Error {}

function fingerprint(roster: RosterRecord, field: HubField): string {
  return createHash("sha256")
    .update(JSON.stringify(GUARDS[field].map((key) => roster[key])))
    .digest("hex")
    .slice(0, 10);
}

function same(left: unknown, right: unknown): boolean {
  return left instanceof Date && right instanceof Date ? left.getTime() === right.getTime() : left === right;
}

async function loadView(guildId: string, userId: string, rosterId: string): Promise<HubView | null> {
  const roster = await rosterService.findGuildRosterById({ guildId, rosterId });
  if (!roster) return null;
  const view = await rosterService.getRosterView(roster.id);
  if (!view) return null;
  return {
    userId,
    roster,
    clanName: view.clanDisplayName ?? null,
    signupCount: view.totalSignupCount,
    canImport: isHomeRosterGuild(guildId),
  };
}

/** Purpose: open the panel; the command reply is already deferred and private. */
export async function openRosterEditHub(interaction: ChatInputCommandInteraction, rosterId: string): Promise<void> {
  const view = await loadView(interaction.guildId!, interaction.user.id, rosterId);
  if (!view) {
    await interaction.editReply("That roster is no longer available.");
    return;
  }
  await interaction.editReply(renderHub(view, "general"));
}

function timezoneFrom(text: string): string {
  const timezone = normalizeSyncTimeZone(text);
  if (!timezone) throw new HubInputError("Unknown timezone. Use a name like America/New_York, UTC or EST.");
  return timezone;
}

/** Purpose: keep the stored instant when the prefilled text is submitted unchanged. */
function dateFrom(text: string, current: Date | null, timeZone: string): Date | null {
  const entered = text.trim();
  if (!entered) return null;
  if (entered === formatWallTime(current, timeZone)) return current;
  const parsed = parseRosterDateTimeInTimeZone(entered, timeZone);
  if (!parsed) throw new HubInputError("Enter the time as YYYY-MM-DD HH:mm, or leave it empty.");
  return parsed;
}

function assertDateOrder(start: Date | null, end: Date | null): void {
  if (start && end && end.getTime() < start.getTime()) throw new HubInputError("The end cannot be before the start.");
}

/** Purpose: turn one submitted modal into the values it asks to store. */
async function readPatch(
  interaction: ModalSubmitInteraction,
  field: HubField,
  roster: RosterRecord,
  deps: RosterEditHubDeps,
): Promise<RosterPatch> {
  const read = (id: string) => interaction.fields.getTextInputValue(id);
  const select = () => interaction.fields.getStringSelectValues("value")[0] ?? null;
  const role = () => interaction.fields.getSelectedRoles("value")?.first()?.id ?? null;
  switch (field) {
    case "name": {
      const title = read("value").replace(/\s+/g, " ").trim();
      if (!title) throw new HubInputError("The name cannot be empty.");
      return { title };
    }
    case "category":
    case "clan": {
      let category: string | null = null;
      let clanTag: string | null = null;
      if (field === "category") category = select();
      else {
        // The clan modal is a select, or a text box when there are too many clans for one.
        const entered = interaction.fields.fields.get("value");
        clanTag = entered && "values" in entered ? select() : read("value").trim().toUpperCase() || null;
      }
      if (field === "clan" && !clanTag) throw new HubInputError("Choose a clan. A linked clan cannot be removed.");
      if ((category && category === roster.rosterType) || (clanTag && clanTag === roster.clanTag)) return {};
      const refusal = await deps.clanCategoryError(roster.guildId, roster, category, clanTag);
      if (refusal) throw new HubInputError(refusal);
      return category ? { rosterType: category } : { clanTag };
    }
    case "capacity":
      return {
        maxMembers: parseWholeNumber(read("maxMembers"), "Max members"),
        maxAccountsPerUser: parseWholeNumber(read("maxAccounts"), "Max accounts per user"),
        allowMultiSignup: select() !== "no",
      };
    case "townhall": {
      const minTownhall = parseWholeNumber(read("min"), "Minimum town hall");
      const maxTownhall = parseWholeNumber(read("max"), "Maximum town hall");
      if (minTownhall !== null && maxTownhall !== null && minTownhall > maxTownhall) {
        throw new HubInputError(`Minimum TH${minTownhall} is above the maximum TH${maxTownhall}.`);
      }
      return { minTownhall, maxTownhall };
    }
    case "minweight":
    case "maxweight": {
      const minimum = field === "minweight";
      const value = parseWholeNumber(read("value"), minimum ? "Minimum war weight" : "Maximum war weight");
      const low = minimum ? value : roster.minimumWeight;
      const high = minimum ? roster.maximumWeight : value;
      if (low !== null && high !== null && low > high) {
        throw new HubInputError(`Minimum ${formatWeight(low)} is above the maximum ${formatWeight(high)}.`);
      }
      return minimum ? { minimumWeight: value } : { maximumWeight: value };
    }
    case "start": {
      const startsAt = dateFrom(read("value"), roster.startsAt, roster.timezone);
      assertDateOrder(startsAt, roster.endsAt);
      return { startsAt };
    }
    case "end": {
      const endsAt = dateFrom(read("value"), roster.endsAt, roster.timezone);
      assertDateOrder(roster.startsAt, endsAt);
      return { endsAt };
    }
    case "timezone": {
      const timezone = timezoneFrom(read("value"));
      return timezone === roster.timezone ? {} : { timezone, displayTimezone: timezone };
    }
    case "displaytz":
      return { displayTimezone: read("value").trim() ? timezoneFrom(read("value")) : null };
    case "visitor":
      return { visitorSignupOpensAt: dateFrom(read("value"), roster.visitorSignupOpensAt, roster.timezone) };
    case "reqrole": {
      const requiredSignupRoleId = role();
      if (requiredSignupRoleId === roster.requiredSignupRoleId) return {};
      return requiredSignupRoleId ? { requiredSignupRoleId, noRoleSignupLimit: 0 } : { requiredSignupRoleId };
    }
    case "limit":
      return { noRoleSignupLimit: parseWholeNumber(read("value"), "No-role signup limit", 0) ?? 0 };
    case "rosterrole":
      return { rosterRoleId: role() };
    case "sort": {
      const sortBy = select();
      return (roster.sortBy ?? "signed_up_at") === sortBy ? {} : { sortBy };
    }
    case "topweight": {
      const selected = select();
      const topWarWeightSize = selected === "off" ? null : Number(selected);
      if (topWarWeightSize !== null && topWarWeightSize !== 15 && topWarWeightSize !== 30) {
        throw new HubInputError("Choose Off, Top 15, or Top 30.");
      }
      return topWarWeightSize === roster.topWarWeightSize ? {} : { topWarWeightSize };
    }
  }
}

/** Purpose: redraw a roster's post and roles the way `/roster edit` does, and say how it went. */
async function applyToDiscord(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  roster: RosterRecord,
  deps: RosterEditHubDeps,
): Promise<{ ok: boolean; text: string }> {
  await syncRosterRolesForRoster(interaction.client, roster.id).catch(() => undefined);
  const refreshed = await deps.refreshPost(interaction, roster.id).catch((error) => {
    console.error(`[roster-hub] stage=refresh_failed rosterId=${roster.id} error=${formatError(error)}`);
    return false;
  });
  if (!roster.postedMessageId) return { ok: true, text: "" };
  return refreshed
    ? { ok: true, text: "Posted roster refreshed." }
    : { ok: false, text: "The posted roster did not refresh; try Refresh on the Display tab." };
}

async function submitChange(
  interaction: ModalSubmitInteraction,
  view: HubView,
  field: HubField,
  openedWith: string,
  deps: RosterEditHubDeps,
): Promise<void> {
  const tab = HUB_FIELDS[field];
  const show = async (notice: HubNotice) => {
    const current = await loadView(view.roster.guildId, view.userId, view.roster.id);
    await interaction.editReply(
      current ? renderHub(current, tab, notice) : renderClosedHub("⛔ **That roster is no longer available.**"),
    );
  };
  const stale: HubNotice = {
    tone: "warning",
    text: "⚠️ **Not saved.** This setting changed while your form was open. The current value is shown.",
  };
  try {
    const patch = await readPatch(interaction, field, view.roster, deps);
    const changed = (Object.keys(patch) as Array<keyof RosterPatch>).filter((key) => !same(patch[key], view.roster[key]));
    if (changed.length === 0) {
      await show({ tone: "saved", text: "Nothing changed." });
      return;
    }
    if (fingerprint(view.roster, field) !== openedWith) {
      await show(stale);
      return;
    }
    const { title, ...values } = patch;
    const updated = await rosterService.updateRoster({
      rosterId: view.roster.id,
      ...values,
      ...(title !== undefined ? { name: title } : {}),
      expected: Object.fromEntries(GUARDS[field].map((key) => [key, view.roster[key]])),
      updatedByDiscordUserId: interaction.user.id,
    });
    if (!updated) {
      await interaction.editReply(renderClosedHub("⛔ **That roster is no longer available.**"));
      return;
    }
    console.log(
      `[roster-hub] stage=saved rosterId=${updated.id} field=${field} userId=${interaction.user.id}`,
    );
    const post = await applyToDiscord(interaction, updated, deps);
    await show({ tone: post.ok ? "saved" : "warning", text: `✅ **Saved.** ${post.text}`.trim() });
  } catch (error) {
    if (error instanceof RosterStaleWriteError) {
      await show(stale);
      return;
    }
    const refusal =
      error instanceof HubInputError ||
      error instanceof CwlSeasonError ||
      (error instanceof Error && error.message.startsWith("Minimum account weight"));
    if (!refusal) console.error(`[roster-hub] stage=save_failed field=${field} error=${formatError(error)}`);
    await show({
      tone: "error",
      text: refusal
        ? `⛔ **Not saved.** ${(error as Error).message}`
        : "⛔ **Couldn’t save.** Try again in a moment.",
    });
  }
}

async function importMembers(
  interaction: ButtonInteraction,
  view: HubView,
  deps: RosterEditHubDeps,
): Promise<void> {
  const rosterId = view.roster.id;
  if (!view.canImport || !view.roster.clanTag || importing.has(rosterId)) return;
  importing.add(rosterId);
  try {
    const updated = await rosterService.updateRoster({
      rosterId,
      importMembers: true,
      updatedByDiscordUserId: interaction.user.id,
    });
    if (!updated) {
      await interaction.editReply(renderClosedHub("⛔ **That roster is no longer available.**"));
      return;
    }
    const post = await applyToDiscord(interaction, updated, deps);
    const after = (await loadView(view.roster.guildId, view.userId, rosterId)) ?? view;
    const added = Math.max(0, after.signupCount - view.signupCount);
    await interaction.editReply(
      renderHub(after, "display", {
        tone: post.ok ? "saved" : "warning",
        text: `✅ **Imported ${added} account(s).** ${post.text}`.trim(),
      }),
    );
  } finally {
    importing.delete(rosterId);
  }
}

/** Purpose: handle every button and modal of the panel. */
export async function handleRosterEditHub(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  deps: RosterEditHubDeps,
): Promise<void> {
  const [, action, userId, rosterId, argument, openedWith] = interaction.customId.split(":");
  const opensModal = action === "edit";
  // A modal must be the first response, so only that control answers without deferring.
  if (!opensModal) await interaction.deferUpdate();
  const refuse = async (message: string) => {
    if (opensModal) await interaction.reply({ content: message, ephemeral: true });
    else await interaction.editReply(renderClosedHub(`⛔ ${message}`));
  };

  try {
    const guildId = interaction.guildId;
    if (!guildId || interaction.user.id !== userId) {
      await interaction.followUp({ content: "Run `/roster edit` to open your own panel.", ephemeral: true });
      return;
    }
    const targets = action === "refresh" ? ["roster:edit", "roster:refresh"] : ["roster:edit"];
    for (const target of targets) {
      if (!(await permissionService.canUseAnyTarget([target], interaction))) {
        await refuse(`You do not have permission to use /${target.replace(":", " ")}. Nothing was changed.`);
        return;
      }
    }
    // The leader role never attaches Discord roles.
    if (
      argument === "rosterrole" &&
      !isHomeRosterGuild(guildId) &&
      !(await permissionService.canUseAnyTarget(["roster:edit"], interaction, { leaderRole: false }))
    ) {
      await refuse("Only an administrator can attach or remove a roster's Discord role. Nothing was changed.");
      return;
    }
    if (argument === "rosterrole" && action === "modal") {
      const roleId = (interaction as ModalSubmitInteraction).fields.getSelectedRoles("value")?.first()?.id;
      const refusal = roleId ? await rosterRoleRefusal(interaction, roleId) : null;
      if (refusal) {
        await refuse(`${refusal} Nothing was changed.`);
        return;
      }
    }
    if (opensModal) {
      // A modal must open within three seconds, so this reads only the roster row.
      const roster = await rosterService.findGuildRosterById({ guildId, rosterId });
      if (!roster) {
        await refuse("That roster is no longer available.");
        return;
      }
      const field = argument as HubField;
      if (!(field in HUB_FIELDS)) return;
      const clans = field === "clan" ? await deps.listClanChoices(guildId) : [];
      const categories = isHomeRosterGuild(guildId) ? ["CWL", "FWA"] : ["CWL"];
      await (interaction as ButtonInteraction).showModal(
        buildHubModal(
          hubCustomId("modal", { userId, roster }, field, fingerprint(roster, field)),
          field,
          roster,
          { clans, categories },
        ),
      );
      return;
    }

    const view = await loadView(guildId, userId, rosterId);
    if (!view) {
      await refuse("That roster is no longer available.");
      return;
    }

    switch (action) {
      case "tab": {
        const tab = (HUB_TABS as readonly string[]).includes(argument) ? (argument as HubTab) : "general";
        await interaction.editReply(renderHub(view, tab));
        return;
      }
      case "modal":
        if (argument in HUB_FIELDS) {
          await submitChange(interaction as ModalSubmitInteraction, view, argument as HubField, openedWith, deps);
        }
        return;
      case "import":
        await interaction.editReply(
          view.canImport && view.roster.clanTag ? renderImportConfirmation(view) : renderHub(view, "display"),
        );
        return;
      case "importok":
        await importMembers(interaction as ButtonInteraction, view, deps);
        return;
      case "refresh": {
        const post = await applyToDiscord(interaction, view.roster, deps);
        await interaction.editReply(
          renderHub(view, "display", { tone: post.ok ? "saved" : "warning", text: post.text }),
        );
        return;
      }
    }
  } catch (error) {
    console.error(`[roster-hub] stage=panel_failed action=${action} error=${formatError(error)}`);
    const content = "Failed to update the roster panel.";
    await (interaction.deferred || interaction.replied
      ? interaction.followUp({ content, ephemeral: true })
      : interaction.reply({ content, ephemeral: true })
    ).catch(() => undefined);
  }
}

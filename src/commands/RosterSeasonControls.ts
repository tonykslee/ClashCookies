/** Custom ids, buttons and rule wording shared by the `/roster season` screens. */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { RosterPreset } from "../services/CwlSeasonPlan";

export const PREFIX = "cwl-season";

export function customId(...parts: Array<string | number>): string {
  return [PREFIX, ...parts].join(":");
}

export function pageButton(
  label: string,
  id: string,
  disabled = false,
  style = ButtonStyle.Secondary,
): ButtonBuilder {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
}

export function buttonRow(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

export function weight(value: number): string {
  return value.toLocaleString("en-US");
}

/** Purpose: one roster's signup rules in plain words. */
export function describeRules(rules: RosterPreset): string {
  const lead = rules.visitorSignupLeadMinutes;
  const parts = [
    rules.maxMembers !== null && `Max ${rules.maxMembers} members`,
    rules.maxAccountsPerUser !== null && `Max ${rules.maxAccountsPerUser} accounts per user`,
    rules.minTownhall !== null && `TH${rules.minTownhall}+`,
    rules.maxTownhall !== null && `up to TH${rules.maxTownhall}`,
    rules.minimumWeight !== null && `Signup weight ${weight(rules.minimumWeight)}+`,
    rules.maximumWeight !== null && `Signup weight up to ${weight(rules.maximumWeight)}`,
    rules.requiredSignupRoleId &&
      `Needs <@&${rules.requiredSignupRoleId}> (${rules.noRoleSignupLimit} without)`,
    rules.rosterRoleId && `Roster role <@&${rules.rosterRoleId}>`,
    !rules.allowMultiSignup && "One account per user",
    rules.importMembers && "Imports current clan members",
    rules.sortBy && `Sorted by ${rules.sortBy.replace(/_/g, " ")}`,
    rules.displayColumns && "Custom columns",
    lead !== null && lead > 0 && `Visitors ${Math.round(lead / 6) / 10}h before close`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "No signup limits";
}

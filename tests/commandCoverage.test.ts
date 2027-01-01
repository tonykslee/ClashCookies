import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Commands } from "../src/Commands";
import {
  Help,
  buildHelpDetailEmbeds,
  getHelpEmbedCharacterCount,
  getHelpDocumentedCommandNames,
  moveHelpDetailPage,
  setHelpSelectedCommand,
} from "../src/commands/Help";
import { hasPermissionTargetForCommand } from "../src/services/CommandPermissionService";

function docsCommandNames(): Set<string> {
  const commandsDocPath = join(process.cwd(), "docs", "commands.md");
  const text = readFileSync(commandsDocPath, "utf8");
  const names = new Set<string>();
  const regex = /\/([a-z0-9-]+)/gi;
  let match: RegExpExecArray | null = regex.exec(text);
  while (match) {
    const name = String(match[1] ?? "").trim().toLowerCase();
    if (name) names.add(name);
    match = regex.exec(text);
  }
  return names;
}

function helpEmbedText(commandName: string): string {
  const command = Commands.find((entry) => entry.name === commandName);
  expect(command).toBeTruthy();
  return buildHelpDetailEmbeds(command!)
    .map((embed) => {
      const json = embed.toJSON() as any;
      return [
        json.title,
        json.description,
        ...(json.fields ?? []).flatMap((field: any) => [field.name, field.value]),
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

describe("command coverage", () => {
  it("keeps owner-only release notes out of public /help autocomplete", async () => {
    const respond = vi.fn();
    await Help.autocomplete!({ options: { getFocused: () => ({ name: "command", value: "release" }) }, respond } as any);
    expect(respond).toHaveBeenCalledWith([]);
  });
  it("explains missing war stats in notification and FWA mail help", () => {
    expect(helpEmbedText("notify")).toContain("War stats show `?`");
    expect(helpEmbedText("fwa")).toContain("War mail stats show `?`");
  });

  it("ensures every registered command has a permissions target", () => {
    const missing = Commands.map((command) => command.name).filter(
      (name) => !hasPermissionTargetForCommand(name)
    );
    expect(missing).toEqual([]);
  });

  it("ensures every registered root command has help docs", () => {
    const documented = new Set(getHelpDocumentedCommandNames());
    const missing = Commands.map((command) => command.name).filter(
      (name) => !documented.has(name)
    );
    expect(missing).toEqual([]);
  });

  it("covers /potion registration, permissions, help, and docs entries", () => {
    const potion = Commands.find((command) => command.name === "potion");
    expect(potion).toBeTruthy();
    expect(hasPermissionTargetForCommand("potion")).toBe(true);
    expect(helpEmbedText("potion")).toContain("/potion type:builder");
    expect(docsCommandNames()).toContain("potion");
  });

  it("covers /weight-lab-link registration, permission, private help and command reference", () => {
    expect(Commands.some((command) => command.name === "weight-lab-link")).toBe(true);
    expect(hasPermissionTargetForCommand("weight-lab-link")).toBe(true);
    expect(helpEmbedText("weight-lab-link")).toContain("one-time nonce inside the private confirmation");
    expect(docsCommandNames()).toContain("weight-lab-link");
  });

  it("keeps every registered root command description within Discord's slash-command limit", () => {
    const invalid = Commands
      .map((command) => ({ name: command.name, description: command.description ?? "" }))
      .filter(({ description }) => description.length < 1 || description.length > 100);

    expect(invalid).toEqual([]);
  });

  it("caps oversized help docs at ten embeds", () => {
    const embeds = buildHelpDetailEmbeds(
      {
        name: "oversized",
        description: "x".repeat(5000),
        options: [],
      },
      {
        summary: "y".repeat(5000),
        details: Array.from({ length: 220 }, (_value, index) =>
          `Detail ${index + 1} ${"d".repeat(260)}`,
        ),
        examples: Array.from({ length: 220 }, (_value, index) =>
          `Example ${index + 1} ${"e".repeat(260)}`,
        ),
      },
    );

    expect(embeds.length).toBeGreaterThan(1);
    expect(embeds).toHaveLength(10);
    expect(embeds.at(-1)?.toJSON().footer?.text?.toLowerCase()).toContain(
      "continued/truncated",
    );
    for (const embed of embeds) {
      const json = embed.toJSON() as any;
      expect(json.description?.length ?? 0).toBeLessThanOrEqual(4096);
      expect(json.fields?.length ?? 0).toBeLessThanOrEqual(25);
      for (const field of json.fields ?? []) {
        expect(field.name.length).toBeLessThanOrEqual(256);
        expect(field.value.length).toBeLessThanOrEqual(1024);
      }
      expect(getHelpEmbedCharacterCount(json)).toBeLessThanOrEqual(4000);
    }
  });

  it("keeps real /fwa help detail pages within the ten-embed limit", () => {
    const fwa = Commands.find((command) => command.name === "fwa");
    expect(fwa).toBeTruthy();

    const embeds = buildHelpDetailEmbeds(fwa!);
    expect(embeds.length).toBeLessThanOrEqual(10);
    expect(embeds[0]?.toJSON().title).toBe("/fwa");

    expect(
      embeds.every(
        (embed) => getHelpEmbedCharacterCount(embed.toJSON() as any) <= 4000,
      ),
    ).toBe(true);
    expect(
      embeds.every((embed) =>
        (embed.toJSON().fields ?? []).every(
          (field: any) => field.name.length <= 256 && field.value.length <= 1024,
        ),
      ),
    ).toBe(true);
    if (embeds.length === 10) {
      expect(embeds.at(-1)?.toJSON().footer?.text?.toLowerCase()).toContain(
        "continued/truncated",
      );
    }
  });

  it("omits the removed standalone /fwa mail send command from FWA help", () => {
    const fwaHelpText = helpEmbedText("fwa");
    expect(fwaHelpText).not.toContain("/fwa mail send");
    expect(fwaHelpText).toContain("command:fwa:mail:send");
    expect(fwaHelpText).toContain("debug details");
  });

  it("documents the standalone /fwa match-checklist command in FWA help detail text", () => {
    const fwaHelpText = helpEmbedText("fwa");
    const normalized = fwaHelpText.toLowerCase();
    expect(fwaHelpText).toContain("/fwa match-checklist");
    expect(fwaHelpText).not.toContain("checklist:true");
    expect(normalized).toContain("default is `type:mail`");
    expect(normalized).toContain("public mail checklist posts include a refresh button");
    expect(normalized).toContain("persistent reaction-driven mail checklist");
    expect(normalized).toContain("type:bases");
    expect(normalized).toContain("reaction-driven bases checklist");
    expect(normalized).toContain("with `refresh`");
    expect(normalized).toContain("private is snapshot-only");
    expect(normalized).toContain("clan:<tag-or-short-name> checked:true|false");
    expect(normalized).toContain("bases reminders go to the clan's configured leader/notify/log channel at 12h, 6h, 3h, and 1h left");
    expect(normalized).toContain("clan:<tag-or-short-name>");
    expect(normalized).toContain("checked:true|false");
    expect(normalized).toContain("can be refreshed to rebuild the current match state");
    expect(normalized).toContain("active sync scheduler posts mail at sync+1m and bases at sync+2m");
    expect(normalized).toContain(
      "new public mail and bases checklist posts are not automatically pinned; historical pins remain unchanged",
    );
    expect(normalized).toContain("separate unpinned `approximate preparation time remaining` message after bases");
    expect(normalized).toContain("earliest identity-checked current-sync fwa preparation end");
    expect(normalized).toContain("timing is unavailable or expired");
    expect(normalized).toContain("snapshot-only");
  });

  it("documents roster manage change group and change roster wording in roster help detail text", () => {
    const rosterHelpText = helpEmbedText("roster");
    const normalized = rosterHelpText.toLowerCase();
    expect(normalized).toContain("change group");
    expect(normalized).toContain("change roster");
    expect(normalized).toContain("target_group");
    expect(normalized).toContain("another roster");
  });

  it("documents the blacklist import command in FWA help detail text", () => {
    const fwaHelpText = helpEmbedText("fwa");
    const normalized = fwaHelpText.toLowerCase();
    expect(fwaHelpText).toContain("/fwa blacklist-import");
    expect(normalized).toContain("bulk-registers known blacklist clans");
    expect(normalized).toContain("admin-only by default");
  });

  it("documents the blacklist sample rebuild command in FWA help detail text", () => {
    const fwaHelpText = helpEmbedText("fwa");
    const normalized = fwaHelpText.toLowerCase();
    expect(fwaHelpText).toContain("/fwa blacklist-samples rebuild");
    expect(normalized).toContain("persisted blacklist matchup samples");
    expect(normalized).toContain("admin-only by default");
  });

  it("documents the blacklist profile rebuild command in FWA help detail text", () => {
    const fwaHelpText = helpEmbedText("fwa");
    const normalized = fwaHelpText.toLowerCase();
    expect(fwaHelpText).toContain("/fwa blacklist-profile rebuild");
    expect(normalized).toContain("blacklist heatmapref profile");
    expect(normalized).toContain("admin-only by default");
  });

  it("documents base-swap log routing in FWA help detail text", () => {
    const fwaHelpText = helpEmbedText("fwa");
    const normalized = fwaHelpText.toLowerCase();
    expect(fwaHelpText).toContain("/fwa base-swap");
    expect(normalized).not.toContain("log-enable");
    expect(normalized).toContain("/bot-logs type:base-swap enable:");
    expect(normalized).toContain("bot-log channel");
    expect(normalized).toContain("custom");
  });

  it("documents ban bot-log routing in the bot-logs help detail text", () => {
    const botLogsHelpText = helpEmbedText("bot-logs");
    const normalized = botLogsHelpText.toLowerCase();
    expect(botLogsHelpText).not.toContain("set-channel");
    expect(normalized).toContain("/bot-logs channel:<channel>");
    expect(botLogsHelpText).toContain("type:maintenance");
    expect(normalized).toContain("maintenance start/end notices");
    expect(botLogsHelpText).toContain("type:sync");
    expect(normalized).toContain("scheduled sync spin status");
    expect(botLogsHelpText).toContain("type:checklist");
    expect(normalized).toContain("scheduled `/fwa match-checklist type:mail`");
    expect(normalized).toContain("type:base-swap");
    expect(normalized).toContain("enable:<clan-log channel|clan-lead channel|bot-log channel|custom|false>");
    expect(normalized).toContain("enable:false");
    expect(botLogsHelpText).toContain("type:ban-log");
    expect(botLogsHelpText).toContain("type:ban-join-alert");
    expect(botLogsHelpText).toContain("type:clan-goals");
    expect(normalized).toContain("enable:<clan-log channel|clan-lead channel|clan-chat channel|bot-log channel|custom|false>");
    expect(normalized).toContain("/bot-logs type:clan-goals enable:clan-chat channel");
    expect(normalized).toContain("configured `/clan configure chat-channel`");
    expect(normalized).toContain("without a configured chat channel are skipped with no fallback");
    expect(botLogsHelpText).toContain("type:sync-retrospective");
    expect(normalized).toContain("does not backfill syncs completed before enablement");
    expect(normalized).toContain("same summary/dropdowns as manual `/sync retrospective`");
    expect(normalized).toContain("defaults to disabled");
    expect(normalized).toContain("`channel` is only used with `enable:custom`");
    expect(normalized).toContain("defaults to clan-lead channel when unset");
  });

  it("documents ban routing in the ban help detail text", () => {
    const banHelpText = helpEmbedText("ban");
    const normalized = banHelpText.toLowerCase();
    expect(normalized).toContain("ban action logs route through `/bot-logs type:ban-log`");
    expect(normalized).toContain("banned-player join alerts route through `/bot-logs type:ban-join-alert`");
    expect(normalized).toContain("clan:<tracked clan>");
  });

  it("documents the split repwork mail wording in repwork help detail text", () => {
    const repworkHelpText = helpEmbedText("repwork");
    const normalized = repworkHelpText.toLowerCase();
    expect(repworkHelpText).toContain("Discord mail checklist activity");
    expect(repworkHelpText).toContain("in-game mail sends");
    expect(normalized).toContain("discord mails count checklist reactions");
    expect(normalized).toContain("in-game mails count successful `/fwa match` mail sends");
  });

  it("documents the /clan root in clan help detail text", () => {
    const clanHelpText = helpEmbedText("clan");
    expect(clanHelpText).toContain("/clan configure");
    expect(clanHelpText.toLowerCase()).toContain("rep assignments");
    expect(clanHelpText).toContain("leader channel");
    expect(clanHelpText).toContain("chat-channel");
    expect(clanHelpText).toContain("lead-role");
    expect(clanHelpText).toContain("rep player tags");
    expect(clanHelpText).toContain("reps:[#2RVGJYLC0,#PYLQ0289]");
    expect(clanHelpText).toContain("reps:#2RVGJYLC0 #PYLQ0289");
    expect(clanHelpText).toContain("reps:[]");
    expect(clanHelpText).toContain("display:minimal|detailed|leaders");
    expect(clanHelpText).toContain("`display:leaders` is DB-first");
    expect(clanHelpText.toLowerCase()).toContain("default `minimal`");
    expect(clanHelpText.toLowerCase()).toContain(
      "if `type` is omitted, `display` is ignored except for `display:leaders`, which combines all three registries",
    );
    expect(clanHelpText).toContain("member-count `Refresh` button");
    expect(clanHelpText).toContain("short league abbreviation");
    expect(clanHelpText).toContain("CWL minimal `Refresh` force-refreshes placement, member counts, and live CWL status");
    expect(clanHelpText).toContain("use the bot application's `unranked` emoji");
    expect(clanHelpText).toContain(
      "detailed FWA shows the persisted channel destinations including `chatChannel`, still shows `leadRole`, and renders configured reps in a single inline code block for direct `/clan configure reps:` copy/paste",
    );
    expect(clanHelpText).toContain("tag:<tracked-clan>");
    expect(clanHelpText).toContain("/clan list tag:#2QG2C08UP");
    expect(clanHelpText).toContain("/clan rep timezone user:111111111111111111 timezone:PST");
    expect(clanHelpText).toContain("/clan rep time clan:#2QG2C08UP visibility:public");
    expect(clanHelpText).toContain("`rep timezone` stores a rep user timezone");
    expect(clanHelpText).toContain("groups rep accounts by linked Discord user");
    expect(clanHelpText).not.toContain("/tracked-clan configure");
  });

  it("documents the /cwl activity contract in cwl help detail text", () => {
    const cwlHelpText = helpEmbedText("cwl");
    const normalized = cwlHelpText.toLowerCase();
    expect(cwlHelpText).toContain("/cwl activity");
    expect(cwlHelpText).toContain("/cwl activity season:2026-08");
    expect(cwlHelpText).toContain("/cwl activity view:both");
    expect(cwlHelpText).toContain("/cwl activity view:fwa-only page:2");
    expect(cwlHelpText).toContain("/cwl activity view:clans");
    expect(normalized).toContain("db-first alliance activity");
    expect(normalized).toContain("persisted historical cwl and fwa data");
    expect(normalized).toContain("post-cwl return");
    expect(normalized).toContain("incomplete coverage is shown as partial or unavailable");
    expect(normalized).toContain("without live api calls");
    expect(cwlHelpText).not.toContain("/cwl baseline status");
    expect(cwlHelpText).not.toContain("/cwl baseline capture");
  });

  it("documents the /sync readiness dashboard in sync help detail text", () => {
    const syncHelpText = helpEmbedText("sync");
    const normalized = syncHelpText.toLowerCase();
    expect(syncHelpText).toContain("/sync readiness");
    expect(syncHelpText).toContain("/sync retrospective");
    expect(normalized).toContain("latest available persisted alliance retrospective");
    expect(normalized).toContain("historical data is unavailable or incomplete rather than zero");
    expect(normalized).toContain("posts the localized announcement and role ping");
    expect(normalized).toContain("battle day readiness and clan claim reactions");
    expect(normalized).not.toContain("2 hours before sync");
    expect(normalized).toContain("refresh:true|false");
    expect(normalized).toContain("visibility:private|public");
    expect(normalized).toContain("shared refresh button");
    expect(syncHelpText).toContain("`Leaders` toggle");
  });

  it("documents clan-lead routing in unlinked help detail text", () => {
    const unlinkedHelpText = helpEmbedText("unlinked");
    expect(unlinkedHelpText).toContain("clan-lead channel");
    expect(unlinkedHelpText).toContain("leader-channel");
    expect(unlinkedHelpText).toContain("/bot-logs type:ban-join-alert");
  });

  it("documents /raids overview source modes in the raids help detail text", () => {
    const raidsHelpText = helpEmbedText("raids");
    expect(raidsHelpText).toContain("type:raids");
    expect(raidsHelpText).toContain("type:fwa");
    expect(raidsHelpText).toContain("type:custom");
    expect(raidsHelpText).not.toContain("type:custom tag:");
    expect(raidsHelpText).toContain("active-weekend medal estimates");
    expect(raidsHelpText).toContain("offensive reward per attack");
    expect(raidsHelpText).toContain("projected to six attacks");
    expect(raidsHelpText).toContain("shown once");
    expect(raidsHelpText).toContain("cleared districts/capital peaks");
    expect(raidsHelpText).toContain("defensiveReward");
    expect(raidsHelpText).toContain("Older");
    expect(raidsHelpText).toContain("previous 7 calendar weekends");
    expect(raidsHelpText).toContain("Defense estimated from the defense log");
    expect(raidsHelpText).toContain("usable district evidence is missing or incomplete");
    expect(raidsHelpText).toContain("true zero estimate");
    expect(raidsHelpText).toContain("/raids roster add");
    expect(raidsHelpText).toContain("/raids roster status");
    expect(raidsHelpText).toContain("already on roster");
  });

  it("registers /compo fill as a subcommand", () => {
    const compo = Commands.find((command) => command.name === "compo");
    expect(compo).toBeTruthy();
    expect(
      (compo?.options ?? []).some((option) => option.name === "fill"),
    ).toBe(true);
  });

  it("registers /find-clan as a documented staff alias for the placement command", () => {
    const alias = Commands.find((command) => command.name === "find-clan");
    expect(alias?.options).toEqual([
      expect.objectContaining({ name: "weight", required: true }),
    ]);
    expect(docsCommandNames()).toContain("find-clan");
    expect(helpEmbedText("find-clan")).toContain("same permission policy");
    expect(hasPermissionTargetForCommand("compo:place")).toBe(true);
  });

  it("registers optional visibility choices on /compo state", () => {
    const compo = Commands.find((command) => command.name === "compo");
    const state = (compo?.options ?? []).find((option) => option.name === "state") as any;
    const visibility = (state?.options ?? []).find((option: any) => option.name === "visibility");
    expect(visibility).toBeTruthy();
    expect(visibility.required).toBe(false);
    expect(visibility.choices).toEqual([
      { name: "private", value: "private" },
      { name: "public", value: "public" },
    ]);
  });

  it("documents /compo fill in the compo help detail text", () => {
    const compoHelpText = helpEmbedText("compo");
    expect(compoHelpText).toContain("/compo fill");
    expect(compoHelpText).toContain("remaining open slots");
  });

  it("documents shared public /compo state refresh behavior", () => {
    const compoHelpText = helpEmbedText("compo");
    expect(compoHelpText).toContain("visibility:private|public");
    expect(compoHelpText).toContain("shared five-minute cooldown");
    expect(compoHelpText).toContain("only the refresh timestamp outside it");
    expect(compoHelpText).toContain("metrics down and all clans in one abbreviated header row");
    expect(compoHelpText).toContain("Resolved Total appears only in Raw Data");
  });

  it("documents the /link list Columns dropdown in the link help detail text", () => {
    const linkHelpText = helpEmbedText("link");
    const normalized = linkHelpText.toLowerCase();
    expect(linkHelpText).toContain("reads persisted current-member rows by default");
    expect(linkHelpText).toContain("Columns dropdown");
    expect(linkHelpText).toContain("choose 1-5 visible fields");
    expect(linkHelpText).toContain("Refresh Data");
    expect(linkHelpText).toContain("Town Hall as a bare number or `?` label inside inline code");
    expect(linkHelpText).toContain("keep the player name visible");
    expect(linkHelpText).toContain("selected columns are preserved across Refresh Data, sort cycling, and tracked-clan switching");
    expect(linkHelpText).toContain("only mode that shows the player tag");
    expect(linkHelpText).toContain("`Player Tag` stays in its own inline-code cell");
    expect(linkHelpText).toContain("while filler rows can show a trailing");
    expect(linkHelpText).toContain("Compo uses persisted ACTUAL: `+N`/`-N` show surplus/deficit, `=` is on target, and `?` is unavailable");
    expect(linkHelpText).not.toContain("over 50 shown as `+×N`/`-×N`");
    expect(linkHelpText).toContain("partial evidence and ACTUAL source age are shown");
    expect(linkHelpText).toContain("marker outside inline code");
    expect(linkHelpText).toContain("Sort controls row order while columns control visible fields");
    expect(linkHelpText).toContain("Available columns are Town Hall, Player Name, Discord Display, Discord Username, Weight, Inactivity, Clan Role, Player Tag, Violations (30d), Tenure, and Compo");
    expect(linkHelpText).toContain("Discord Name -> Weight Desc -> Player Tags -> Player Name -> Clan Role -> Inactivity -> Violations (30d) -> Clan Tenure");
    expect(linkHelpText).toContain("Clan Role");
    expect(linkHelpText).toContain("Inactivity");
    expect(linkHelpText).toContain("Violations (30d)");
    expect(linkHelpText).toContain("same missed-war data as `/inactive wars`");
    expect(linkHelpText).toContain("unless a reliable shared days source is available");
    expect(linkHelpText).toContain("? 2WAR");
    expect(linkHelpText).not.toContain("? 2w");
    expect(normalized).toContain("visibility:public");
    expect(normalized).toContain("shared list in channel");
    expect(linkHelpText).toContain("The `player-tag` input accepts comma-separated, space-separated, or mixed-separated tags with or without #.");
    expect(linkHelpText).toContain("one or more local PlayerLink mappings");
    expect(linkHelpText).toContain("comma-separated, space-separated, or mixed-separated tags with or without #");
    expect(linkHelpText).toContain("reports deleted / not linked / invalid / unauthorized buckets");
    expect(linkHelpText).toContain("/link list clan-tag:2QG2C08UP");
    expect(linkHelpText).toContain("/link delete player-tag:#ABC123 #DEF456");
    expect(linkHelpText).toContain("/link create player-tag:#ABC123 #DEF456");
    expect(normalized).toContain("owner-only");
  });

  it("registers optional visibility choices on /link list", () => {
    const link = Commands.find((command) => command.name === "link");
    expect(link).toBeTruthy();
    const list = (link?.options ?? []).find((option) => option.name === "list") as any;
    expect(list).toBeTruthy();
    const visibility = (list?.options ?? []).find((option: any) => option.name === "visibility");
    expect(visibility).toBeTruthy();
    expect(visibility.required).toBe(false);
    expect(visibility.choices).toEqual([
      { name: "private", value: "private" },
      { name: "public", value: "public" },
    ]);
  });

  it("documents consecutive filtering in the /inactive help detail text", () => {
    const inactiveHelpText = helpEmbedText("inactive");
    expect(inactiveHelpText).toContain("in-clan:false");
    expect(inactiveHelpText).toContain("/inactive days:7 consecutive:true");
    expect(inactiveHelpText).toContain("/inactive wars:3 consecutive:true");
    expect(inactiveHelpText).toContain("toggles between player tags and compact weights");
  });

  it("documents the /clan-health war breakdown and six-day inactivity threshold", () => {
    const clanHealthHelpText = helpEmbedText("clan-health");
    expect(clanHealthHelpText).toContain("latest 30 syncs when omitted; configurable 7 to 180 days when supplied");
    expect(clanHealthHelpText).toContain("currently linked Discord users involved");
    expect(clanHealthHelpText).toContain("Only completed evaluations recorded since violation tracking was enabled are counted");
    expect(clanHealthHelpText).toContain("War History");
    expect(clanHealthHelpText).toContain("View Trends");
    expect(clanHealthHelpText).toContain("sync-boundary readiness history");
    expect(clanHealthHelpText).toContain("latest 10");
    expect(clanHealthHelpText).toContain("FWA win/loss/BL/MM breakdown");
    expect(clanHealthHelpText).toContain("actual ended-war sample count");
    expect(clanHealthHelpText).toContain("BL-inclusive match rate");
    expect(clanHealthHelpText).toContain("Current Composition section");
    expect(clanHealthHelpText).toContain("collapsed TH19, TH18, TH17, TH16, TH15, TH14, and <=TH13 counts");
    expect(clanHealthHelpText).toContain("N/50 member count");
    expect(clanHealthHelpText).toContain("persisted source freshness");
    expect(clanHealthHelpText).toContain("missed both attacks in at least one eligible FWA war within the tracked metrics window");
    expect(clanHealthHelpText).toContain("last-seen inactivity >= 6 days");
  });

  it("documents recruitment countdown reminder settings in the recruitment help detail text", () => {
    const recruitmentHelpText = helpEmbedText("recruitment");
    const normalized = recruitmentHelpText.toLowerCase();
    expect(recruitmentHelpText).toContain("/recruitment countdown settings reminders:false");
    expect(normalized).toContain("reminders:true|false");
    expect(normalized).toContain("muted timers still appear");
  });

  it("documents /compo heatmapref blacklist mode in the compo help detail text", () => {
    const compoHelpText = helpEmbedText("compo");
    expect(compoHelpText).toContain("/compo heatmapref mode:blacklist");
    expect(compoHelpText).toContain("blacklist profile rows");
    expect(compoHelpText).toContain("/fwa blacklist-profile rebuild");
  });

  it("documents /autorole refresh in the autorole help detail text", () => {
    const autoroleHelpText = helpEmbedText("autorole");
    expect(autoroleHelpText).toContain("/autorole refresh");
    expect(autoroleHelpText).not.toContain("/autorole delayed-signup-role");
    expect(autoroleHelpText).toContain("manual refresh");
    expect(autoroleHelpText).toContain("delayed-signup role IDs");
    expect(autoroleHelpText).toContain("nickname_exclude_role");
    expect(autoroleHelpText).toContain("nickname exclusion");
    expect(autoroleHelpText).toContain("non-member-role");
    expect(autoroleHelpText).toContain("non-member-enabled");
    expect(autoroleHelpText).toContain("visitor/non-member role");
    expect(autoroleHelpText).toContain("Legend League");
    expect(autoroleHelpText).toContain("Legend III");
    expect(autoroleHelpText).toContain("P.E.K.K.A League");
  });

  it("documents /roster delayed-signup-role in the roster help detail text", () => {
    const rosterHelpText = helpEmbedText("roster");
    expect(rosterHelpText).toContain("/roster delayed-signup-role add");
    expect(rosterHelpText).toContain("/roster delayed-signup-role clear");
    expect(rosterHelpText).toContain("guild-wide delayed-signup role IDs");
    expect(rosterHelpText).toContain("visitor_signup_open_time");
  });

  it("moves and resets help detail navigation state", () => {
    const commands = [Commands.find((command) => command.name === "help")!, Commands.find((command) => command.name === "fwa")!];
    const state = {
      page: 3,
      selectedCommand: "help",
      detailView: true,
      detailPage: 2,
    };

    moveHelpDetailPage(state, -1, 5);
    expect(state.detailPage).toBe(1);

    moveHelpDetailPage(state, 999, 5);
    expect(state.detailPage).toBe(4);

    setHelpSelectedCommand(state, commands, "fwa");
    expect(state.selectedCommand).toBe("fwa");
    expect(state.detailView).toBe(true);
    expect(state.detailPage).toBe(0);
  });

  it("keeps short help pages to one embed", () => {
    const help = Commands.find((command) => command.name === "help");
    expect(help).toBeTruthy();

    const embeds = buildHelpDetailEmbeds(help!);
    expect(embeds).toHaveLength(1);

    const json = embeds[0]?.toJSON() as any;
    expect(json.fields?.map((field: any) => field.name)).toEqual([
      "What It Does",
      "Syntax",
      "Examples",
      "Access",
    ]);
  });

  it("ensures every registered command is documented in docs/commands.md", () => {
    const readmeNames = docsCommandNames();
    const missing = Commands.map((command) => command.name).filter(
      (name) => !readmeNames.has(name)
    );
    expect(missing).toEqual([]);
  });
});

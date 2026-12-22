import type { LinkListRowViewModel } from "./link/LinkListRender";

export type LinkListExampleFixture = {
  ref: string;
  description: string;
  compoFreshnessLabel: string;
  rows: LinkListRowViewModel[];
};

/** Purpose: keep fixture declarations compact while preserving their stable reference metadata. */
const fixture = (
  ref: string,
  description: string,
  compoFreshnessLabel: string,
  rows: LinkListRowViewModel[],
): LinkListExampleFixture => ({ ref, description, compoFreshnessLabel, rows });

/** Purpose: provide safe, deterministic rows for the three agreed /link list showcase states. */
export const LINK_LIST_EXAMPLE_FIXTURES: readonly LinkListExampleFixture[] = [
  fixture("linklist-01", "Typical Compo indicators", "ACTUAL: complete synthetic snapshot", [
    {
      townHallLabel: "TH17", playerName: "AmberFox", displayValue: null,
      discordDisplayName: "Amber Fox", discordUsername: "amberfox", weightLabel: "165k",
      inactivityLabel: "—", clanRoleLabel: "Leader", playerTag: "#SYNTH001",
      violationsLabel: "0", tenureLabel: "12w", compoLabel: "=", isLinked: true,
      clanRole: "leader",
    },
    {
      townHallLabel: "TH16", playerName: "BirchOwl", displayValue: null,
      discordDisplayName: "Birch Owl", discordUsername: "birchowl", weightLabel: "150k",
      inactivityLabel: "—", clanRoleLabel: "Member", playerTag: "#SYNTH002",
      violationsLabel: "0", tenureLabel: "8w", compoLabel: "+1", isLinked: true,
    },
    {
      townHallLabel: "TH15", playerName: "CloudPine", displayValue: null,
      discordDisplayName: "Cloud Pine", discordUsername: "cloudpine", weightLabel: "135k",
      inactivityLabel: "—", clanRoleLabel: "Member", playerTag: "#SYNTH003",
      violationsLabel: "0", tenureLabel: "4w", compoLabel: "-1", isLinked: true,
    },
  ]),
  fixture("linklist-02", "Mixed surplus and deficit", "ACTUAL: complete synthetic snapshot", [
    {
      townHallLabel: "TH17", playerName: "DawnMaple", displayValue: null,
      discordDisplayName: "Dawn Maple", discordUsername: "dawnmaple", weightLabel: "165k",
      inactivityLabel: "—", clanRoleLabel: "Member", playerTag: "#SYNTH011",
      violationsLabel: "0", tenureLabel: "6w", compoLabel: "+2", isLinked: true,
    },
    {
      townHallLabel: "TH16", playerName: "EchoRiver", displayValue: null,
      discordDisplayName: "Echo River", discordUsername: "echoriver", weightLabel: "150k",
      inactivityLabel: "—", clanRoleLabel: "Member", playerTag: "#SYNTH012",
      violationsLabel: "0", tenureLabel: "5w", compoLabel: "-2", isLinked: true,
    },
  ]),
  fixture("linklist-03", "Missing or partial ACTUAL data", "ACTUAL source unavailable (synthetic partial view)", [
    {
      townHallLabel: "TH17", playerName: "FableStone", displayValue: null,
      discordDisplayName: "Fable Stone", discordUsername: "fablestone", weightLabel: "165k",
      inactivityLabel: "—", clanRoleLabel: "Member", playerTag: "#SYNTH021",
      violationsLabel: "0", tenureLabel: "—", compoLabel: "?", isLinked: true,
    },
    {
      townHallLabel: "TH16", playerName: "GroveLight", displayValue: null,
      discordDisplayName: "Grove Light", discordUsername: "grovelight", weightLabel: "150k",
      inactivityLabel: "—", clanRoleLabel: "Member", playerTag: "#SYNTH022",
      violationsLabel: "0", tenureLabel: "—", compoLabel: "?", isLinked: true,
    },
  ]),
];

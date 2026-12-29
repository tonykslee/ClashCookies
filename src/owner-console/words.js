// What the screens say about the policy, worked out only from what the API reported. No DOM here.

/** A heartbeat older than this means Dusk is not running, or cannot be heard. */
export const FRESH_MS = 90_000;

const DEFAULT_HOME = "Rising Dawn";
/** The server that always gets what is being tested, by the name Dusk recorded when it has. */
export let HOME = DEFAULT_HOME;
export function nameHome(policy) {
  HOME = policy?.servers?.find((server) => server.isPrimary)?.name || DEFAULT_HOME;
}

/** The recorded name of a server, or "". */
export const serverName = (policy, id) => policy.servers?.find((server) => server.id === id)?.name ?? "";

/** What Dusk recorded Discord doing for exactly this version, or "". Servers it has not recorded are not counted. */
export function discordSays(policy, version) {
  const at = (status) => (policy.servers ?? []).filter((s) => s.joined && s.version === version && s.status === status).length;
  const parts = ["updated", "waiting", "failed"].map((status) => [status, at(status)]).filter(([, count]) => count);
  if (!parts.length) return "";
  const servers = (count) => `${count} ${count === 1 ? "server" : "servers"}`;
  return `Discord ${parts.map(([status, count]) => `${status} in ${servers(count)}`).join(", ")}.`;
}

const RULES = {
  all: ["Every server", "On from the moment Dusk joins a server."],
  "farm-war": ["Farm war clans", "For servers with a farm war clan (FWA)."],
  "verified-leader": ["Verified FWA leaders", "For servers where a farm war clan (FWA) leader has proved the account is theirs."],
  personal: ["Personal", "For people who install Dusk on their own account."],
  site: ["Website", "Open to anyone."],
};
export const RULE_ORDER = Object.keys(RULES);
/** Purpose: the group heading for a rule. */
export const ruleName = (rule) => RULES[rule]?.[0] ?? "Other";
/** Purpose: the sentence under a rule heading. */
export const ruleText = (rule) => RULES[rule]?.[1] ?? "";

/** Who a tested feature's saved stage is for. */
export function setFor(feature, stage) {
  if (stage === "off") return "Set to off everywhere.";
  if (stage === "on") return isPersonal(feature) ? "Set for everyone who installed Dusk." : "Set for every server.";
  if (isPersonal(feature)) return "Set for you and your testers.";
  return homeOnly(feature) ? `Set for ${HOME} only.` : `Set for ${HOME} and your test servers.`;
}

/** Purpose: whether a feature is installed by a person rather than a server. */
export const isPersonal = (feature) => feature?.rule === "personal";
/** Code, not the policy, decides where these work while testing: the home server alone. */
const homeOnly = (feature) =>
  feature.ceiling === "primary" || feature.rule === "farm-war" || feature.rule === "verified-leader";

/** Features the owner stages by hand. The rest are on by themselves and can only be turned off and back on. */
export const isTested = (feature) => feature.initialStage !== "on" || feature.stage === "test";

/** The saved stage, or the one the first save would put in force. */
export const stageOf = (feature) => feature.stage ?? feature.initialStage;

/** Purpose: the words for one stage of one feature. */
export function stageLabel(feature, stage) {
  if (stage === "off") return "Off";
  if (stage === "on") return isPersonal(feature) ? "Everyone" : "Every server";
  if (isPersonal(feature)) return "Testers";
  return feature && homeOnly(feature) ? HOME : "Test servers";
}

/** Purpose: whether code forbids this stage. */
export const aboveCeiling = (feature, stage) => stage === "on" && feature.ceiling !== "on";
/** Purpose: why a stage is disabled, or nothing. */
export function ceilingText(feature) {
  if (feature.ceiling === "primary") return `${HOME} only for now`;
  return feature.ceiling === "test" ? "Test servers only for now" : "";
}

/**
 * One of: none (nothing saved), unreported, offline, refused, waiting, applied.
 * `now` must be the server's clock, which wrote the heartbeat.
 */
export function duskState(policy, now) {
  const { runtime } = policy;
  const fresh = runtime.known && now - Date.parse(runtime.heartbeatAt) <= FRESH_MS;
  if (!policy.saved) return "none";
  if (!runtime.known) return "unreported";
  if (!fresh) return "offline";
  if (runtime.refusal) return "refused";
  return runtime.appliedVersion >= policy.version ? "applied" : "waiting";
}

/** What Dusk has done with one saved version: applied, waiting, refused, offline or unreported. */
export function versionState(policy, version, now) {
  const { runtime } = policy;
  if (!runtime.known) return "unreported";
  if (now - Date.parse(runtime.heartbeatAt) > FRESH_MS) return "offline";
  if (runtime.appliedVersion >= version) return "applied";
  return runtime.refusal ? "refused" : "waiting";
}

export const VERSION_SAYS = {
  applied: "Saved. Dusk applied it.",
  waiting: "Saved. Waiting for Dusk.",
  offline: "Saved. Dusk is offline, so this is not confirmed.",
  unreported: "Saved. Dusk hasn't reported yet.",
  refused: "Saved. Dusk has not applied it. See the problem it reports.",
};

export const headline = {
  unreachable: () => ["Can't reach the console", "What you see may be old"],
  none: () => ["Policy not in force", "Nothing saved yet"],
  unreported: (policy) => ["Dusk hasn't reported yet", `Version ${policy.version} is saved`],
  offline: () => ["Dusk is offline", "Saved. Applies when it's back."],
  refused: () => ["Dusk reports a problem", "Open for details"],
  waiting: (policy) => ["Waiting for Dusk", `Version ${policy.version} is saved`],
  applied: (policy) => ["Dusk has your changes", `Version ${policy.version} applied`],
};

/** The runtime's refusal, which names features by id, in plain words. */
export function refusalText(refusal, features) {
  if (!refusal) return "";
  const match = /^version (\d+): (.*)$/.exec(refusal);
  if (!match) return "Dusk reports a problem with the saved policy.";
  const [, version, rest] = match;
  if (rest === "the document is malformed") {
    return `Dusk could not read version ${version}, so it has not applied it.`;
  }
  const name = (id) => features.find((feature) => feature.id === id)?.name ?? id;
  const parts = rest.split("; ").map((part) => {
    const limited = /^(\S+) is above its code limit$/.exec(part);
    if (limited) return `Dusk limits ${name(limited[1])} to testing.`;
    const core = /^(\S+) cannot be turned off$/.exec(part);
    return core ? `Dusk keeps ${name(core[1])} on.` : "Dusk changed part of it.";
  });
  return `In version ${version}: ${parts.join(" ")}`;
}

/** A history row as the change it made, so the same wording serves a new change, a row and its undo. */
export function changeFromRow(row, value = row.after) {
  if (row.kind === "set-stage") return { kind: row.kind, feature: row.target, stage: value };
  if (row.kind === "set-test-server") return { kind: row.kind, guildId: row.target, on: value };
  if (row.kind === "set-auto-hold") return { kind: row.kind, on: value };
  if (row.kind === "set-clan-decision") return { kind: row.kind, ...linkedClan(row.target), value };
  return { kind: row.kind, userId: row.target, on: value };
}

/** A clan decision's target, `server:#tag`, in its parts. */
const linkedClan = (target) => {
  const [guildId, clanTag] = target.split(":");
  return { guildId, clanTag };
};

const DECISIONS = { allow: "Allowed", hold: "Held", auto: "Automatic" };

/** Purpose: the catalog entry for an id, or a stand-in for one code no longer has. */
export const featureOf = (policy, id) =>
  policy.features.find((feature) => feature.id === id) ?? { id, name: id, commands: [], rule: "all", ceiling: "on", initialStage: "on" };

/** Purpose: the words for a before or after value. */
export function valueLabel(policy, row, value) {
  if (row.kind === "set-stage") return stageLabel(featureOf(policy, row.target), value);
  if (row.kind === "set-test-server") return value ? "Test server" : "Not a test server";
  if (row.kind === "set-auto-hold") return value ? "On" : "Off";
  if (row.kind === "set-clan-decision") return DECISIONS[value] ?? String(value);
  return value ? "Tester" : "Not a tester";
}

/** Purpose: one history row as a sentence. */
export function changeTitle(policy, row) {
  let text;
  if (row.kind === "set-test-server") text = `${serverName(policy, row.target) || `Server ${row.target}`} ${row.after ? "made a test server" : "removed from test servers"}`;
  else if (row.kind === "set-tester") text = `Account ${row.target} ${row.after ? "made a tester" : "removed from testers"}`;
  else if (row.kind === "set-auto-hold") text = `Automatic clan holds turned ${row.after ? "on" : "off"}`;
  else if (row.kind === "set-clan-decision") {
    const { guildId, clanTag } = linkedClan(row.target);
    const server = serverName(policy, guildId) || `server ${guildId}`;
    if (row.after === "allow") text = `${clanTag} allowed in ${server}`;
    else if (row.after === "hold") text = `${clanTag} held in ${server}`;
    else text = `${clanTag} in ${server} set back to automatic`;
  } else {
    const feature = featureOf(policy, row.target);
    if (row.after === "off") text = `${feature.name} turned off`;
    else if (row.after === "test") text = `${feature.name} set to ${stageLabel(feature, "test")}`;
    else if (isTested(feature)) text = `${feature.name} released to ${isPersonal(feature) ? "everyone" : "every server"}`;
    else text = `${feature.name} turned back on`;
  }
  return row.undoesVersion ? `Undone: ${text}` : text;
}

/** True when saving `change` would change nothing that is saved, or that the first save would put in force. */
export function changesNothing(policy, change) {
  if (change.kind === "set-stage") return stageOf(featureOf(policy, change.feature)) === change.stage;
  const list = change.kind === "set-test-server" ? policy.testServers : policy.testers;
  return list.includes(change.guildId ?? change.userId) === change.on;
}

/** Purpose: feature names as one list. */
const listed = (features) => features.map((feature) => feature.name).join(", ");

/** What test servers get now. */
const shared = (policy) => policy.features.filter((f) => stageOf(f) === "test" && !homeOnly(f) && !isPersonal(f));

/** Title, button, reason suggestions and plain consequences for one change. */
export function describe(policy, change) {
  if (change.kind === "set-test-server") {
    const gets = shared(policy);
    const name = serverName(policy, change.guildId);
    const server = name || `server ${change.guildId}`;
    return {
      title: change.on ? `Make ${server} a test server?` : `Stop testing in ${server}?`,
      verb: change.on ? "Make test server" : "Stop testing there",
      reasons: change.on ? ["Asked for a pilot", "Testing it"] : ["Test finished", "Problem reported"],
      effects: (change.on
        ? [gets.length ? `It gets what is set to Test servers: ${listed(gets)}.` : "Nothing is set to Test servers right now.", "It also gets anything you test later, until you remove it."]
        : [gets.length ? `It loses what you are testing: ${listed(gets)}.` : "Nothing is set to Test servers right now.", "Released features stay on there."]
      ).concat(name ? [`Server ID ${change.guildId}.`] : []),
    };
  }
  if (change.kind === "set-tester") {
    return {
      title: change.on ? `Make account ${change.userId} a tester?` : `Remove account ${change.userId} from testers?`,
      verb: change.on ? "Make tester" : "Remove tester",
      reasons: change.on ? ["Testing it", "Asked for a pilot"] : ["Test finished", "Problem reported"],
      effects: ["This covers personal commands set to Testers. It changes no server."],
    };
  }
  // No screen makes these yet; an undo from Changes still needs words.
  if (change.kind === "set-auto-hold" || change.kind === "set-clan-decision") {
    return {
      title: "Change clan holds?",
      verb: "Save",
      reasons: ["Made by mistake", "Problem reported"],
      effects: ["A held clan gets no work from Dusk in the servers that hold it. Nothing is deleted."],
    };
  }
  const feature = featureOf(policy, change.feature);
  const { name } = feature;
  const personal = isPersonal(feature);
  if (change.stage === "off") {
    return {
      title: `Turn off ${name} everywhere?`,
      verb: "Turn off everywhere",
      danger: true,
      reasons: ["Problem reported", "Too much load", "Test finished"],
      effects: [personal ? "It stops for everyone." : `It stops in every server, including ${HOME}.`, "Saved data stays."],
    };
  }
  if (change.stage === "test") {
    const fromOn = stageOf(feature) === "on";
    return {
      title: fromOn ? `Move ${name} back to testing?` : `Start testing ${name}?`,
      verb: fromOn ? "Move to testing" : "Start testing",
      reasons: ["Testing it", "Problem reported"],
      effects: [
        personal ? "It works for you and your testers. Anyone else is refused."
          : homeOnly(feature) ? `It works in ${HOME} only.`
          : `It works in ${HOME} and your test servers (${policy.testServers.length || "none"} added).`,
      ],
    };
  }
  const tested = isTested(feature);
  return {
    title: tested ? `Release ${name} to ${personal ? "everyone" : "every server"}?` : `Turn ${name} back on?`,
    verb: tested ? "Release" : "Turn back on",
    reasons: tested ? ["Ready to release", "Testing it"] : ["Problem fixed", "Testing it"],
    effects: [personal ? "It works for everyone who installed Dusk on their account." : "It works in every server, including ones added later."],
  };
}

/** The starting stages the first save puts in force, as lines. */
export function startingStages(policy) {
  const groups = new Map();
  for (const feature of policy.features) {
    if (feature.initialStage === "on") continue;
    const label = stageLabel(feature, feature.initialStage);
    groups.set(label, [...(groups.get(label) ?? []), feature.name]);
  }
  return [...[...groups].map(([label, names]) => `${label}: ${names.join(", ")}.`), "Everything else: on."];
}

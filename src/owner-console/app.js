// The owner console in the browser. Every value from the API reaches the page as text, never as markup.
import {
  HOME, RULE_ORDER, VERSION_SAYS, aboveCeiling, ceilingText, changeFromRow, changeTitle, changesNothing,
  describe, discordSays, duskState, featureOf, nameHome, serverName, headline, isPersonal, isTested, refusalText, ruleName, ruleText, stageLabel,
  setFor, stageOf, startingStages, valueLabel, versionState,
  CHECK_WORDS, SETUP_WORDS, SYNC_WORDS, clanTypeSays, plural, serverDiscordSays, tieCounts, tieSays,
  OLD_FAILURES, personalAnswer, useSays,
} from "/words.js";

const FAST_MS = 5_000;
const SLOW_MS = 30_000;
const DISCORD_ID = /^[1-9]\d{16,19}$/;
const PHONE = window.matchMedia("(max-width: 820px)");

const root = document.getElementById("app");
const live = document.getElementById("live");

const state = {
  screen: "loading", // loading, signin, unreachable, console
  user: null,
  policy: null,
  changes: [],
  nextBefore: null,
  skew: 0, // server clock minus browser clock
  unreachable: false,
  view: "features",
  panel: null, // {type: "feature" | "server", id}, {type: "clan", id: "server:#tag"} or {type: "testers"}
  overview: null, // what the Servers and Clans screens read, only while they are used
  overviewFailed: false,
  personal: null, // what the Personal screen read
  personalFailed: false,
  serverQuery: "",
  clanQuery: "",
  clanFilter: "all",
  statusOpen: false,
  openChange: null,
  input: { server: "", tester: "" },
  inputError: { server: "", tester: "" },
  signInNote: "",
};
let sheet = null;
let drawn = "";

/* ---- DOM ---- */

/** Purpose: build one element; string children become text nodes, never markup. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "class") node.className = value;
    else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (name === "key") node.dataset.key = value;
    else if (["value", "checked", "disabled", "inert"].includes(name)) node[name] = value;
    else node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false && child !== ""));
  return node;
}

const ICONS = {
  cross: "M6 6l12 12M18 6L6 18",
  left: "M15 5l-7 7 7 7",
  features: "M4 20V9a4 4 0 0 1 8 0v11M12 20V9a4 4 0 0 1 8 0v11M2.5 20h19",
  changes: "M12 7v5.5l3.5 2M12 21a9 9 0 1 0-9-9M3 20v-4.5h4.5",
  servers: "M3 20V6h3.5v3H10V6h4v3h3.5V6H21v14zM10 20v-4a2 2 0 0 1 4 0v4",
  clans: "M5 21V4M5 5h13l-3 4 3 4H5",
  personal: "M12 11.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4.5 21a7.5 7.5 0 0 1 15 0",
};
/** Purpose: one line icon, drawn without markup. */
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) {
    svg.setAttribute(key, value);
  }
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}
/** Purpose: the Dusk mark. */
const brandMark = () => h("img", { src: "/mark.svg", alt: "", width: "40", height: "40" });

let toastTimer;
/** Purpose: say a result to screen readers and show it briefly. */
function announce(text) {
  clearTimeout(toastTimer);
  live.textContent = text;
  toastTimer = setTimeout(() => (live.textContent = ""), 8_000);
}

/* ---- requests ---- */

/** Purpose: one same-origin call; status 0 means no answer arrived. */
async function request(path, body) {
  const options = { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(15_000) };
  if (body) Object.assign(options, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const response = await fetch(path, options);
    const date = Date.parse(response.headers.get("date") ?? "");
    if (date) state.skew = date - Date.now();
    const data = response.status === 204 ? {} : await response.json().catch(() => null);
    return { status: response.status, data };
  } catch {
    return { status: 0, data: null };
  }
}
/** Purpose: the server clock, which wrote every heartbeat. */
const serverNow = () => Date.now() + state.skew;

/** Purpose: forget everything read and show the sign-in page. */
function signedOut(note) {
  if (sheet) sheet.dialog.close();
  Object.assign(state, {
    screen: "signin", user: null, policy: null, changes: [], nextBefore: null, view: "features", panel: null,
    statusOpen: false, overview: null, overviewFailed: false, personal: null, personalFailed: false, serverQuery: "", clanQuery: "", clanFilter: "all", signInNote: note,
  });
  render();
}

/** Purpose: New rows are merged in, so pages already loaded stay where they are. */
async function loadHistory(older = false) {
  const answer = await request(older ? `/api/history?limit=50&before=${state.nextBefore}` : "/api/history?limit=50");
  if (answer.status !== 200 || !answer.data) return answer.status;
  const { changes, nextBefore } = answer.data;
  const newestHeld = state.changes[0]?.version ?? 0;
  const oldestNew = changes[changes.length - 1]?.version ?? 0;
  // More arrived than one page holds: start the list again instead of leaving a hole in it.
  const gap = !older && newestHeld > 0 && oldestNew > newestHeld + 1;
  const rows = new Map((gap ? [] : state.changes).map((row) => [row.version, row]));
  for (const row of changes) rows.set(row.version, row);
  if (older || gap || newestHeld === 0) state.nextBefore = nextBefore;
  state.changes = [...rows.values()].sort((a, b) => b.version - a.version);
  return 200;
}

/** The screens that read their own details when they open, by what they read. */
const DETAILS = { servers: "overview", clans: "overview", personal: "personal" };
const DETAIL_PATHS = { overview: "/api/overview", personal: "/api/personal-use" };
const detailReads = {};
/** Purpose: read what the open screen shows beside the policy. The newest read wins. */
async function loadDetails() {
  const name = DETAILS[state.view];
  if (!name) return;
  const read = (detailReads[name] = (detailReads[name] ?? 0) + 1);
  const answer = await request(DETAIL_PATHS[name]);
  if (read !== detailReads[name] || state.screen !== "console") return;
  if (answer.status === 401) {
    if (!sheet) signedOut("Your session ended. Sign in again.");
    return;
  }
  const failed = answer.status !== 200 || !answer.data;
  state[`${name}Failed`] = failed;
  if (!failed) state[name] = answer.data;
  render();
}

let pollTimer;
let polling = null;
/** Purpose: plan the next policy read; none while the page is hidden. */
function schedule() {
  clearTimeout(pollTimer);
  if (state.screen !== "console" || document.hidden) return;
  const at = duskState(state.policy, serverNow());
  const updating = at === "applied" && (state.policy.servers ?? []).some((server) =>
    server.joined && server.status === "waiting" && server.version === state.policy.version);
  const waiting = !state.unreachable && (at === "waiting" || updating);
  pollTimer = setTimeout(refresh, waiting ? FAST_MS : SLOW_MS);
}

/** Purpose: One read at a time. A read already under way is waited for and then repeated, so it is never older than the call. */
async function refresh() {
  while (polling) await polling;
  polling = (async () => {
    const answer = await request("/api/policy");
    if (state.screen !== "console") return;
    if (answer.status === 401) {
      // With a save open, keep it: the typed reason is in it.
      if (!sheet) signedOut("Your session ended. Sign in again.");
      return;
    }
    if (answer.status !== 200 || !answer.data?.features) {
      state.unreachable = true;
      return;
    }
    const moved = answer.data.version !== state.policy?.version || (state.changes[0]?.version ?? 0) < answer.data.version;
    state.policy = answer.data;
    nameHome(state.policy);
    state.unreachable = moved ? (await loadHistory()) !== 200 : false;
    // Not on every poll: only when the policy changed under an open screen that reads its own details.
    if (moved) await loadDetails();
  })();
  await polling;
  polling = null;
  render();
  schedule();
}

/** Purpose: find out who is signed in and draw the first screen. */
async function start() {
  state.screen = "loading";
  render();
  const session = await request("/api/session");
  if (session.status === 401) {
    const failed = new URLSearchParams(location.search).has("error");
    return signedOut(failed ? "That did not sign you in. Only the account that owns Dusk can open this." : "");
  }
  const policy = session.status === 200 ? await request("/api/policy") : session;
  if (policy.status !== 200 || !policy.data?.features) {
    state.screen = "unreachable";
    return render();
  }
  nameHome(policy.data);
  if (location.search) history.replaceState(null, "", location.pathname);
  Object.assign(state, { screen: "console", user: session.data.user, policy: policy.data, unreachable: false });
  state.unreachable = (await loadHistory()) !== 200;
  render();
  schedule();
}

/** Purpose: end this session. */
async function signOut() {
  const answer = await request("/auth/logout", {});
  if (answer.status === 204) signedOut("You are signed out.");
  else announce("Sign out did not work. Try again.");
}

/* ---- saving ---- */

/** Purpose: confirm one change or undo with a reason, and report what happened to it. */
function openSheet(change, { undo } = {}) {
  const { policy } = state;
  if (!undo && changesNothing(policy, change)) {
    announce(policy.saved ? "It is already set that way." : "That is where it starts. Your first save has to change something.");
    return;
  }
  const opener = document.activeElement?.dataset?.key;
  const draft = { change, undo, requestId: crypto.randomUUID(), expectedVersion: policy.version, reason: "", sending: false, unknown: false, stuck: false, ack: false };

  const title = h("h2", { id: "sheet-title" });
  const effects = h("ul", { class: "eff" });
  const notes = h("div", { class: "notes" });
  const chips = h("div", { class: "chips" });
  const reason = h("input", { class: "field", id: "reason", "aria-label": "Reason", maxlength: "250", placeholder: "Or write a reason", autocomplete: "off" });
  const error = h("div", { role: "alert" });
  const save = h("button", { type: "submit", class: "btn" });
  const cancel = h("button", { type: "button", class: "btn quiet", onclick: () => dialog.close() }, "Cancel");
  const why = h("div", { class: "sect" }, h("h3", {}, "Why?"), chips, reason);
  const form = h("form", {
    onsubmit: (event) => {
      event.preventDefault();
      send();
    },
  }, why, error, h("div", { class: "btns" }, save, cancel));
  const dialog = h("dialog", { class: "sheet", "aria-labelledby": "sheet-title" },
    h("button", { type: "button", class: "x", "aria-label": "Close", onclick: () => dialog.close() }, icon("cross")),
    title, effects, notes, form);

  /** Purpose: bring the sheet in line with the draft and the latest policy. */
  const update = () => {
    const text = describe(state.policy, change, change.kind === "set-clan-decision" ? clanName(change) : undefined);
    const nothing = !draft.unknown && !draft.sending && (draft.stuck || (!undo && changesNothing(state.policy, change)));
    title.textContent = undo ? "Undo this change?" : text.title;
    effects.replaceChildren(...(undo
      ? [`${changeTitle(state.policy, undo)}.`, `It goes back to: ${valueLabel(state.policy, undo, undo.before)}.`, "Undo is a new change, so the history keeps both."]
      : text.effects).map((line) => h("li", {}, line)));
    const dusk = duskState(state.policy, serverNow());
    notes.replaceChildren(...[
      !state.policy.saved && h("div", { class: "note first" },
        h("p", {}, h("b", {}, "The policy is not in force yet."), " Saving puts it in force for every feature, at these starting stages, plus this change:"),
        h("ul", {}, startingStages(state.policy).map((line) => h("li", {}, line))),
        h("label", { class: "check" },
          h("input", { type: "checkbox", checked: draft.ack, onchange: (event) => { draft.ack = event.target.checked; enable(); } }),
          "Put the policy in force for every feature")),
      dusk === "offline" && h("p", { class: "note" }, "Dusk is offline. This is saved now and applies when it is back."),
      (dusk === "unreported" || (dusk === "none" && !state.policy.runtime.known)) && h("p", { class: "note" }, "Dusk hasn't reported yet. This is saved now, and takes effect once Dusk reads it."),
    ].filter(Boolean));
    chips.replaceChildren(...(undo ? ["Made by mistake", "Problem reported"] : text.reasons).map((chip) =>
      h("button", {
        type: "button",
        "aria-pressed": String(draft.reason === chip),
        disabled: draft.unknown || draft.sending,
        onclick: () => {
          draft.reason = reason.value = chip;
          for (const other of chips.children) other.setAttribute("aria-pressed", String(other.textContent === chip));
          enable();
        },
      }, chip)));
    reason.disabled = draft.unknown || draft.sending;
    // Nothing left to send: only what happened, and a way out.
    why.hidden = save.hidden = nothing;
    cancel.textContent = nothing ? "Close" : "Cancel";
    if (nothing && !draft.stuck) effects.replaceChildren(h("li", {}, "It is already set that way. There is nothing to save."));
    save.textContent = draft.sending ? "Saving" : draft.unknown ? "Try again" : undo ? "Undo change" : text.verb;
    save.classList.toggle("danger", !!text.danger && !undo);
    enable();
  };
  /** Purpose: allow saving only with a reason, and a yes on the first save. */
  const enable = () => {
    save.disabled = draft.sending || !draft.reason.trim() || (!state.policy.saved && !draft.ack);
  };
  reason.addEventListener("input", () => {
    draft.reason = reason.value;
    for (const chip of chips.children) chip.setAttribute("aria-pressed", String(chip.textContent === reason.value));
    enable();
  });

  /** Purpose: say in the sheet why it is still open. */
  const fail = (message, ...more) => error.replaceChildren(h("div", { class: "note bad" }, h("p", {}, message), more));

  /** `requestId` stays the same until the sheet closes, so a repeat can never apply twice. */
  async function send() {
    if (save.disabled) return;
    draft.sending = true;
    error.replaceChildren();
    update();
    const body = { requestId: draft.requestId, expectedVersion: draft.expectedVersion, reason: draft.reason };
    const { status, data } = undo
      ? await request("/api/policy/undo", { ...body, version: undo.version })
      : await request("/api/policy/changes", { ...body, change });
    draft.sending = false;
    const outcome = data?.outcome;
    const open = sheet?.dialog === dialog;
    const finish = async (message) => {
      if (open) dialog.close();
      // Read first, so the screen already agrees with the message.
      await refresh();
      announce(message);
    };

    if (outcome === "saved") return finish(`Saved as version ${data.version}.`);
    if (outcome === "duplicate") return finish(`It was already saved, as version ${data.original.version}.`);
    if (outcome === "unchanged") return finish("Nothing changed. It was already set that way.");
    if (!open) {
      announce(outcome ? "That change was not saved." : "We don't know if that was saved. Check Changes.");
      return void refresh();
    }
    const earlier = draft.unknown ? " An earlier try may have been saved." : "";
    if (outcome === "signed_out") {
      fail(`Your session ended, so this try was not saved.${earlier} Sign in, then come back here and save.`,
        h("a", { class: "link", href: "/auth/discord/login", target: "_blank", rel: "noopener" }, "Sign in again (new tab)"));
    } else if (outcome === "rate_limited") {
      fail(`Too many saves. Wait 10 minutes, then try again. This try was not saved.${earlier}`);
    } else if (outcome === "conflict") {
      await refresh();
      draft.expectedVersion = state.policy.version;
      // A new intent, made looking at the newer policy.
      draft.requestId = crypto.randomUUID();
      draft.unknown = false;
      draft.ack = false;
      fail(state.unreachable
        ? "Something else changed first, so this was not saved. The latest could not be loaded. Try again shortly."
        : "Something else changed first, so this was not saved. You now see the latest. Save again if you still want it.");
    } else if (outcome === "superseded") {
      draft.stuck = true;
      fail(`Version ${data.version} changed this later, so it cannot be undone. Nothing changed.`);
      await refresh();
    } else if (outcome === "above_ceiling") {
      draft.stuck = true;
      fail(`Dusk's code limits this to ${data.ceiling === "primary" ? HOME : "test servers"} for now. Nothing changed.`);
    } else if (outcome === "invalid" && data.problem !== "content_type") {
      draft.stuck = data.problem !== "reason";
      fail({
        list_full: "That list is full. It holds 50. Remove one first. Nothing changed.",
        stored_policy_unreadable: "The saved policy cannot be read, so nothing changed.",
        request_reused: "This does not match the earlier try. Close this and check Changes.",
        core_feature: "That feature is always on. Nothing changed.",
        reason: "Write a reason of up to 250 characters. Nothing changed.",
      }[data.problem] ?? "That was refused. Nothing changed.");
    } else if (status >= 400 && status < 500 && outcome) {
      fail(`That was refused, so this try was not saved.${earlier} Reload the page and check Changes.`);
    } else {
      draft.unknown = true;
      fail("We don't know if that was saved. Try again: it cannot be saved twice.");
    }
    if (draft.stuck) draft.unknown = false;
    update();
    // The button that was pressed was disabled meanwhile, which drops focus.
    (draft.stuck ? cancel : save).focus();
  }

  // Keep Tab inside the sheet; the browser makes the page behind it unreachable but lets focus leave the document.
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const stops = [...dialog.querySelectorAll("button, input, a[href]")].filter((node) => !node.disabled && node.offsetParent);
    const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
    if (document.activeElement === edge || !dialog.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? stops[stops.length - 1] : stops[0])?.focus();
    }
  });
  dialog.addEventListener("click", (event) => event.target === dialog && !draft.sending && dialog.close());
  dialog.addEventListener("close", () => {
    dialog.remove();
    sheet = null;
    render();
    focusKey(opener);
    if (draft.unknown) void refresh();
  });

  sheet = { dialog, update };
  document.body.append(dialog);
  update();
  dialog.showModal();
}

/* ---- navigation ---- */

/** Purpose: put focus back on a control that was redrawn. */
const focusKey = (key) => key && root.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
let panelOpener = null;
const PANEL_VIEWS = { feature: "features", testers: "features", server: "servers", clan: "clans" };

/** Purpose: show a panel beside its list, or over it on a phone. */
function openPanel(panel) {
  panelOpener = document.activeElement?.dataset?.key ?? panelOpener;
  const view = PANEL_VIEWS[panel.type];
  // Coming from another screen, closing returns to this thing's own row.
  if (view !== state.view) panelOpener = `${panel.type}-${panel.id}`;
  state.panel = panel;
  state.view = view;
  state.statusOpen = false;
  state.inputError = { server: "", tester: "" };
  render();
  if (PHONE.matches) root.querySelector(".rail")?.scrollTo(0, 0);
  focusKey("panel-title");
  void loadDetails();
}
/** Purpose: close the panel and return focus to what opened it. */
function closePanel() {
  state.panel = null;
  render();
  focusKey(panelOpener);
}
/** Purpose: switch screens. */
function go(view) {
  Object.assign(state, { view, panel: null, statusOpen: false });
  render();
  window.scrollTo(0, 0);
  void loadDetails();
}
/** Purpose: open or close the status details. */
function toggleStatus(open = !state.statusOpen) {
  state.statusOpen = open;
  render();
  focusKey(open ? "status-title" : "status");
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || sheet) return;
  if (state.statusOpen) toggleStatus(false);
  else if (state.panel) closePanel();
});
document.addEventListener("visibilitychange", () => {
  if (state.screen !== "console") return;
  if (document.hidden) return clearTimeout(pollTimer);
  void refresh();
  void loadDetails();
});
PHONE.addEventListener("change", () => render());

/* ---- words for times ---- */

/** Purpose: a time of day. */
const time = (value) => new Date(value).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
/** Purpose: Today, Yesterday or a date. */
function day(value) {
  const date = new Date(value);
  const today = new Date(serverNow());
  if (date.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Yesterday";
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}

/* ---- screens ---- */

/** Purpose: the only screen a stranger sees. */
function signInScreen() {
  return h("main", { class: "gatepage" },
    h("div", { class: "in" },
      h("div", { class: "brand" }, brandMark(), h("b", {}, "Dusk")),
      h("h1", {}, "Owner access"),
      state.signInNote ? h("p", { role: "alert" }, state.signInNote) : h("p", {}, "Only the Discord account that owns Dusk can open this."),
      h("a", { class: "btn lit", href: "/auth/discord/login" }, "Continue with Discord")),
    h("div", { class: "big" }),
    h("div", { class: "ground" }));
}

/** Purpose: the top bar and the phone tabs. */
function header(kind) {
  const [title, sub] = headline[kind](state.policy);
  const tab = (view, text, place) =>
    h("button", { type: "button", key: `${place}-${view}`, "aria-current": state.view === view ? "page" : undefined, onclick: () => go(view) },
      place === "tab" && icon(view), h("span", {}, text));
  const tabs = (place) => [["features", "Features"], ["servers", "Servers"], ["clans", "Clans"], ["personal", "Personal"], ["changes", "Changes"]]
    .map(([view, text]) => tab(view, text, place));
  return {
    sky: h("header", { class: "sky" },
      h("div", { class: "sky-in" },
        h("button", { type: "button", class: "brand", "aria-label": "Dusk, go to features", onclick: () => go("features") }, brandMark(), h("b", {}, "Dusk")),
        h("nav", { class: "nav", "aria-label": "Sections" }, tabs("nav")),
        h("button", { type: "button", class: "status", key: "status", "aria-expanded": String(state.statusOpen), onclick: () => toggleStatus() },
          h("span", {}, title, h("small", {}, sub)), h("i", { class: "sun" })))),
    tabs: h("nav", { class: "tabs", "aria-label": "Sections" }, tabs("tab")),
  };
}

/** Purpose: what is saved and what Dusk last reported. */
function statusPopover(kind) {
  if (!state.statusOpen) return null;
  const { policy } = state;
  const { runtime } = policy;
  // Version 0 is behind every report, so this asks only whether the report is recent.
  const applied = !runtime.known ? "Nothing reported yet"
    : versionState(policy, 0, serverNow()) === "offline" ? "Not confirmed, Dusk is offline"
    : runtime.appliedVersion ? `Version ${runtime.appliedVersion}` : "No saved version";
  const rows = [
    ["Saved policy", policy.saved ? `Version ${policy.version}` : "Nothing saved yet"],
    policy.saved && ["Saved", `${day(policy.updatedAt)}, ${time(policy.updatedAt)}`],
    ["Dusk applied", applied],
    ["Dusk last reported", runtime.known ? `${day(runtime.heartbeatAt)}, ${time(runtime.heartbeatAt)}` : "Never"],
  ].filter(Boolean);
  return h("div", { class: "anchor" },
    h("button", { type: "button", class: "veil", tabindex: "-1", "aria-label": "Close", onclick: () => toggleStatus(false) }),
    h("section", { class: "pop", "aria-labelledby": "status-title" },
      h("h2", { id: "status-title", tabindex: "-1", key: "status-title" }, headline[kind](policy)[0]),
      h("dl", { class: "kv" }, rows.map(([key, value]) => h("div", {}, h("dt", {}, key), h("dd", {}, value)))),
      runtime.known && runtime.refusal && h("p", { class: "note bad" }, refusalText(runtime.refusal, policy.features)),
      h("div", { class: "btns spread" },
        h("span", { class: "soft small" }, `Signed in as ${state.user.name}`),
        h("button", { type: "button", class: "link", onclick: signOut }, "Sign out"))));
}

/** The stage buttons of one feature. With nothing saved, none is shown as chosen. */
function segments(feature, place) {
  return h("div", { class: "seg", role: "group", "aria-label": `${feature.name} stage` },
    ["off", "test", "on"].map((stage) => {
      const blocked = aboveCeiling(feature, stage);
      return h("button", {
        type: "button",
        key: `${place}-${feature.id}-${stage}`,
        "aria-pressed": String(feature.stage === stage),
        disabled: blocked,
        onclick: () => openSheet({ kind: "set-stage", feature: feature.id, stage }),
      }, stageLabel(feature, stage));
    }));
}

/** Purpose: the slash commands of a feature. */
const commandsOf = (feature) => feature.commands.map((command) => `/${command}`).join(" ");

/** The newest loaded change to one thing. */
const latestFor = (kind, target) => state.changes.find((row) => row.kind === kind && row.target === target);

/** Text for something whose newest change Dusk has not confirmed, or "". */
function pending(kind, target) {
  const row = latestFor(kind, target);
  if (!row) return "";
  const at = versionState(state.policy, row.version, serverNow());
  return { waiting: "Waiting for Dusk", offline: "Saved, Dusk is offline", refused: "Not applied by Dusk" }[at] ?? "";
}

const shortId = (id) => `…${id.slice(-4)}`;

/** Purpose: the doors for the test servers. */
function testingBlock() {
  const { testServers } = state.policy;
  const door = (label, spoken, lit) =>
    h("button", { type: "button", class: lit ? "gd on" : "gd", key: `door-${spoken}`, "aria-label": spoken, onclick: () => openPanel({ type: "testers" }) },
      h("i", { "aria-hidden": "true" }, lit ? "" : "+"), h("span", {}, label));
  return h("section", { class: "keep", "aria-label": "Testing" },
    h("div", { class: "keepin" },
      h("h2", {}, "Testing"),
      h("div", { class: "gds" },
        door(HOME, `${HOME}, always a test server`, true),
        testServers.map((id) => {
          const name = serverName(state.policy, id);
          return door(name || shortId(id), `Test server ${name ? `${name}, ` : ""}${id}`, true);
        }),
        door("Test servers and testers", "Choose test servers and testers", false))));
}

/** Purpose: features being tested, then those on by themselves. */
function featureList() {
  const { policy } = state;
  const tested = policy.features.filter(isTested);
  const selected = state.panel?.type === "feature" ? state.panel.id : null;
  const groups = RULE_ORDER
    .map((rule) => [rule, policy.features.filter((feature) => !isTested(feature) && feature.rule === rule)])
    .filter(([, features]) => features.length);
  return h("div", { class: "main" },
    h("div", { class: "top" }, h("div", {},
      h("h1", {}, "Features"),
      h("p", { class: "soft" }, "Dusk turns features on by itself. You only manage what you are testing."))),
    !policy.saved && h("p", { class: "note banner" },
      h("b", {}, "The policy is not in force yet."),
      " Nothing here limits Dusk. Your first save puts it in force for every feature, at its starting stage."),
    policy.runtime.known && policy.runtime.refusal && h("p", { class: "note bad banner" }, refusalText(policy.runtime.refusal, policy.features)),
    testingBlock(),
    h("div", { class: "tlist" }, tested.map((feature) => {
      const notes = [
        !policy.saved && `Starts at ${stageLabel(feature, feature.initialStage)}`,
        ceilingText(feature),
        pending("set-stage", feature.id),
      ].filter(Boolean);
      return h("div", { class: selected === feature.id ? "trow sel" : "trow" },
        h("button", { type: "button", class: "tn", key: `open-${feature.id}`, onclick: () => openPanel({ type: "feature", id: feature.id }) },
          h("b", {}, feature.name), h("small", {}, commandsOf(feature)), notes.map((note) => h("small", {}, note))),
        segments(feature, "row"));
    })),
    h("h2", { class: "selfh" }, "On by itself"),
    h("div", { class: "gates" }, groups.map(([rule, features]) =>
      h("section", {},
        h("h3", {}, ruleName(rule)),
        h("p", { class: "small soft" }, ruleText(rule)),
        h("ul", {}, features.map((feature) => {
          const off = feature.stage === "off";
          const note = off ? "Off" : pending("set-stage", feature.id);
          return h("li", {},
            h("button", { type: "button", class: selected === feature.id ? "sel" : "", key: `open-${feature.id}`, onclick: () => openPanel({ type: "feature", id: feature.id }) },
              h("b", {}, feature.name), note && h("small", { class: off ? "bad small" : "small soft" }, note)));
        }))))));
}

/** Saved, then applied: the two things there is evidence for. */
function trip(row) {
  const at = versionState(state.policy, row.version, serverNow());
  const last = {
    applied: ["done", "Dusk applied it"], waiting: ["now", "Waiting for Dusk"], refused: ["fail", "Not applied"],
    offline: ["fail", "Dusk is offline"], unreported: ["fail", "No report from Dusk"],
  }[at];
  return h("div", { class: "trip" },
    h("p", { class: "t1" }, changeTitle(state.policy, row)),
    h("div", { class: "path" }, h("div", { class: "stop done" }, "Saved"), h("div", { class: `stop last ${last[0]}` }, last[1])),
    h("p", { class: "say small soft" }, VERSION_SAYS[at]),
    discordSays(state.policy, row.version) && h("p", { class: "say small soft" }, discordSays(state.policy, row.version)));
}

/** Purpose: short rows of earlier changes. */
const historyList = (rows) => h("ul", { class: "rows" }, rows.map((row) =>
  h("li", {}, h("div", {}, h("b", {}, changeTitle(state.policy, row)), h("small", {}, `${row.reason} (${day(row.createdAt)}, ${time(row.createdAt)})`)))));

/** Purpose: the panel with its close and back controls. */
function panelFrame(...content) {
  return h("aside", { class: "rail detail" },
    h("button", { type: "button", class: "back", onclick: closePanel }, icon("left"), `All ${state.view}`),
    h("button", { type: "button", class: "x", "aria-label": "Close", onclick: closePanel }, icon("cross")),
    content);
}
/** Purpose: a heading that can take focus. */
const panelTitle = (text) => h("h2", { tabindex: "-1", key: "panel-title" }, text);

/** Purpose: one feature, its latest change and turning it off or on. */
function featurePanel(id) {
  const feature = featureOf(state.policy, id);
  const tested = isTested(feature);
  const rows = state.changes.filter((row) => row.kind === "set-stage" && row.target === id);
  const stage = stageOf(feature);
  const change = (next) => openSheet({ kind: "set-stage", feature: id, stage: next });
  return panelFrame(
    h("div", { class: "sect" },
      panelTitle(feature.name),
      h("p", { class: "code" }, commandsOf(feature)),
      !tested ? stage !== "off" && h("p", {}, ruleText(feature.rule)) : feature.stage && h("p", {}, setFor(feature, feature.stage))),
    tested
      ? h("div", { class: "sect" }, segments(feature, "panel"), ceilingText(feature) && h("p", { class: "small soft" }, ceilingText(feature)))
      : h("p", { class: "note" }, feature.core ? "Always on. It cannot be turned off." : stage === "off" ? "Off everywhere. Nobody can use it until you turn it back on." : "On by itself. There is nothing to manage."),
    !state.policy.saved && h("p", { class: "note" }, `Not in force yet. The first save starts it at ${stageLabel(feature, feature.initialStage)}.`),
    !tested && !feature.core && stage === "off" && h("button", { type: "button", class: "btn", key: "back-on", onclick: () => change("on") }, "Turn back on"),
    rows[0] && trip(rows[0]),
    isPersonal(feature) && stage === "test" && h("p", {},
      `Testers: you${state.policy.testers.length ? ` and ${state.policy.testers.length} more` : ""}. `,
      h("button", { type: "button", class: "link", onclick: () => openPanel({ type: "testers" }) }, "Change testers")),
    rows.length > 1 && h("div", { class: "sect" }, h("h3", {}, "Earlier changes"), historyList(rows.slice(1, 4))),
    !feature.core && stage !== "off" && h("button", { type: "button", class: "link bad", key: "turn-off", onclick: () => change("off") }, "Turn off everywhere"));
}

/** One of the two Discord ID lists, with a box to paste a new ID into. */
function idList(which, { title, label, addName, ids, always, change, known = [] }) {
  const add = (event) => {
    event.preventDefault();
    const typed = state.input[which].trim();
    // A name typed in full picks that server, when only one has it.
    const named = known.filter((server) => server.name.toLowerCase() === typed.toLowerCase());
    const id = named.length === 1 ? named[0].id : typed;
    state.inputError[which] = !DISCORD_ID.test(id) ? "Paste a Discord ID: 17 to 20 digits." : ids.includes(id) ? "That one is already listed." : "";
    render();
    if (!state.inputError[which]) openSheet(change(id, true));
  };
  return h("div", { class: "sect" },
    h("h3", {}, title),
    h("ul", { class: "rows" },
      h("li", {}, h("div", {}, h("b", {}, always[0]), h("small", {}, always[1]))),
      ids.map((id) => {
        const name = which === "server" ? serverName(state.policy, id) : "";
        return h("li", {},
          h("div", {}, name ? [h("b", {}, name), h("small", { class: "id" }, id)] : h("b", { class: "id" }, id)),
          h("button", { type: "button", class: "link", key: `remove-${id}`, "aria-label": `Remove ${name ? `${name}, ` : ""}${id}`, onclick: () => openSheet(change(id, false)) }, "Remove"));
      })),
    h("form", { class: "add", onsubmit: add },
      h("input", {
        class: "field", key: `input-${which}`, "aria-label": label, autocomplete: "off",
        // With recorded servers the box also searches them by name.
        placeholder: known.length ? "Search a server or paste its ID" : label,
        inputmode: known.length ? "search" : "numeric", list: known.length ? `known-${which}` : undefined,
        value: state.input[which], oninput: (event) => (state.input[which] = event.target.value),
      }),
      known.length > 0 && h("datalist", { id: `known-${which}` }, known.map((server) => h("option", { value: server.id }, server.name))),
      h("button", { type: "submit", class: "btn quiet", key: `add-${which}`, "aria-label": addName }, "Add")),
    state.inputError[which] && h("p", { class: "bad small", role: "alert" }, state.inputError[which]));
}

/** Purpose: test servers and testers. */
function testersPanel() {
  const { testServers, testers, servers = [] } = state.policy;
  const known = servers.filter((server) => server.joined && !server.isPrimary && server.name && !testServers.includes(server.id));
  return panelFrame(
    h("div", { class: "sect" },
      panelTitle("Test servers and testers"),
      h("p", {}, "Test servers get everything you set to Test servers. One list covers every test.")),
    idList("server", {
      title: "Test servers", label: "Paste a server ID", addName: "Add test server", ids: testServers, known, always: [HOME, "Always a test server"],
      change: (guildId, on) => ({ kind: "set-test-server", guildId, on }),
    }),
    idList("tester", {
      title: "Testers for personal commands", label: "Paste an account ID", addName: "Add tester", ids: testers, always: ["You", "Always a tester"],
      change: (userId, on) => ({ kind: "set-tester", userId, on }),
    }));
}

/* ---- servers and clans ---- */

const clanKey = (clan) => `${clan.guildId ?? "home"}:${clan.clanTag}`;
/** Purpose: the name of a clan's server. */
const serverOf = (clan) => (clan.home ? HOME : serverName(state.policy, clan.guildId) || `Server ${clan.guildId}`);
/** Purpose: the recorded name of the clan a decision is about, or its tag. */
const clanName = ({ guildId, clanTag }) =>
  state.overview?.clans?.find((clan) => clan.guildId === guildId && clan.clanTag === clanTag)?.name ?? clanTag;
const matching = (query, ...words) => words.join(" ").toLowerCase().includes(query.trim().toLowerCase());
const isBad = (check) => check === "held" || check === "blacklisted";

/** The last syncs, oldest first. A war clan has none; anything unread is said to be unknown. */
function syncMarks(clan) {
  if (clan.type !== "FWA") return h("span", { class: "nol soft small" }, "War clan");
  if (!clan.syncs) return h("span", { class: "nol soft small" }, "Unknown");
  if (!clan.syncs.length) return h("span", { class: "nol soft small" }, "n/a");
  const spoken = `Last ${plural(clan.syncs.length, "sync")}, oldest first: ${clan.syncs.map((sync) => SYNC_WORDS[sync.outcome][1]).join(", ")}`;
  return h("span", { class: "emo", role: "img", "aria-label": spoken },
    clan.syncs.map((sync) => h("i", { title: SYNC_WORDS[sync.outcome][1], "aria-hidden": "true" }, SYNC_WORDS[sync.outcome][0])));
}

/** Purpose: whether a clan's lineup figure could be read at all. */
const similarUnread = (clan) => !state.overview.similarKnown || !!clan.similarUnread;
/** Purpose: the similar lineups figure, "n/a" without enough data, "Unknown" when it was not read. */
const similarShort = (clan) => (similarUnread(clan) ? "Unknown" : clan.similar?.short ?? "n/a");

/** Purpose: what a screen says while its details load or when they did not. */
function detailsNote(name) {
  if (state[`${name}Failed`]) {
    return h("div", { class: "note bad banner" },
      h("p", {}, state[name] ? "The details did not load again. What you see may be old." : "The details did not load."),
      h("button", { type: "button", class: "link", key: "retry", onclick: loadDetails }, "Try again"));
  }
  return !state[name] && h("p", { class: "empty" }, "Loading");
}

/** Purpose: whether anyone used the personal commands, then each command. Totals only. */
function personalView() {
  const { personal } = state;
  const lastUsed = (value) => {
    const said = day(value);
    return said === "Today" || said === "Yesterday" ? said.toLowerCase() : said;
  };
  const says = (totals) => useSays(totals, totals.uses ? lastUsed(totals.lastUsedAt) : "");
  const command = ({ command: name, total, direct, server }) =>
    h("li", {}, h("div", {},
      h("b", {}, `/${name}`),
      total.uses
        ? [h("small", { class: "sum" }, says(total)),
          h("small", {}, `Direct message: ${says(direct)}`),
          h("small", {}, `Server without Dusk: ${says(server)}`)]
        : h("small", {}, "Not used yet")));
  return h("div", { class: "main" },
    h("div", { class: "top" }, h("div", {},
      h("h1", {}, "Personal"),
      h("p", { class: "soft" }, "Commands used through someone's own install, in a direct message or a server without Dusk."))),
    detailsNote("personal"),
    personal && [
      h("p", { class: "note banner" }, h("b", {}, personalAnswer(personal, serverNow()))),
      personal.use && h("ul", { class: "rows use" }, personal.use.commands.map(command)),
      h("p", { class: "small soft foot" }, OLD_FAILURES),
    ]);
}

/** A find box that redraws only its own list, so typing is never interrupted. */
function findList(key, label, rows) {
  const list = h("div", {}, rows());
  const box = h("input", {
    class: "field", type: "search", key, "aria-label": label, placeholder: label, autocomplete: "off", value: state[key],
    oninput: (event) => {
      state[key] = event.target.value;
      list.replaceChildren(...[rows()].flat().filter(Boolean));
    },
  });
  return { box, list };
}

/** Purpose: every server, those with a flag first. */
function serversView() {
  const { policy, overview } = state;
  const extra = new Map((overview?.servers ?? []).map((row) => [row.id, row]));
  const flagged = (server) => (extra.get(server.id)?.ties?.status === "flagged" ? 1 : 0);
  const all = [...(policy.servers ?? [])].sort((a, b) => Number(b.joined) - Number(a.joined) || flagged(b) - flagged(a));
  const statusOfServer = (server) =>
    !server.joined ? "Dusk left" : server.isPrimary ? "Home server" : SETUP_WORDS[extra.get(server.id)?.setup] ?? "Unknown";
  const row = (server) => {
    const found = extra.get(server.id);
    // The home server's own clans are not all in the list servers link clans to.
    const clans = server.isPrimary && overview?.homeKnown && overview.clans && !overview.truncated
      ? overview.clans.filter((clan) => clan.home).length : found?.clans ?? null;
    const test = server.isPrimary || policy.testServers.includes(server.id);
    const discord = serverDiscordSays(policy, server);
    const marks = [test && !server.isPrimary && "Test server", discord.endsWith("waiting") || discord.endsWith("failed") ? discord : ""].filter(Boolean);
    return h("button", {
      type: "button", class: state.panel?.id === server.id ? "srow sel" : "srow", key: `server-${server.id}`,
      onclick: () => openPanel({ type: "server", id: server.id }),
    },
      h("span", { class: "sname" }, h("b", {}, server.name || server.id), marks.length > 0 && h("small", { class: "soft small" }, marks.join(", "))),
      h("span", { class: "sstat small" }, statusOfServer(server)),
      h("span", { class: "scount small" }, clans === null ? "Clans unknown" : plural(clans, "clan")),
      h("span", { class: found?.ties?.status === "flagged" ? "sties small bad" : "sties small soft" },
        found?.ties?.status !== "flagged" && h("span", { class: "onlym" }, "Members: "),
        found?.ties?.status === "flagged" ? `${tieCounts(found.ties.clans[0])} in a blacklisted clan` : tieSays(found?.ties)));
  };
  const rows = () => {
    const shown = all.filter((server) => matching(state.serverQuery, server.name, server.id));
    return shown.length ? shown.map(row) : h("p", { class: "empty" }, all.length ? "No server matches." : "Dusk hasn't recorded any server yet.");
  };
  const find = findList("serverQuery", "Find a server", rows);
  return h("div", { class: "main" },
    h("div", { class: "top" }, h("h1", {}, "Servers")),
    detailsNote("overview"),
    overview && [
      h("div", { class: "tools" }, find.box),
      h("div", { class: "srow shead", "aria-hidden": "true" }, h("span", {}, "Server"), h("span", {}, "Status"), h("span", {}, "Clans"), h("span", {}, "Members’ accounts")),
      find.list,
    ]);
}

/** Purpose: every clan, those needing a decision first. */
function clansView() {
  const { policy, overview } = state;
  const autoHold = policy.holds.autoHold ?? true;
  const gate = h("div", { class: "gate" },
    h("div", {},
      h("b", {}, "Hold blacklisted clans"),
      h("p", { class: "small soft" },
        !policy.saved ? "Nothing is held yet: no policy is saved."
          : autoHold ? "Dusk does nothing for them until you decide." : "Off. Only clans you hold yourself are held."),
      pending("set-auto-hold", "automatic") && h("p", { class: "small soft" }, pending("set-auto-hold", "automatic"))),
    h("button", {
      type: "button", class: "sw", role: "switch", key: "auto-hold", "aria-label": "Hold blacklisted clans", "aria-checked": String(autoHold),
      onclick: () => openSheet({ kind: "set-auto-hold", on: !autoHold }),
    }));
  if (!overview) return h("div", { class: "main" }, h("div", { class: "top" }, h("h1", {}, "Clans")), gate, detailsNote("overview"));

  const rank = (clan) => (clan.needsLook ? 0 : clan.check === "unknown" ? 1 : 2);
  const all = [...(overview.clans ?? [])].sort((a, b) =>
    rank(a) - rank(b) || serverOf(a).localeCompare(serverOf(b)) || a.name.localeCompare(b.name));
  const filters = {
    all: () => true,
    look: (clan) => clan.needsLook,
    upset: (clan) => !!clan.syncs?.some((sync) => sync.outcome === "upset"),
  };
  const row = (clan) => {
    const waiting = !clan.home && pending("set-clan-decision", `${clan.guildId}:${clan.clanTag}`);
    return h("button", {
      type: "button", class: state.panel?.id === clanKey(clan) ? "krow sel" : "krow", key: `clan-${clanKey(clan)}`,
      onclick: () => openPanel({ type: "clan", id: clanKey(clan) }),
    },
      h("span", { class: "kname" }, h("b", {}, clan.name), h("small", { class: "soft small" }, serverOf(clan))),
      h("span", { class: "kchk small" },
        h("span", { class: isBad(clan.check) ? "bad" : "" }, CHECK_WORDS[clan.check]),
        waiting && h("small", { class: "soft small" }, waiting)),
      h("span", { class: "ksim small" }, h("span", { class: "onlym" }, "Similar "), similarShort(clan)),
      h("span", { class: "klast" }, syncMarks(clan)));
  };
  const rows = () => {
    const shown = all.filter((clan) => filters[state.clanFilter](clan) && matching(state.clanQuery, clan.name, clan.clanTag, serverOf(clan)));
    if (shown.length) return shown.map(row);
    const empty = !overview.clans ? "The clan lists could not be read."
      : state.clanQuery.trim() ? "No clan matches."
      : state.clanFilter === "look" ? (overview.blacklistKnown ? "Nothing needs a look." : "Unknown: there is no blacklist to check against.")
      : state.clanFilter === "upset" ? "No lose war won in the last five syncs." : "No clans yet.";
    return h("p", { class: "empty" }, empty);
  };
  const find = findList("clanQuery", "Find a clan or server", rows);
  const chip = (value, text) => h("button", {
    type: "button", key: `filter-${value}`, "aria-pressed": String(state.clanFilter === value),
    onclick: () => { state.clanFilter = value; render(); },
  }, `${text} ${all.filter(filters[value]).length}`);
  return h("div", { class: "main" },
    h("div", { class: "top" }, h("h1", {}, "Clans")),
    gate,
    detailsNote("overview"),
    !overview.blacklistKnown && h("p", { class: "note banner" }, "The blacklist is empty or could not be read, so no clan counts as clear."),
    !overview.homeKnown && h("p", { class: "note banner" }, `${HOME}'s own clans could not be read.`),
    overview.truncated && h("p", { class: "note banner" }, "Not every clan is listed."),
    h("div", { class: "tools" }, find.box, h("div", { class: "chips", role: "group", "aria-label": "Filter" },
      chip("all", "All"), chip("look", "Needs a look"), chip("upset", "🏴‍☠️ Won a lose war"))),
    h("div", { class: "krow khead", "aria-hidden": "true" }, h("span", {}, "Clan"), h("span", {}, "Blacklist check"), h("span", {}, "Similar lineups"), h("span", {}, "Last 5 syncs")),
    find.list,
    h("ul", { class: "legend small soft", "aria-label": "Sync marks" }, Object.values(SYNC_WORDS).map(([mark, text]) =>
      h("li", {}, h("i", { "aria-hidden": "true" }, mark), text))));
}

/** Purpose: one server: what it is, its clans and what its members' linked accounts show. */
function serverPanel(id) {
  const { policy, overview } = state;
  const server = (policy.servers ?? []).find((row) => row.id === id);
  if (!server) return panelFrame(panelTitle("Not listed any more"));
  const found = overview?.servers?.find((row) => row.id === id);
  const test = server.isPrimary || policy.testServers.includes(id);
  const clans = overview?.clans?.filter((clan) => clan.guildId === id || (server.isPrimary && clan.home));
  const changes = state.changes.filter((row) =>
    (row.kind === "set-test-server" && row.target === id) || (row.kind === "set-clan-decision" && row.target.startsWith(`${id}:`)));
  const discord = serverDiscordSays(policy, server);
  const ties = found?.ties;
  return panelFrame(
    h("div", { class: "sect" },
      panelTitle(server.name || id),
      h("p", {}, !server.joined ? "Dusk left this server." : server.isPrimary ? "Home server." : `${SETUP_WORDS[found?.setup] ?? "Setup unknown"}.`),
      h("p", { class: "small soft" }, `Server ID ${id}`),
      discord && h("p", { class: discord.endsWith("failed") ? "small bad" : "small soft" }, `${discord} for version ${server.version}.`)),
    h("ul", { class: "rows" }, h("li", {},
      h("div", {}, h("b", {}, "Test server"), h("small", {}, server.isPrimary ? "Always a test server" : "Gets what is set to Test servers")),
      !server.isPrimary && h("button", {
        type: "button", class: "sw", role: "switch", key: "test-server", "aria-label": `${server.name || id} is a test server`, "aria-checked": String(test),
        onclick: () => openSheet({ kind: "set-test-server", guildId: id, on: !test }),
      }))),
    changes[0] && trip(changes[0]),
    detailsNote("overview"),
    overview && h("div", { class: "sect" },
      h("h3", {}, "Clans"),
      !clans ? h("p", { class: "small soft" }, "Unknown") : !clans.length ? h("p", { class: "small soft" }, "No clan linked.")
        : h("ul", { class: "rows" }, clans.map((clan) => h("li", {},
          h("button", { type: "button", class: "open", key: `clan-${clanKey(clan)}`, onclick: () => openPanel({ type: "clan", id: clanKey(clan) }) },
            h("b", {}, clan.name), h("small", { class: isBad(clan.check) ? "bad" : "" }, CHECK_WORDS[clan.check])),
          syncMarks(clan))))),
    overview && h("div", { class: "sect" },
      h("h3", {}, "Members’ accounts"),
      h("p", { class: ties?.status === "flagged" ? "bad" : "" }, tieSays(ties)),
      ties?.status === "flagged" && h("ul", { class: "rows" }, ties.clans.map((clan) =>
        h("li", {}, h("div", {}, h("b", {}, clan.name || clan.clanTag), h("small", {}, `${tieCounts(clan)}. This clan is blacklisted.`))))),
      ties?.checkedAt && h("p", { class: "small soft" }, `Checked ${day(ties.checkedAt)}.`)),
    changes.length > 1 && h("div", { class: "sect" }, h("h3", {}, "Earlier changes"), historyList(changes.slice(1, 4))));
}

/** Purpose: one clan in one server: its check, the owner's decision, its syncs and lineups. */
function clanPanel(key) {
  const { policy, overview } = state;
  const clan = overview?.clans?.find((row) => clanKey(row) === key);
  if (!clan) return panelFrame(panelTitle(overview ? "Not listed any more" : "Loading"), detailsNote("overview"));
  const target = `${clan.guildId}:${clan.clanTag}`;
  const rows = clan.home ? [] : state.changes.filter((row) => row.kind === "set-clan-decision" && row.target === target);
  const decide = (value, text, quiet) => h("button", {
    type: "button", class: quiet ? "btn quiet" : "btn", key: `decide-${value}`,
    onclick: () => openSheet({ kind: "set-clan-decision", guildId: clan.guildId, clanTag: clan.clanTag, value }),
  }, text);
  const says = clan.home ? `${HOME} is never held.`
    : !policy.saved ? "Nothing is held yet: no policy is saved."
    : clan.check === "held" ? "Dusk does nothing for this clan in this server."
    : clan.check === "blacklisted" ? "Dusk is still working for it."
    : clan.check === "allowed" ? "Dusk works for this clan in this server."
    : clan.check === "unknown" ? "The blacklist could not say." : "";
  const server = (policy.servers ?? []).find((row) => (clan.home ? row.isPrimary : row.id === clan.guildId));
  return panelFrame(
    h("div", { class: "sect" },
      panelTitle(clan.name),
      h("p", { class: "small soft" }, `${clan.clanTag}. ${clanTypeSays(clan.type)}.`),
      server ? h("button", { type: "button", class: "link", key: "to-server", onclick: () => openPanel({ type: "server", id: server.id }) }, `Open ${serverOf(clan)}`)
        : h("p", { class: "small soft" }, serverOf(clan))),
    h("div", { class: "sect" },
      h("h3", {}, "Blacklist check"),
      h("p", { class: isBad(clan.check) ? "bad" : "" }, CHECK_WORDS[clan.check]),
      says && h("p", { class: "small soft" }, says),
      !clan.home && clan.decision !== "auto" && h("p", { class: "small soft" }, `Your decision: ${clan.decision === "allow" ? "allow" : "hold"}.`),
      !clan.home && clan.guildId && h("div", { class: "btns" },
        clan.decision !== "allow" && clan.check !== "clear" && decide("allow", "Allow"),
        clan.decision !== "hold" && decide("hold", clan.check === "held" ? "Keep on hold" : "Hold", true),
        clan.decision !== "auto" && decide("auto", "Back to automatic", true))),
    rows[0] && trip(rows[0]),
    detailsNote("overview"),
    clan.type === "FWA" && h("div", { class: "sect" },
      h("h3", {}, "Last 5 syncs"),
      !clan.syncs ? h("p", { class: "small soft" }, "Unknown") : !clan.syncs.length ? h("p", { class: "small soft" }, "n/a")
        : h("ul", { class: "rows wars" }, clan.syncs.map((sync) => h("li", {},
          h("i", { "aria-hidden": "true" }, SYNC_WORDS[sync.outcome][0]),
          h("div", {}, h("b", {}, SYNC_WORDS[sync.outcome][1]), h("small", {}, day(sync.at))))))),
    clan.type === "FWA" && h("div", { class: "sect" },
      h("h3", {}, "Similar FWA lineups"),
      h("p", {}, similarUnread(clan) ? "Unknown" : clan.similar?.text ?? "n/a"),
      !similarUnread(clan) && clan.similar && h("p", { class: "small soft" },
        `From the ${clan.similar.from === "war" ? "war lineup" : "last sync"}, ${day(clan.similar.at)}.`)),
    rows.length > 1 && h("div", { class: "sect" }, h("h3", {}, "Earlier changes"), historyList(rows.slice(1, 4))));
}

/** Purpose: the newest changes beside the feature list. */
function latestRail() {
  if (!state.changes.length) return null;
  return h("aside", { class: "rail idle" },
    h("h2", {}, "Latest changes"),
    trip(state.changes[0]),
    state.changes.length > 1 && historyList(state.changes.slice(1, 5)),
    h("button", { type: "button", class: "link", onclick: () => go("changes") }, "See all changes"));
}

/** Purpose: load the next page of history. */
async function showOlder() {
  const status = await loadHistory(true);
  if (status === 401) return signedOut("Your session ended. Sign in again.");
  if (status !== 200) return announce("Older changes did not load. Try again.");
  render();
}

/** Purpose: history by day with reason, before and after, and undo. */
function changesView() {
  const { policy, changes } = state;
  const days = new Map();
  for (const row of changes) days.set(day(row.createdAt), [...(days.get(day(row.createdAt)) ?? []), row]);
  const row = (change) => {
    const open = state.openChange === change.version;
    const at = versionState(policy, change.version, serverNow());
    const superseded = changes.some((other) => other.version > change.version && other.kind === change.kind && other.target === change.target);
    return h("div", { class: "crow" },
      h("span", { class: "soft" }, time(change.createdAt)),
      h("div", { class: "what" },
        h("button", { type: "button", key: `change-${change.version}`, "aria-expanded": String(open), onclick: () => { state.openChange = open ? null : change.version; render(); } },
          changeTitle(policy, change)),
        h("p", { class: "soft" }, change.reason)),
      h("p", { class: at === "offline" || at === "refused" ? "say small bad" : "say small soft" },
        VERSION_SAYS[at], discordSays(policy, change.version) && ` ${discordSays(policy, change.version)}`),
      open && h("dl", { class: "more" },
        h("div", {}, h("dt", {}, "Before"), h("dd", {}, valueLabel(policy, change, change.before))),
        h("div", {}, h("dt", {}, "After"), h("dd", {}, valueLabel(policy, change, change.after))),
        h("div", {}, h("dt", {}, "Policy version"), h("dd", {}, String(change.version))),
        change.kind === "set-test-server" && h("div", {}, h("dt", {}, "Server ID"), h("dd", {}, change.target)),
        change.undoesVersion && h("div", {}, h("dt", {}, "Undoes version"), h("dd", {}, String(change.undoesVersion))),
        h("div", { class: "undo" }, superseded
          ? h("p", { class: "small soft" }, "A later change replaced this, so it cannot be undone.")
          : h("button", { type: "button", class: "btn quiet", key: `undo-${change.version}`, onclick: () => openSheet(changeFromRow(change, change.before), { undo: change }) }, "Undo change"))));
  };
  return h("div", { class: "main wide" },
    h("div", { class: "top" }, h("h1", {}, "Changes")),
    !changes.length && h("p", { class: "empty" }, state.unreachable ? "Changes did not load." : "No changes yet."),
    [...days].map(([name, rows]) => h("section", {}, h("h2", { class: "day" }, name), rows.map(row))),
    state.nextBefore && h("button", { type: "button", class: "btn quiet older", key: "older", onclick: showOlder }, "Show older changes"));
}

/** Purpose: the panel of the current screen, or none. */
function openedPanel() {
  const { panel, view } = state;
  if (!panel || PANEL_VIEWS[panel.type] !== view) return null;
  if (panel.type === "testers") return testersPanel();
  return { feature: featurePanel, server: serverPanel, clan: clanPanel }[panel.type](panel.id);
}

/** Purpose: the signed-in screen. */
function consoleScreen(kind) {
  const { sky, tabs } = header(kind);
  const panel = openedPanel();
  const covered = !!panel && PHONE.matches;
  sky.inert = covered;
  tabs.inert = covered;
  const content = { features: featureList, servers: serversView, clans: clansView, personal: personalView, changes: changesView }[state.view]();
  content.inert = covered;
  const aside = panel ?? (state.view === "features" && latestRail());
  return [sky, statusPopover(kind), h("main", { class: aside || state.view === "features" ? "page" : "page full" }, content, aside), tabs];
}

/** Purpose: the status shown at the top. */
const kindNow = () => (state.unreachable ? "unreachable" : duskState(state.policy, serverNow()));

/** Redraws only when something shown has changed, so a quiet poll never moves focus. */
function render() {
  const kind = state.screen === "console" ? kindNow() : "";
  const { policy } = state;
  const next = JSON.stringify([
    state.screen, kind, state.view, state.panel, state.statusOpen, state.openChange, state.inputError, state.signInNote,
    state.nextBefore, state.changes.map((row) => [row.version, policy && versionState(policy, row.version, serverNow())]),
    // The heartbeat moves on every report; only the open status box shows its time.
    policy && { ...policy, runtime: { ...policy.runtime, heartbeatAt: state.statusOpen && policy.runtime.heartbeatAt } },
    PHONE.matches, state.overview, state.overviewFailed, state.personal, state.personalFailed, state.clanFilter,
  ]);
  if (next === drawn) return;
  drawn = next;
  const focused = root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const rail = root.querySelector(".rail")?.scrollTop;
  root.className = ["offline", "unreported", "unreachable"].includes(kind) ? "app night" : "app";
  root.classList.toggle("signin", state.screen === "signin");
  const content =
    state.screen === "signin" ? [signInScreen()]
    : state.screen === "console" ? consoleScreen(kind)
    : state.screen === "unreachable"
      ? [h("main", { class: "loading" }, h("p", { role: "alert" }, "Can't reach the console."), h("button", { type: "button", class: "btn", onclick: start }, "Try again"))]
      : [h("p", { class: "loading" }, "Loading")];
  root.replaceChildren(...content.filter(Boolean));
  if (rail) root.querySelector(".rail")?.scrollTo(0, rail);
  focusKey(focused);
  // A decision button can be gone once its decision is saved; focus stays in the panel.
  if (focused && state.panel && !root.contains(document.activeElement)) focusKey("panel-title");
}

// Heartbeats go stale between polls too.
setInterval(() => state.screen === "console" && !document.hidden && !sheet && render(), 5_000);

void start();

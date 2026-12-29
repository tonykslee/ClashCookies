(() => {
  /** A signed-in visitor gets their Discord name and a menu in place of the Sign in link. */
  async function showAccount(link) {
    try {
      const response = await fetch("/account/api/me", { headers: { Accept: "application/json" } });
      if (response.ok) link.replaceWith(accountMenu((await response.json()).user, link));
    } catch {
      // Unknown sign-in state: offer Sign in, which leads to the account page.
    }
    link.hidden = false;
  }

  /** The picture, or the first letter of the name when there is no picture or the browser may not load it. */
  function avatar(user) {
    const letter = document.createElement("span");
    letter.className = "avatar";
    letter.setAttribute("aria-hidden", "true");
    letter.textContent = Array.from(user.name)[0].toUpperCase();
    if (!/^\d+$/.test(user.id) || !/^(a_)?[0-9a-f]{32}$/.test(user.avatar || "")) return letter;
    const picture = document.createElement("img");
    picture.className = "avatar";
    picture.alt = "";
    picture.width = picture.height = 32;
    picture.addEventListener("error", () => picture.replaceWith(letter));
    picture.src = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`;
    return picture;
  }

  function accountMenu(user, signInLink) {
    const menu = document.createElement("details");
    menu.id = "account-menu";
    const summary = document.createElement("summary");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = user.name;
    summary.append(avatar(user), name);
    const panel = document.createElement("div");
    const accounts = document.createElement("a");
    accounts.href = "/account";
    accounts.textContent = "Your accounts";
    const signOut = document.createElement("button");
    signOut.type = "button";
    signOut.textContent = "Sign out";
    signOut.addEventListener("click", async () => {
      const response = await fetch("/auth/logout", { method: "POST" }).catch(() => null);
      if (!response || !response.ok) {
        signOut.textContent = "Sign out failed. Try again";
        return;
      }
      menu.replaceWith(signInLink);
      signInLink.focus();
    });
    panel.append(accounts, signOut);
    menu.append(summary, panel);
    document.addEventListener("click", (event) => {
      if (!menu.contains(event.target)) menu.open = false;
    });
    menu.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      menu.open = false;
      summary.focus();
    });
    return menu;
  }

  const config = window.DUSK_PUBLIC_CONFIG || {};
  const commandsLink = document.getElementById("commands-link");
  if (commandsLink) commandsLink.hidden = config.commandsRouteEnabled !== true;
  const accountLink = document.getElementById("account-link");
  if (accountLink && config.accountRouteEnabled === true) showAccount(accountLink);
  for (const [id, candidate] of [["invite-link", config.discordInviteUrl], ["follow-link", config.announcementChannelUrl]]) {
    const link = document.getElementById(id);
    if (!link) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:") {
        link.href = url.href;
        link.hidden = false;
      }
    } catch {
      link.hidden = true;
    }
  }

  if (!document.getElementById("latest-update") && !document.getElementById("changelog")) return;

  const endpoint = config.changelogApiUrl || "https://api.duskhq.xyz/api/v1/changelog";
  const renderEntry = (entry, full) => {
    const wrapper = document.createElement("article");
    wrapper.className = full ? "entry" : "update";
    const title = document.createElement(full ? "h2" : "h3");
    title.textContent = entry.title;
    const body = document.createElement("p");
    body.textContent = entry.body;
    const meta = document.createElement("div");
    meta.className = full ? "meta" : "release-meta";
    const date = new Date(entry.publishedAt);
    meta.textContent = `${Number.isFinite(date.getTime()) ? date.toLocaleDateString() : ""} · Production ${String(entry.productionSha || "").slice(0, 12)}`;
    wrapper.append(title, body, meta);
    return wrapper;
  };

  fetch(endpoint, { headers: { Accept: "application/json" } })
    .then((response) => {
      if (!response.ok) throw new Error("changelog unavailable");
      return response.json();
    })
    .then((data) => {
      const updates = Array.isArray(data.updates) ? data.updates : [];
      const latest = document.getElementById("latest-update");
      if (latest) {
        latest.replaceChildren();
        if (updates[0]) latest.append(renderEntry(updates[0], false));
        else latest.textContent = "No published updates are available yet.";
      }
      const archive = document.getElementById("changelog");
      if (archive) {
        archive.replaceChildren();
        if (!updates.length) archive.textContent = "No published updates are available yet.";
        else for (const update of updates) archive.append(renderEntry(update, true));
      }
    })
    .catch(() => {
      for (const element of [document.getElementById("latest-update"), document.getElementById("changelog")]) {
        if (element) element.textContent = "Published updates are temporarily unavailable.";
      }
    });
})();

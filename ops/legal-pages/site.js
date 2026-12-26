(() => {
  const config = window.DUSK_PUBLIC_CONFIG || {};
  const commandsLink = document.getElementById("commands-link");
  if (commandsLink) commandsLink.hidden = config.commandsRouteEnabled !== true;
  const accountLink = document.getElementById("account-link");
  if (accountLink) accountLink.hidden = config.accountRouteEnabled !== true;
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

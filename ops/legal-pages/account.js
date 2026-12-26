(() => {
  const byId = (id) => document.getElementById(id);
  const status = byId("status");
  const form = byId("link-form");

  const say = (message) => {
    status.textContent = message;
  };
  const show = (signedIn) => {
    byId("signed-in").hidden = !signedIn;
    byId("signed-out").hidden = signedIn;
    byId("sign-out").hidden = !signedIn;
  };

  const MESSAGES = {
    linked: (tag) => `${tag} is linked to you.`,
    verified: (tag) => `${tag} is linked to you and verified.`,
    taken: (tag) => `${tag} is linked to another Discord account. If it's yours, add its API token to take it back.`,
    invalid_tag: () => "That isn't a valid player tag.",
    invalid_token: (tag) => `That API token didn't match ${tag}. Copy a fresh one from the game and try again.`,
    concurrent_change: (tag) => `${tag} changed while we were checking it. Try again.`,
    rate_limited: () => "Too many tries. Wait a few minutes and try again.",
  };

  async function load(message) {
    const response = await fetch("/account/api/me", { headers: { Accept: "application/json" } });
    if (response.status === 401) {
      show(false);
      say(new URLSearchParams(location.search).has("error") ? "Sign-in didn't finish. Try again." : "");
      return;
    }
    if (!response.ok) throw new Error("unavailable");
    const data = await response.json();
    const list = byId("accounts");
    list.replaceChildren();
    for (const account of data.accounts) {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = account.playerName ? `${account.playerName} ${account.playerTag}` : account.playerTag;
      const state = document.createElement("span");
      state.textContent = account.verified ? "Verified" : "Linked";
      item.append(name, state);
      list.append(item);
    }
    show(true);
    say(message || `Signed in as ${data.user.name}.${data.accounts.length ? "" : " No accounts linked yet."}`);
  }

  const unavailable = () => say("Accounts are temporarily unavailable. Try again shortly.");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    say("Linking…");
    try {
      const response = await fetch("/account/api/links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playerTag: form.playerTag.value, token: form.token.value }),
      });
      if (response.status === 401) return await load();
      const result = await response.json();
      const describe = MESSAGES[result.outcome];
      if (!describe) return unavailable();
      if (response.ok) form.reset();
      await load(describe(result.playerTag));
    } catch {
      unavailable();
    } finally {
      button.disabled = false;
    }
  });

  byId("sign-out").addEventListener("click", async () => {
    try {
      await fetch("/auth/logout", { method: "POST" });
      await load();
      say("Signed out.");
    } catch {
      unavailable();
    }
  });

  load().catch(unavailable);
})();

(() => {
  const audiences = [
    ["all", "Everyone"], ["member", "Member"], ["leader", "Leader"], ["rep", "Rep"], ["admin", "Admin"],
  ];
  const state = { audience: "all", category: "all", query: "" };
  const filters = document.querySelector("#audience-filters");
  const categorySelect = document.querySelector("#category-filter");
  const results = document.querySelector("#results");
  const empty = document.querySelector("#empty");
  const template = document.querySelector("#command-card-template");
  let commands = [];

  function renderReviewedScreenshots(entries) {
    const grid = document.querySelector("#capture-grid");
    const section = document.querySelector(".captures");
    const knownReferences = new Set(["linklist-01", "linklist-02", "linklist-03"]);
    const reviewed = entries.filter((entry) => knownReferences.has(entry.ref) &&
      /^images\/[a-z0-9-]+\.(?:png|webp|jpg)$/.test(entry.image) &&
      entry.reviewed === true && entry.privacyReviewed === true && /^[0-9a-f]{7,40}$/.test(entry.capturedAtCommit));
    section.hidden = reviewed.length === 0;
    reviewed.forEach((entry) => {
      const figure = document.createElement("figure");
      const image = document.createElement("img");
      image.src = `/commands/${entry.image}`;
      image.alt = entry.alt;
      const caption = document.createElement("figcaption");
      const title = document.createElement("strong");
      title.textContent = `${entry.ref} · ${entry.caption}`;
      const provenance = document.createElement("small");
      provenance.textContent = `Synthetic Discord example · captured at ${entry.capturedAtCommit}`;
      caption.append(title, provenance);
      figure.append(image, caption);
      grid.append(figure);
    });
  }

  const slug = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

  audiences.forEach(([value, label]) => {
    const button = document.createElement("button");
    button.className = "filter-pill";
    button.type = "button";
    button.textContent = label;
    button.dataset.value = value;
    button.setAttribute("aria-pressed", value === state.audience ? "true" : "false");
    button.addEventListener("click", () => { state.audience = value; render(); });
    filters.append(button);
  });

  const cardFor = (command, category) => {
    const fragment = template.content.cloneNode(true);
    const card = fragment.querySelector(".command-card");
    const anchor = `${slug(command.name)}-${slug(category)}`;
    card.id = anchor;
    card.querySelector(".command-heading h2").textContent = `/${command.name}`;
    card.querySelector(".description").textContent = command.description || "Command details are available in Discord with /help.";
    card.querySelector(".audience-badge").textContent = command.audienceLabel;
    card.querySelector(".usage").textContent = command.usage;
    const status = card.querySelector(".status");
    if (command.capabilityNote) {
      status.hidden = false;
      status.textContent = command.capabilityNote;
    }
    const optionsWrap = card.querySelector(".options-wrap");
    if (command.options.length) {
      optionsWrap.hidden = false;
      card.querySelector(".options").innerHTML = command.options.map((option) => `<div class="option"><code>${esc(option.name)}</code><span>${esc(option.description || option.type)}${option.required ? " · required" : " · optional"}${option.autocomplete ? " · autocomplete" : ""}${option.choices?.length ? ` · ${esc(option.choices.join(", "))}` : ""}</span></div>`).join("");
    }
    const detailsWrap = card.querySelector(".details-wrap");
    if (command.details.length) {
      detailsWrap.hidden = false;
      card.querySelector(".details").innerHTML = command.details.map((detail) => `<li>${esc(detail)}</li>`).join("");
    }
    const examplesWrap = card.querySelector(".examples-wrap");
    if (command.examples.length) {
      examplesWrap.hidden = false;
      card.querySelector(".examples").innerHTML = command.examples.map((example) => `<div class="example-row"><code>${esc(example)}</code><button class="example-copy" type="button" aria-label="Copy example">Copy</button></div>`).join("");
      card.querySelectorAll(".example-copy").forEach((button) => button.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(button.parentElement.querySelector("code").textContent); button.textContent = "Copied"; setTimeout(() => { button.textContent = "Copy"; }, 1400); }
        catch { button.textContent = "Select to copy"; }
      }));
    }
    const link = card.querySelector(".permalink");
    link.href = `#${anchor}`;
    link.addEventListener("click", async (event) => {
      event.preventDefault();
      history.replaceState(null, "", `#${anchor}`);
      try { await navigator.clipboard.writeText(`${location.origin}${location.pathname}#${anchor}`); link.textContent = "✓"; setTimeout(() => { link.textContent = "↗"; }, 1400); }
      catch { location.hash = anchor; }
    });
    card.querySelector(".copy").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      try { await navigator.clipboard.writeText(command.usage); button.textContent = "Copied"; setTimeout(() => { button.textContent = "Copy"; }, 1400); }
      catch { button.textContent = "Select to copy"; }
    });
    return fragment;
  };

  function render() {
    filters.querySelectorAll("button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.value === state.audience)));
    const normalized = state.query.trim().toLowerCase();
    const filtered = commands.filter(({ command, category }) => {
      const audienceMatch = state.audience === "all" || command.audiences.includes(state.audience);
      const categoryMatch = state.category === "all" || category === state.category;
      const searchable = [command.name, command.description, command.usage, command.examples.join(" "), command.details.join(" "), command.options.map((item) => `${item.name} ${item.description}`).join(" "), category].join(" ").toLowerCase();
      return audienceMatch && categoryMatch && (!normalized || searchable.includes(normalized));
    });
    results.replaceChildren();
    let lastCategory = "";
    filtered.forEach(({ command, category }) => {
      if (category !== lastCategory) {
        const heading = document.createElement("h2");
        heading.className = "category-heading";
        heading.textContent = category;
        results.append(heading);
        lastCategory = category;
      }
      results.append(cardFor(command, category));
    });
    document.querySelector("#result-count").textContent = filtered.length;
    empty.hidden = filtered.length !== 0;
    if (location.hash) requestAnimationFrame(() => document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView({ block: "start" }));
  }

  categorySelect.addEventListener("change", () => { state.category = categorySelect.value; render(); });
  document.querySelector("#search").addEventListener("input", (event) => { state.query = event.currentTarget.value; render(); });
  document.querySelector("#clear-filters").addEventListener("click", () => {
    state.audience = "all"; state.category = "all"; state.query = "";
    document.querySelector("#search").value = ""; categorySelect.value = "all"; render();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "/" && !["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) { event.preventDefault(); document.querySelector("#search").focus(); }
  });

  fetch("/commands/catalog.json").then((response) => {
    if (!response.ok) throw new Error("Catalog could not be loaded");
    return response.json();
  }).then((catalog) => {
    commands = catalog.categories.flatMap((category) => category.commands.map((command) => ({ category: category.name, command })));
    [...new Set(catalog.categories.map((category) => category.name))].forEach((category) => {
      const option = document.createElement("option"); option.value = category; option.textContent = category; categorySelect.append(option);
    });
    render();
  }).catch(() => {
    results.innerHTML = '<p class="load-error">The command list is temporarily unavailable. Refresh the page to try again.</p>';
  });
  fetch("/commands/reviewed-screenshots.json").then((response) => response.ok ? response.json() : { screenshots: [] })
    .then((registry) => renderReviewedScreenshots(Array.isArray(registry.screenshots) ? registry.screenshots : []))
    .catch(() => {});
})();

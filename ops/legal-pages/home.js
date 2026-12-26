(() => {
  const root = document.documentElement;
  root.classList.add("js");
  const invite = document.getElementById("invite-link");
  if (invite && !invite.hidden) document.getElementById("tour-link").classList.add("quiet");

  // Stages of a war: tabs on wide screens. Phones show every stage in order, so the panels stay readable without tabs.
  const tabs = [...document.querySelectorAll('#phases [role="tab"]')];
  const select = (index, focus) => {
    tabs.forEach((tab, position) => {
      tab.setAttribute("aria-selected", String(position === index));
      tab.tabIndex = position === index ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = position !== index;
    });
    if (focus) tabs[index].focus();
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(index));
    tab.addEventListener("keydown", (event) => {
      const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(next, true);
    });
  });
  select(0);

  // Artwork comes from a small package kept outside the repository. Without it the page simply has no defenses.
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const shown = new Map();
  const route = /^\/assets\/weight-lab\/[a-f0-9]{64}\.(avif|webp|png)$/;
  const paint = (image) => {
    const state = shown.get(image);
    const source = state.animation && state.visible && !calm.matches && !document.hidden ? state.animation : state.still;
    if (image.getAttribute("src") !== source) image.src = source;
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) { shown.get(entry.target).visible = entry.isIntersecting; paint(entry.target); }
  }, { rootMargin: "48px" });
  const repaint = () => { for (const image of shown.keys()) paint(image); };
  calm.addEventListener("change", repaint);
  document.addEventListener("visibilitychange", repaint);
  const place = (slot, asset) => {
    // Scale by the visible drawing, not its padding, so sizes on the horizon can be compared.
    const { width, height, bounds: [x, y, w, h] } = asset.frame;
    const ratio = Math.sqrt((w * width) / (h * height));
    slot.style.setProperty("--w", ratio.toFixed(3));
    slot.style.setProperty("--h", (1 / ratio).toFixed(3));
    const image = document.createElement("img");
    image.alt = "";
    image.decoding = "async";
    for (const [side, value] of Object.entries({ width: 1 / w, height: 1 / h, left: -x / w, top: -y / h })) image.style[side] = `${(100 * value).toFixed(1)}%`;
    const animation = asset.animation && asset.animation.url;
    image.addEventListener("error", () => { const state = shown.get(image); if (state.animation && image.getAttribute("src") === state.animation) { state.animation = null; paint(image); } });
    shown.set(image, { still: asset.still.url, animation, visible: false });
    slot.append(image);
    paint(image);
    observer.observe(image);
  };
  root.classList.add("no-art");
  fetch("/assets/weight-lab/manifest.json", { credentials: "omit" })
    .then((response) => { if (!response.ok) throw new Error("no artwork package"); return response.json(); })
    .then((manifest) => {
      const assets = new Map(manifest.assets.map((asset) => [`${asset.key}:${asset.level}`, asset]));
      const slots = [...document.querySelectorAll("[data-art]")].map((slot) => [slot, assets.get(slot.dataset.art)]);
      const usable = (asset) => asset && asset.frame && asset.still && route.test(asset.still.url) && (!asset.animation || route.test(asset.animation.url));
      if (!slots.every(([, asset]) => usable(asset))) throw new Error("incomplete artwork package");
      root.classList.remove("no-art");
      for (const [slot, asset] of slots) place(slot, asset);
    })
    .catch(() => {});
})();

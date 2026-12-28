import { parseClashLayoutLink } from "./ClashLayoutLinkService";

/** Purpose: accept only a bare HTTPS origin, so a typo keeps posted links on the official host. */
export function resolveLayoutLinkOrigin(env: NodeJS.ProcessEnv): string | null | "invalid_config" {
  const origin = String(env.DUSK_LAYOUT_LINK_ORIGIN ?? "").trim();
  if (!origin) return null;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.origin === origin ? origin : "invalid_config";
  } catch {
    return "invalid_config";
  }
}

/**
 * Purpose: the URL every posted layout link uses. With the tracked redirect configured it carries the
 * record id (to count the open) and the Clash layout id (so the ingress can still forward a visitor while
 * the bot is down). Without it, the official link is returned unchanged.
 */
export function buildLayoutOpenUrl(
  layout: { id: string; layoutLink: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const origin = resolveLayoutLinkOrigin(env);
  if (!origin || origin === "invalid_config") return layout.layoutLink;
  try {
    const { layoutId } = parseClashLayoutLink(layout.layoutLink);
    return `${origin}/l/${encodeURIComponent(layout.id)}?id=${encodeURIComponent(layoutId)}`;
  } catch {
    return layout.layoutLink;
  }
}

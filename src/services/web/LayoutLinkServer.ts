import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { dozzleLog } from "../../helper/dozzleLogger";
import { parseClashLayoutLink } from "../ClashLayoutLinkService";
import { resolveLayoutLinkOrigin } from "../LayoutOpenLink";
import { layoutService, type LayoutService } from "../LayoutService";
import { isMirrorPollingMode } from "../PollingModeService";
import { runtimeLifecycle } from "../RuntimeLifecycle";

/**
 * The public tracked layout redirect (`GET /l/<recordId>?id=<clash layout id>`). It has its own listener,
 * off unless DUSK_LAYOUT_LINK_ORIGIN is set, takes no sign-in and stores nothing about the visitor. It only
 * ever redirects to the official Clash host.
 */

const DEFAULT_PORT = 8084;
const DEFAULT_LOOKUP_TIMEOUT_MS = 2_000;
const PATH = /^\/l\/([A-Za-z0-9_-]{1,64})$/;
const AUTOMATED_AGENT =
  /bot\b|bot\/|crawler|spider|preview|facebookexternalhit|whatsapp|embedly|slurp|curl\/|wget\/|python-|headless/i;

export type LayoutLinkStore = {
  findById: (id: string) => Promise<{ id: string; layoutLink: string } | null>;
  recordOpen: (id: string) => Promise<boolean>;
};

/** Purpose: read the opt-in settings; anything unsafe keeps the listener off. */
export function resolveLayoutLinkServerConfig(
  env: NodeJS.ProcessEnv,
): { port: number; host: string } | null | "invalid_config" {
  const origin = resolveLayoutLinkOrigin(env);
  if (origin === null || origin === "invalid_config") return origin;
  const rawPort = String(env.DUSK_LAYOUT_LINK_PORT ?? "").trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return "invalid_config";
  return { port, host: String(env.DUSK_WEB_HOST ?? "").trim() || "127.0.0.1" };
}

/** Purpose: tell a person's tap from link previews, crawlers and prefetch, which are not counted. */
function isHumanOpen(request: IncomingMessage): boolean {
  if (request.method !== "GET") return false;
  const agent = String(request.headers["user-agent"] ?? "").trim();
  if (!agent || AUTOMATED_AGENT.test(agent)) return false;
  const purpose = ["purpose", "sec-purpose", "x-purpose", "x-moz"]
    .map((name) => String(request.headers[name] ?? ""))
    .join(" ");
  return !/prefetch|prerender|preview/i.test(purpose);
}

/** Purpose: accept only an official Clash layout link as a redirect target. */
function officialTarget(layoutLink: string | null): string | null {
  if (!layoutLink) return null;
  try {
    return new URL(parseClashLayoutLink(layoutLink).layoutLink).href;
  } catch {
    return null;
  }
}

/** Purpose: the official link named by the URL itself, for when the record cannot be read. */
function fallbackTarget(layoutId: string | null): string | null {
  if (!layoutId) return null;
  return officialTarget(
    `https://link.clashofclans.com/en?action=OpenLayout&id=${encodeURIComponent(layoutId)}`,
  );
}

function end(response: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...headers });
  response.end();
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("lookup_timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Purpose: answer one tap. The redirect is sent before the write, and a record that cannot be read in time
 * falls back to the layout named in the URL, so counting never delays or blocks the visitor.
 */
export function createLayoutLinkHandler(deps: { layouts: LayoutLinkStore; lookupTimeoutMs?: number }) {
  const lookupTimeoutMs = deps.lookupTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://layout-link.invalid");
    } catch {
      return end(response, 404);
    }
    const id = PATH.exec(url.pathname)?.[1];
    if (!id) return end(response, 404);
    if (request.method !== "GET" && request.method !== "HEAD") return end(response, 405, { Allow: "GET, HEAD" });

    let record: { id: string; layoutLink: string } | null = null;
    let readFailed = false;
    try {
      record = await withTimeout(deps.layouts.findById(id), lookupTimeoutMs);
    } catch {
      readFailed = true;
      dozzleLog.warn("[layout-link] event=lookup_failed");
    }

    // A stored link is authoritative; the URL's own id is used only when there is no record to read.
    const target = record ? officialTarget(record.layoutLink) : fallbackTarget(url.searchParams.get("id"));
    if (!target) return end(response, 404);
    end(response, 302, { Location: target });

    if (readFailed || !record || !isHumanOpen(request)) return;
    // The visitor is already on the way: a failed write only loses this one count.
    await runtimeLifecycle
      .run(() => deps.layouts.recordOpen(record!.id))
      .catch(() => dozzleLog.warn("[layout-link] event=record_failed"));
  };
}

/** Purpose: start the redirect listener on the active runtime when an origin is configured. */
export function startLayoutLinkServer(
  env: NodeJS.ProcessEnv,
  layouts: Pick<LayoutService, "findById" | "recordOpen"> = layoutService,
): http.Server | null {
  const config = resolveLayoutLinkServerConfig(env);
  if (config === null) return null;
  if (isMirrorPollingMode(env)) {
    dozzleLog.warn("[layout-link] event=not_started reason=mirror_mode");
    return null;
  }
  if (config === "invalid_config") {
    dozzleLog.error("[layout-link] event=not_started reason=invalid_config");
    return null;
  }
  const handler = createLayoutLinkHandler({ layouts });
  const server = http.createServer({ maxHeaderSize: 8192 }, (request, response) => void handler(request, response));
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.maxConnections = 64;
  server.on("error", (error: NodeJS.ErrnoException) =>
    dozzleLog.error(`[layout-link] event=listener_error code=${error.code ?? "unknown"}`),
  );
  runtimeLifecycle.onIntakeClose("layout_link", () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  }));
  server.listen(config.port, config.host, () =>
    dozzleLog.info(`[layout-link] event=listening host=${config.host} port=${config.port}`),
  );
  return server;
}

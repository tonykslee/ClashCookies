import http from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLayoutLinkHandler,
  resolveLayoutLinkServerConfig,
  type LayoutLinkStore,
} from "../src/services/web/LayoutLinkServer";

const OFFICIAL = "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3AAAAAAg_x";
const QUERY = "?id=TH18%3AWB%3AAAAAAg_x";
const BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1";

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function store(overrides: Partial<LayoutLinkStore> = {}) {
  return {
    findById: vi.fn(async (id: string) => (id === "layout1" ? { id, layoutLink: OFFICIAL } : null)),
    recordOpen: vi.fn(async () => true),
    ...overrides,
  };
}

async function request(
  layouts: LayoutLinkStore,
  path: string,
  init: { method?: string; headers?: Record<string, string>; lookupTimeoutMs?: number } = {},
) {
  const handler = createLayoutLinkHandler({ layouts, lookupTimeoutMs: init.lookupTimeoutMs });
  const server = http.createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new Promise<{ status: number; location?: string }>((resolve, reject) => {
    http
      .request(
        { port, host: "127.0.0.1", path, method: init.method ?? "GET", headers: init.headers ?? { "user-agent": BROWSER } },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, location: res.headers.location });
        },
      )
      .on("error", reject)
      .end();
  });
}

describe("tracked layout link", () => {
  it("redirects to the stored official link and records the open", async () => {
    const layouts = store();
    expect(await request(layouts, `/l/layout1${QUERY}`)).toEqual({ status: 302, location: OFFICIAL });
    expect(layouts.recordOpen).toHaveBeenCalledWith("layout1");
  });

  it("uses the current link, not the one named in an old URL", async () => {
    const result = await request(store(), "/l/layout1?id=TH9%3AWB%3Aold");
    expect(result.location).toBe(OFFICIAL);
  });

  it.each([
    ["HEAD request", { method: "HEAD", headers: { "user-agent": BROWSER } }],
    ["Discord preview bot", { headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" } }],
    ["Facebook preview bot", { headers: { "user-agent": "facebookexternalhit/1.1" } }],
    ["prefetch", { headers: { "user-agent": BROWSER, "sec-purpose": "prefetch;prerender" } }],
    ["missing user agent", { headers: {} }],
  ])("forwards but does not count a %s", async (_name, init) => {
    const layouts = store();
    expect(await request(layouts, `/l/layout1${QUERY}`, init)).toEqual({ status: 302, location: OFFICIAL });
    expect(layouts.recordOpen).not.toHaveBeenCalled();
  });

  it("still redirects when the write fails", async () => {
    const layouts = store({ recordOpen: vi.fn(async () => Promise.reject(new Error("db down"))) });
    expect((await request(layouts, `/l/layout1${QUERY}`)).location).toBe(OFFICIAL);
  });

  it("falls back to the link named in the URL when the lookup fails or hangs", async () => {
    const failing = store({ findById: vi.fn(async () => Promise.reject(new Error("db down"))) });
    expect((await request(failing, `/l/layout1${QUERY}`)).location).toBe(OFFICIAL);
    const hanging = store({ findById: vi.fn(() => new Promise<null>(() => undefined)) });
    expect((await request(hanging, `/l/layout1${QUERY}`, { lookupTimeoutMs: 20 })).location).toBe(OFFICIAL);
    expect(hanging.recordOpen).not.toHaveBeenCalled();
  });

  it.each([
    "/l/unknown",
    "/l/unknown?id=https%3A%2F%2Fevil.example",
    "/l/../etc",
    "/l/a/b?id=TH18%3AWB%3Aabc",
    "/",
  ])("answers 404 for %s", async (path) => {
    const layouts = store();
    expect(await request(layouts, path)).toEqual({ status: 404, location: undefined });
    expect(layouts.recordOpen).not.toHaveBeenCalled();
  });

  it("keeps a forged id inside the id parameter of the official host", async () => {
    const layouts = store();
    const result = await request(layouts, "/l/unknown?id=TH18%3AWB%3Aa%26action%3DOther%23");
    expect(new URL(result.location!).host).toBe("link.clashofclans.com");
    expect(new URL(result.location!).searchParams.get("action")).toBe("OpenLayout");
    expect(layouts.recordOpen).not.toHaveBeenCalled();
  });

  it("never redirects to another host, even for a bad stored link", async () => {
    const layouts = store({ findById: vi.fn(async (id: string) => ({ id, layoutLink: "https://evil.example/x" })) });
    expect((await request(layouts, "/l/layout1")).status).toBe(404);
  });

  it("refuses other methods", async () => {
    const layouts = store();
    expect((await request(layouts, `/l/layout1${QUERY}`, { method: "POST" })).status).toBe(405);
    expect(layouts.recordOpen).not.toHaveBeenCalled();
  });

  it("stays off until a plain HTTPS origin is configured", () => {
    expect(resolveLayoutLinkServerConfig({})).toBeNull();
    expect(resolveLayoutLinkServerConfig({ DUSK_LAYOUT_LINK_ORIGIN: "http://duskhq.xyz" })).toBe("invalid_config");
    expect(resolveLayoutLinkServerConfig({ DUSK_LAYOUT_LINK_ORIGIN: "https://duskhq.xyz/path" })).toBe("invalid_config");
    expect(resolveLayoutLinkServerConfig({ DUSK_LAYOUT_LINK_ORIGIN: "https://duskhq.xyz" })).toEqual({
      port: 8084,
      host: "127.0.0.1",
    });
  });
});

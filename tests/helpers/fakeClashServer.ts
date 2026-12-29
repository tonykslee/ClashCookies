import http from "node:http";
import type { AddressInfo } from "node:net";

export type FakeClashReply = {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Never answer, so the client's own timeout ends the request. */
  stall?: boolean;
};

export type FakeClashRequest = { method: string; path: string; atMs: number };

/** A loopback stand-in for the Clash API. Tests use it with synthetic keys only. */
export async function startFakeClashServer(
  reply: (request: FakeClashRequest) => FakeClashReply = () => ({}),
) {
  const requests: FakeClashRequest[] = [];
  const server = http.createServer((req, res) => {
    const request = {
      method: req.method ?? "GET",
      path: decodeURIComponent(req.url ?? "/"),
      atMs: Date.now(),
    };
    requests.push(request);
    req.resume();
    const answer = reply(request);
    if (answer.stall) return;
    res.writeHead(answer.status ?? 200, {
      "content-type": "application/json",
      ...answer.headers,
    });
    res.end(JSON.stringify(answer.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

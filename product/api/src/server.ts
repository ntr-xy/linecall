// The HTTP server: the app (app.ts) and WS /v1/live (live.ts) on one Bun.serve, with the transport's own limits.
//
//   - a connection idle `idleTimeoutSecs` (no bytes either way: a slow body included) is closed by Bun; it outlasts the
//     app's request timeout, so a pending answer (the drip's wait) ends in the app's 504, not a dropped connection;
//   - bodies over MAX_READING_BYTES (the largest any route accepts) are refused by Bun before they are read; each
//     route's own limit (64 KiB unless documented) is the app's;
//   - WebSocket idleness and backpressure are the hub's (Bun's own idle timeout is off; it closes a connection over the
//     backpressure limit as a backstop).

import type { OpenAPIHono } from "@hono/zod-openapi";
import { EVERY_ANSWER, MAX_READING_BYTES, type AppEnv } from "./app";
import { clientAddress, type Cidr } from "./limits";
import type { Connection, Live, LiveOptions } from "./live";

/**
 * Bun closes an HTTP connection idle this long (seconds), even while its handler is still working (a slow answer is a
 * reset, not a late response): it must outlast the app's request timeout (REQUEST_TIMEOUT_MS), which must outlast the
 * drip's wait (DRIP_WAIT_MS), so a slow answer ends in the app's 504.
 */
export const IDLE_TIMEOUT_SECS = 45;

export type ServerOptions = {
  port: number;
  hostname?: string;
  app: OpenAPIHono<AppEnv>;
  live: Live;
  liveOptions: LiveOptions;
  trustedProxies: readonly Cidr[];
  /** HTTP connections idle this long are closed (default IDLE_TIMEOUT_SECS: longer than the app's request timeout). */
  idleTimeoutSecs?: number;
};

export function serve(o: ServerOptions) {
  return Bun.serve<Connection>({
    port: o.port,
    ...(o.hostname ? { hostname: o.hostname } : {}),
    idleTimeout: o.idleTimeoutSecs ?? IDLE_TIMEOUT_SECS,
    maxRequestBodySize: MAX_READING_BYTES,
    fetch(req, srv) {
      const ip = srv.requestIP(req)?.address ?? null;
      if (new URL(req.url).pathname !== "/v1/live") return o.app.fetch(req, { ip });
      // The upgrade's refusals are this server's own answers, not the app's: they carry what every answer does.
      const refuse = (error: string, status: number) => Response.json({ error }, { status, headers: EVERY_ANSWER });
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
        return refuse("WS /v1/live: upgrade to a WebSocket", 426);
      const client = clientAddress(ip, req.headers.get("x-forwarded-for") ?? undefined, o.trustedProxies);
      const admitted = o.live.admit(client, req.headers.get("origin"));
      if (!admitted.ok) return refuse(admitted.error, admitted.status);
      if (srv.upgrade(req, { data: admitted.connection })) return undefined;
      o.live.release(admitted.connection);
      return refuse("not a valid WebSocket upgrade", 400);
    },
    websocket: {
      maxPayloadLength: o.liveOptions.maxMessageBytes,
      backpressureLimit: o.liveOptions.maxBufferedBytes,
      closeOnBackpressureLimit: true,
      idleTimeout: 0,
      sendPings: false,
      open: (ws) => o.live.opened(ws),
      message: (ws, m) => o.live.message(ws, m),
      pong: (ws) => o.live.pong(ws),
      close: (ws) => o.live.closed(ws),
    },
  });
}

// WS /v1/live (product/api DESIGN.md §10): the API says which keys changed under a topic; the app refetches them over
// REST, so the stream can never disagree with the routes. One socket per app, shared by every subscriber: topics are
// reference-counted, re-sent after every reconnect, and the socket reconnects with capped, jittered backoff.
//
// Every change of state (opened, dropped) is told to every subscriber as `all`: while the socket was down anything may
// have changed, and when it drops, polling takes over from the state it last knew.

/** `connecting` until the first open; `open` while notifications flow; `down` between a drop and the next open. */
export type LiveState = "connecting" | "open" | "down";

/** The keys that changed under a topic, or `all` when the channel cannot say (it reconnected or dropped). */
export type Changed = readonly string[] | "all";

export interface LiveChannel {
  state(): LiveState;
  onState(listener: (s: LiveState) => void): () => void;
  /** Listen to a topic (e.g. `round:tokyo-yasukuni`); the returned function stops listening. */
  subscribe(topic: string, listener: (changed: Changed) => void): () => void;
}

/** What the channel needs from a WebSocket (the browser's, or a test's). */
export interface SocketLike {
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  readyState: number;
  send(data: string): void;
  close(): void;
}

export type ChannelOptions = {
  connect?: (url: string) => SocketLike;
  /** Backoff bounds, ms (defaults 1 s and 30 s). */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** For tests: timers and randomness. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  random?: () => number;
};

const OPEN = 1;

export function liveChannel(url: string, o: ChannelOptions = {}): LiveChannel {
  const connect = o.connect ?? ((u: string) => new WebSocket(u) as unknown as SocketLike);
  const minDelay = o.minDelayMs ?? 1_000;
  const maxDelay = o.maxDelayMs ?? 30_000;
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const random = o.random ?? Math.random;

  const topics = new Map<string, Set<(c: Changed) => void>>();
  const stateListeners = new Set<(s: LiveState) => void>();
  let state: LiveState = "connecting";
  let socket: SocketLike | null = null;
  let failures = 0;
  let retry: unknown = null;

  const send = (op: "subscribe" | "unsubscribe", list: string[]) => {
    if (socket?.readyState === OPEN && list.length > 0) socket.send(JSON.stringify({ op, topics: list }));
  };

  const setState = (s: LiveState) => {
    if (s === state) return;
    state = s;
    for (const l of stateListeners) l(s);
    for (const listeners of topics.values()) for (const l of listeners) l("all");
  };

  const open = () => {
    retry = null;
    const ws = connect(url);
    socket = ws;
    ws.onopen = () => {
      failures = 0;
      send("subscribe", [...topics.keys()]);
      setState("open");
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      let msg: { type?: unknown; topic?: unknown; keys?: unknown };
      try {
        msg = JSON.parse(e.data) as typeof msg;
      } catch {
        return; // The API only sends JSON; anything else is not a notification.
      }
      if (msg.type !== "changed" || typeof msg.topic !== "string" || !Array.isArray(msg.keys)) return;
      const keys = msg.keys.filter((k): k is string => typeof k === "string");
      for (const l of topics.get(msg.topic) ?? []) l(keys);
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      setState("down");
      // Exponential backoff with full jitter, so a restarted API is not met by every client at once.
      const ceiling = Math.min(maxDelay, minDelay * 2 ** failures++);
      retry = setTimer(open, minDelay + random() * (ceiling - minDelay));
    };
  };

  return {
    state: () => state,
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    subscribe(topic, listener) {
      let listeners = topics.get(topic);
      if (!listeners) {
        listeners = new Set();
        topics.set(topic, listeners);
        send("subscribe", [topic]);
      }
      listeners.add(listener);
      if (socket === null && retry === null) open();
      return () => {
        const set = topics.get(topic);
        if (!set?.delete(listener) || set.size > 0) return;
        topics.delete(topic);
        send("unsubscribe", [topic]);
        if (topics.size === 0 && retry !== null) {
          clearTimer(retry);
          retry = null;
        }
      };
    },
  };
}

/** The WebSocket URL of an API base URL (http → ws, https → wss). */
export function liveUrl(apiBase: string): string {
  const u = new URL("/v1/live", apiBase);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.toString();
}

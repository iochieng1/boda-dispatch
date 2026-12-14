import type {
  ClientToServerEvents,
  Job,
  ServerToClientEvents,
} from "@boda-dispatch/shared";
import { io, type Socket } from "socket.io-client";

export type RiderSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export type SocketConnectionState =
  "connected" | "reconnecting" | "disconnected";

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

/**
 * Opens an authenticated Socket.IO connection for the signed-in rider's room
 * (`rider:<id>`). Refreshes the token in place (`auth:refresh`) before it
 * expires and reconnects automatically on patchy mobile data.
 */
export const connectRiderSocket = (options: {
  baseUrl: string;
  getToken: () => Promise<string>;
  getExpiresAt: () => number | null;
  onJobAssigned: (job: Job) => void;
  onJobUpdated: (job: Job) => void;
  onConnectionChange: (state: SocketConnectionState) => void;
  onReconnect: () => void;
}): { disconnect: () => void } => {
  let closed = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let socket: RiderSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = RETRY_MIN_MS;

  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearRefreshTimer = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  };

  const scheduleRefresh = () => {
    clearRefreshTimer();
    const expiresAt = options.getExpiresAt();
    if (!expiresAt || closed) return;
    // Refresh 90s before token expiry so the socket keeps its room without dropping.
    const delayMs = Math.max(5_000, expiresAt - Date.now() - 90_000);
    refreshTimer = setTimeout(() => {
      if (closed || !socket?.connected) return;
      void options
        .getToken()
        .then((token) => {
          if (closed || !socket?.connected) return;
          socket.emit("auth:refresh", { token }, (ack) => {
            if (ack.ok) {
              scheduleRefresh();
            }
          });
        })
        .catch(() => {
          // Next reconnect or API call will handle offline / sign-out.
        });
    }, delayMs);
  };

  // Called before every handshake (first connect and each reconnect), so a
  // reconnect after a long time in the background never sends a stale token.
  const auth = (cb: (data: object) => void) => {
    options
      .getToken()
      .then((token) => cb({ token }))
      .catch(() => cb({}));
  };

  const connectSocket = (): RiderSocket => {
    const s: RiderSocket = io(options.baseUrl, {
      auth,
      reconnection: true,
      reconnectionDelay: 1_500,
      reconnectionDelayMax: 15_000,
      transports: ["websocket", "polling"],
    });

    s.on("connect", () => {
      clearRetryTimer();
      retryDelayMs = RETRY_MIN_MS;
      options.onConnectionChange("connected");
      scheduleRefresh();
      options.onReconnect();
    });

    s.on("disconnect", (reason) => {
      clearRefreshTimer();
      options.onConnectionChange("disconnected");
      // The server drops the socket when its token runs out (`auth:expired`);
      // socket.io won't reconnect on its own after a server-side disconnect.
      if (reason === "io server disconnect" && !closed) s.connect();
    });

    s.io.on("reconnect_attempt", () => {
      options.onConnectionChange("reconnecting");
    });

    s.on("connect_error", () => {
      options.onConnectionChange("reconnecting");
      // socket.io-client gives up for good when the server's auth middleware
      // rejects the handshake (s.active is false); keep trying ourselves, with
      // a fresh token each time, until the rider signs out.
      if (!s.active && !closed && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!closed) s.connect();
        }, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
      }
    });

    s.on("job:assigned", ({ job }) => {
      options.onJobAssigned(job);
    });

    s.on("job:updated", ({ job }) => {
      options.onJobUpdated(job);
    });

    return s;
  };

  socket = connectSocket();

  return {
    disconnect() {
      closed = true;
      clearRefreshTimer();
      clearRetryTimer();
      socket?.disconnect();
      socket = null;
    },
  };
};

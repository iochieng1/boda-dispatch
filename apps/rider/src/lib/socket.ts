import type {
  ClientToServerEvents,
  Job,
  ServerToClientEvents,
} from "@boda-dispatch/shared";
import { io, type Socket } from "socket.io-client";

export type RiderSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export type SocketConnectionState =
  "connected" | "reconnecting" | "disconnected";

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

  void options
    .getToken()
    .then((initialToken) => {
      if (closed) return;

      socket = io(options.baseUrl, {
        auth: { token: initialToken },
        reconnection: true,
        reconnectionDelay: 1_500,
        reconnectionDelayMax: 15_000,
        transports: ["websocket", "polling"],
      });

      socket.on("connect", () => {
        options.onConnectionChange("connected");
        scheduleRefresh();
        options.onReconnect();
      });

      socket.on("disconnect", () => {
        clearRefreshTimer();
        options.onConnectionChange("disconnected");
      });

      socket.io.on("reconnect_attempt", () => {
        options.onConnectionChange("reconnecting");
        void options
          .getToken()
          .then((fresh) => {
            if (socket) socket.auth = { token: fresh };
          })
          .catch(() => {});
      });

      socket.on("connect_error", () => {
        options.onConnectionChange("reconnecting");
      });

      socket.on("auth:expired", () => {
        void options
          .getToken()
          .then((fresh) => {
            if (socket && !closed) {
              socket.auth = { token: fresh };
              socket.connect();
            }
          })
          .catch(() => {});
      });

      socket.on("job:assigned", ({ job }) => {
        options.onJobAssigned(job);
      });

      socket.on("job:updated", ({ job }) => {
        options.onJobUpdated(job);
      });
    })
    .catch(() => {
      options.onConnectionChange("disconnected");
    });

  return {
    disconnect() {
      closed = true;
      clearRefreshTimer();
      socket?.disconnect();
      socket = null;
    },
  };
};

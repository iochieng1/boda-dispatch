import { createAdapter } from "@socket.io/redis-adapter";
import {
  type ClientToServerEvents,
  DISPATCH_ROOM,
  riderRoom,
  type ServerToClientEvents,
  SOCKET_UNAUTHORIZED,
  socketAuthSchema,
} from "@boda-dispatch/shared";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";

import { type Principal, verifyAnyAccessToken } from "../auth/authenticate.js";

export type SocketData = {
  /** A dispatcher (joins the dispatch room) or a rider (their own room). */
  principal: Principal;
  /** When the socket's current access token expires (epoch ms). */
  tokenExpiresAt: number;
};

type InterServerEvents = Record<string, never>;

export type SocketServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

const principalId = (p: Principal) =>
  p.kind === "dispatcher" ? p.dispatcher.id : p.rider.id;

const samePrincipal = (a: Principal, b: Principal) =>
  a.kind === b.kind && principalId(a) === principalId(b);

const principalLog = (p: Principal) =>
  p.kind === "dispatcher"
    ? { dispatcherId: p.dispatcher.id }
    : { riderId: p.rider.id };

/**
 * Attaches Socket.IO to Fastify's HTTP server. The Redis adapter relays
 * broadcasts through Redis pub/sub, so an event emitted on one instance reaches
 * sockets connected to every other instance.
 *
 * Auth: the handshake must carry a valid access token (`auth: { token }`) or
 * the connection is refused. A dispatcher's socket joins the dispatch room; a
 * rider's joins only their own room, so riders hear about their own jobs. Access tokens are short-lived, so a connected
 * client sends `auth:refresh` with its next token before the current one
 * expires; the socket (its id and rooms) stays as it is. A socket whose token
 * runs out without a refresh gets `auth:expired` and is disconnected.
 */
export const attachSocketServer = (
  app: FastifyInstance,
  redis: Redis,
  /** Redis channel prefix; instances that should share events share it. */
  channel = "socket.io",
) => {
  const pubClient = redis.duplicate();
  const subClient = redis.duplicate();

  for (const client of [pubClient, subClient]) {
    client.on("error", (err) =>
      app.log.error({ err }, "Socket.IO Redis adapter error"),
    );
  }

  const io: SocketServer = new Server(app.server, {
    cors: { origin: app.config.CORS_ORIGINS },
  });

  // The adapter subscribes as soon as it's created and doesn't handle a
  // failure, so creating it while Redis is unreachable leaves unhandled
  // rejections, which crash Node. Attach it once the subscriber is ready;
  // until then the default in-memory adapter serves this instance alone.
  // ioredis re-subscribes by itself after later reconnects.
  subClient.once("ready", () => {
    io.adapter(createAdapter(pubClient, subClient, { key: channel }));
    app.log.debug("Socket.IO Redis adapter attached");
  });

  // Timers can't live on socket.data: the adapter may serialise it.
  const expiryTimers = new WeakMap<AppSocket, NodeJS.Timeout>();

  const scheduleExpiry = (socket: AppSocket, expiresAt: number) => {
    clearTimeout(expiryTimers.get(socket));
    socket.data.tokenExpiresAt = expiresAt;
    const timer = setTimeout(
      () => {
        app.log.debug({ socketId: socket.id }, "Socket token expired");
        socket.emit("auth:expired");
        socket.disconnect();
      },
      Math.max(0, expiresAt - Date.now()),
    );
    timer.unref();
    expiryTimers.set(socket, timer);
  };

  io.use(async (socket, next) => {
    const parsed = socketAuthSchema.safeParse(socket.handshake.auth);
    const result = parsed.success
      ? await verifyAnyAccessToken(app, parsed.data.token).catch((err) => {
          app.log.error({ err }, "Socket auth failed");
          return undefined;
        })
      : undefined;

    if (!result) {
      return next(new Error(SOCKET_UNAUTHORIZED));
    }

    socket.data.principal = result.principal;
    socket.data.tokenExpiresAt = result.claims.exp * 1000;
    next();
  });

  io.on("connection", (socket) => {
    const { principal } = socket.data;
    app.log.debug(
      { socketId: socket.id, ...principalLog(principal) },
      "Socket connected",
    );

    scheduleExpiry(socket, socket.data.tokenExpiresAt);
    void socket.join(
      principal.kind === "dispatcher"
        ? DISPATCH_ROOM
        : riderRoom(principal.rider.id),
    );

    socket.on("auth:refresh", async (payload, ack) => {
      if (typeof ack !== "function") return;

      const parsed = socketAuthSchema.safeParse(payload);
      const result = parsed.success
        ? await verifyAnyAccessToken(app, parsed.data.token).catch(
            () => undefined,
          )
        : undefined;

      // A token for anyone else must not take over this socket (or its rooms).
      if (!result || !samePrincipal(result.principal, socket.data.principal)) {
        return ack({ ok: false, error: SOCKET_UNAUTHORIZED });
      }

      const expiresAt = result.claims.exp * 1000;
      socket.data.principal = result.principal;
      scheduleExpiry(socket, expiresAt);
      ack({ ok: true, expiresAt: new Date(expiresAt).toISOString() });
    });

    socket.on("disconnect", () => {
      clearTimeout(expiryTimers.get(socket));
      expiryTimers.delete(socket);
    });

    socket.emit("server:hello", {
      socketId: socket.id,
      serverTime: new Date().toISOString(),
    });
  });

  // Sockets are long-lived: drop them first so the HTTP server can close.
  app.addHook("preClose", async () => {
    io.local.disconnectSockets(true);
  });

  app.addHook("onClose", async () => {
    await io.close();
    pubClient.disconnect();
    subClient.disconnect();
  });

  return io;
};

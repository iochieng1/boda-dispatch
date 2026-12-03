import { z } from "zod";

import type { SocketAuth, SocketAuthRefreshAck } from "./auth.js";
import { jobSchema } from "./jobs.js";
import { riderSchema } from "./riders.js";

/** Every authenticated dispatcher's socket joins this room. */
export const DISPATCH_ROOM = "dispatch";

/** A rider's sockets join their own room, and only that one. */
export const riderRoom = (riderId: string) => `rider:${riderId}`;

/**
 * Carries the job as it is after the write. Events can arrive out of order or
 * twice, so clients keep whichever copy has the higher `version`.
 */
export const jobEventSchema = z.object({ job: jobSchema });
export type JobEvent = z.infer<typeof jobEventSchema>;

/** A rider was added or changed (dispatchers only). */
export const riderEventSchema = z.object({ rider: riderSchema });
export type RiderEvent = z.infer<typeof riderEventSchema>;

export const serverHelloSchema = z.object({
  socketId: z.string().min(1),
  serverTime: z.iso.datetime(),
});
export type ServerHello = z.infer<typeof serverHelloSchema>;

/** Events the server emits to clients. */
export interface ServerToClientEvents {
  "server:hello": (payload: ServerHello) => void;
  /** A job was created. */
  "job:created": (payload: JobEvent) => void;
  /**
   * A job was edited, assigned, advanced or cancelled. A rider gets it for
   * their own jobs, including one taken off them (its `assignedRiderId` is no
   * longer theirs), so they can drop it.
   */
  "job:updated": (payload: JobEvent) => void;
  /** Riders only: a job was just assigned to this rider. */
  "job:assigned": (payload: JobEvent) => void;
  /** Dispatchers only: a rider was added, edited or went on or off call. */
  "rider:updated": (payload: RiderEvent) => void;
  /**
   * The socket's access token expired without an `auth:refresh`. The server
   * disconnects right after; the client should refresh and reconnect.
   */
  "auth:expired": () => void;
}

/** Events clients emit to the server. */
export interface ClientToServerEvents {
  /**
   * Swaps in a fresh access token on a live socket, so an expiring token
   * doesn't cost the client its connection (or its rooms).
   */
  "auth:refresh": (
    payload: SocketAuth,
    ack: (result: SocketAuthRefreshAck) => void,
  ) => void;
}

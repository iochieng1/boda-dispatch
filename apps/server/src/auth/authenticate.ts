import type { DispatcherProfile, Rider } from "@boda-dispatch/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { dispatchers } from "../db/schema.js";
import { findRider } from "../riders/service.js";

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/**
 * Dispatcher tokens carry no role (they came first); rider tokens carry
 * `role: "rider"`. Ids are random UUIDs in separate tables, but the role is
 * still checked, so a rider's token is never looked up as a dispatcher's.
 */
export type AccessTokenClaims = {
  sub: string;
  role?: "rider";
  iat: number;
  exp: number;
};

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; role?: "rider" };
    user: AccessTokenClaims;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    authenticateRider: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
  }

  interface FastifyRequest {
    dispatcher: DispatcherProfile;
    rider: Rider;
  }
}

/** Loads a dispatcher by id; undefined if they no longer exist. */
export const findDispatcher = async (
  app: FastifyInstance,
  id: string,
): Promise<DispatcherProfile | undefined> => {
  const [dispatcher] = await app.db
    .select({
      id: dispatchers.id,
      email: dispatchers.email,
      name: dispatchers.name,
    })
    .from(dispatchers)
    .where(eq(dispatchers.id, id))
    .limit(1);
  return dispatcher;
};

const verifyClaims = (
  app: FastifyInstance,
  token: unknown,
): AccessTokenClaims | undefined => {
  if (typeof token !== "string" || token.length === 0) return undefined;
  try {
    return app.jwt.verify<AccessTokenClaims>(token);
  } catch {
    return undefined;
  }
};

/** Who a valid access token belongs to. */
export type Principal =
  | { kind: "dispatcher"; dispatcher: DispatcherProfile }
  | { kind: "rider"; rider: Rider };

/**
 * Verifies an access token, of either kind, and loads who it belongs to.
 * Returns undefined for a missing, expired, tampered or foreign token, or a
 * deleted user, so HTTP and socket auth reject them all the same way.
 */
export const verifyAnyAccessToken = async (
  app: FastifyInstance,
  token: unknown,
): Promise<{ principal: Principal; claims: AccessTokenClaims } | undefined> => {
  const claims = verifyClaims(app, token);
  if (!claims) return undefined;

  if (claims.role === "rider") {
    const rider = await findRider(app.db, claims.sub);
    return rider && { principal: { kind: "rider", rider }, claims };
  }
  const dispatcher = await findDispatcher(app, claims.sub);
  return (
    dispatcher && { principal: { kind: "dispatcher", dispatcher }, claims }
  );
};

/** Like verifyAnyAccessToken, for a dispatcher's token only. */
export const verifyAccessToken = async (
  app: FastifyInstance,
  token: unknown,
): Promise<
  { dispatcher: DispatcherProfile; claims: AccessTokenClaims } | undefined
> => {
  const result = await verifyAnyAccessToken(app, token);
  return result?.principal.kind === "dispatcher"
    ? { dispatcher: result.principal.dispatcher, claims: result.claims }
    : undefined;
};

const bearerToken = (request: FastifyRequest) =>
  // Auth schemes are case-insensitive (RFC 7235): "bearer" is fine too.
  /^Bearer\s+(\S+)\s*$/i.exec(request.headers.authorization ?? "")?.[1];

const unauthorized = (reply: FastifyReply) =>
  reply.code(401).send({
    statusCode: 401,
    error: "Unauthorized",
    message: "Missing or invalid access token",
  });

const forbidden = (reply: FastifyReply, message: string) =>
  reply.code(403).send({ statusCode: 403, error: "Forbidden", message });

/**
 * preHandler for dispatcher routes: verifies the Bearer access token and puts
 * the dispatcher on `request.dispatcher`. A valid rider token gets 403: the
 * rider is signed in, but this isn't theirs to do.
 */
export const authenticate = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  const result = await verifyAnyAccessToken(
    request.server,
    bearerToken(request),
  );
  if (!result) return unauthorized(reply);
  if (result.principal.kind !== "dispatcher") {
    return forbidden(reply, "Only dispatchers can do this");
  }
  request.dispatcher = result.principal.dispatcher;
};

/**
 * preHandler for rider routes (`/v1/rider/*`): puts the rider on
 * `request.rider`. A dispatcher's token gets 403.
 */
export const authenticateRider = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  const result = await verifyAnyAccessToken(
    request.server,
    bearerToken(request),
  );
  if (!result) return unauthorized(reply);
  if (result.principal.kind !== "rider") {
    return forbidden(reply, "This is for riders");
  }
  request.rider = result.principal.rider;
};

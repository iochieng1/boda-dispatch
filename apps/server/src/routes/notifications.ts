import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { ackAssignmentNotification } from "../notifications/service.js";
import { parseInput } from "./validate.js";

/**
 * `/v1/notifications`: push receipts the rider app sends without an access
 * token, from a background task that may run while the app isn't open.
 */
const notificationRoutes: FastifyPluginAsync = async (app) => {
  app.post("/:id/ack", async (request, reply) => {
    const params = parseInput(
      z.object({ id: z.uuid() }),
      request.params,
      reply,
      "notification id",
    );
    if (!params) return reply;
    const found = await ackAssignmentNotification(app.db, null, params.id);
    if (!found) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Notification not found",
      });
    }
    return { ok: true as const };
  });
};

export default notificationRoutes;

import type { FastifyBaseLogger } from "fastify";

import type { Config } from "../config.js";

export type PushMessage = {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  channelId?: string;
  sound?: "default";
  priority?: "default" | "normal" | "high";
};

export type PushSendResult =
  | { status: "ok"; ticketId?: string | undefined }
  | { status: "invalid_token"; message: string }
  | { status: "error"; message: string };

/**
 * Sends mobile push notifications. Sits behind an interface so development and
 * tests never hit the network, and Expo Push (FCM / APNs) can be swapped out
 * without touching the rest of the server.
 */
export interface PushSender {
  send(messages: PushMessage[]): Promise<PushSendResult[]>;
}

/** Development: writes push payloads to the log instead of sending them. */
export const consolePushSender = (log: FastifyBaseLogger): PushSender => ({
  async send(messages) {
    for (const msg of messages) {
      log.info(
        { to: msg.to, title: msg.title, body: msg.body, data: msg.data },
        "Push (not sent: PUSH_PROVIDER=console)",
      );
    }
    return messages.map(() => ({ status: "ok" }));
  },
});

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_BATCH_SIZE = 100;

type ExpoPushTicket =
  | { status: "ok"; id?: string }
  | {
      status: "error";
      message?: string;
      details?: { error?: string };
    };

type ExpoPushResponse = {
  data?: ExpoPushTicket[];
  errors?: { message?: string }[];
};

const isExpoToken = (token: string) =>
  /^(?:Exponent|Expo)PushToken\[[^\]]+\]$/.test(token);

/**
 * Expo Push Service sender (delivers via FCM on Android and APNs on iOS).
 * Chunks requests to Expo's 100-message limit and surfaces DeviceNotRegistered
 * as `invalid_token` so stale tokens can be pruned.
 */
export const expoPushSender = (
  options: {
    accessToken?: string | undefined;
    fetch?: typeof fetch;
  } = {},
): PushSender => {
  const doFetch = options.fetch ?? fetch;

  return {
    async send(messages) {
      if (messages.length === 0) return [];
      const results: PushSendResult[] = [];

      for (let i = 0; i < messages.length; i += EXPO_BATCH_SIZE) {
        const batch = messages.slice(i, i + EXPO_BATCH_SIZE);
        const validIndexes: number[] = [];
        const batchResults: PushSendResult[] = new Array(batch.length);
        const payload: PushMessage[] = [];

        batch.forEach((msg, idx) => {
          if (!isExpoToken(msg.to)) {
            batchResults[idx] = {
              status: "invalid_token",
              message: "Not a valid Expo push token",
            };
          } else {
            validIndexes.push(idx);
            payload.push(msg);
          }
        });

        if (payload.length > 0) {
          const headers: Record<string, string> = {
            accept: "application/json",
            "accept-encoding": "gzip, deflate",
            "content-type": "application/json",
          };
          if (options.accessToken) {
            headers.authorization = `Bearer ${options.accessToken}`;
          }

          try {
            const res = await doFetch(EXPO_PUSH_URL, {
              method: "POST",
              headers,
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(15_000),
            });

            if (!res.ok) {
              for (const idx of validIndexes) {
                batchResults[idx] = {
                  status: "error",
                  message: `Expo push service answered ${res.status}`,
                };
              }
            } else {
              const json = (await res.json()) as ExpoPushResponse;
              const tickets = json.data ?? [];
              validIndexes.forEach((idx, ticketIdx) => {
                const ticket = tickets[ticketIdx];
                if (!ticket) {
                  batchResults[idx] = {
                    status: "error",
                    message:
                      json.errors?.[0]?.message ?? "Missing Expo push ticket",
                  };
                } else if (ticket.status === "ok") {
                  batchResults[idx] = { status: "ok", ticketId: ticket.id };
                } else if (ticket.details?.error === "DeviceNotRegistered") {
                  batchResults[idx] = {
                    status: "invalid_token",
                    message: ticket.message ?? "DeviceNotRegistered",
                  };
                } else {
                  batchResults[idx] = {
                    status: "error",
                    message: ticket.message ?? "Expo push error",
                  };
                }
              });
            }
          } catch (err) {
            const message =
              err instanceof Error ? err.message : "Expo push request failed";
            for (const idx of validIndexes) {
              batchResults[idx] = { status: "error", message };
            }
          }
        }

        results.push(...batchResults);
      }

      return results;
    },
  };
};

export const createPushSender = (
  config: Config,
  log: FastifyBaseLogger,
): PushSender => {
  switch (config.PUSH_PROVIDER) {
    case "console":
      return consolePushSender(log);
    case "expo":
      return expoPushSender({ accessToken: config.EXPO_ACCESS_TOKEN });
  }
};

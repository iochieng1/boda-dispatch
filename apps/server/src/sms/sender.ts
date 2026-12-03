import type { FastifyBaseLogger } from "fastify";

import type { Config } from "../config.js";

/**
 * Sends text messages. The provider sits behind this interface so the server
 * doesn't care who delivers them, and tests and development don't send real
 * ones. `to` is a normalised Kenyan number (2547XXXXXXXX).
 */
export interface SmsSender {
  send(to: string, message: string): Promise<void>;
}

/** Development: writes the message to the log instead of sending it. */
export const consoleSmsSender = (log: FastifyBaseLogger): SmsSender => ({
  async send(to, message) {
    log.info({ to, message }, "SMS (not sent: SMS_PROVIDER=console)");
  },
});

const AFRICAS_TALKING_URLS = {
  live: "https://api.africastalking.com/version1/messaging",
  sandbox: "https://api.sandbox.africastalking.com/version1/messaging",
};

type AfricasTalkingReply = {
  SMSMessageData?: {
    Message?: string;
    Recipients?: { status?: string; statusCode?: number }[];
  };
};

/**
 * Africa's Talking bulk SMS. The username "sandbox" talks to their sandbox,
 * which delivers to the simulator rather than to phones.
 */
export const africasTalkingSmsSender = (options: {
  username: string;
  apiKey: string;
  senderId?: string | undefined;
  fetch?: typeof fetch;
}): SmsSender => {
  const url =
    options.username === "sandbox"
      ? AFRICAS_TALKING_URLS.sandbox
      : AFRICAS_TALKING_URLS.live;
  const doFetch = options.fetch ?? fetch;

  return {
    async send(to, message) {
      const body = new URLSearchParams({
        username: options.username,
        to: `+${to}`,
        message,
        ...(options.senderId && { from: options.senderId }),
      });
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          apiKey: options.apiKey,
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`Africa's Talking answered ${res.status}`);
      }
      const reply = (await res.json()) as AfricasTalkingReply;
      const recipient = reply.SMSMessageData?.Recipients?.[0];
      // 100 Processed, 101 Sent, 102 Queued; anything else wasn't accepted.
      if (
        !recipient?.statusCode ||
        recipient.statusCode < 100 ||
        recipient.statusCode > 102
      ) {
        throw new Error(
          `Africa's Talking refused the SMS: ${recipient?.status ?? reply.SMSMessageData?.Message ?? "no recipient"}`,
        );
      }
    },
  };
};

export const createSmsSender = (
  config: Config,
  log: FastifyBaseLogger,
): SmsSender => {
  switch (config.SMS_PROVIDER) {
    case "console":
      return consoleSmsSender(log);
    case "africastalking":
      return africasTalkingSmsSender({
        username: config.AFRICASTALKING_USERNAME!,
        apiKey: config.AFRICASTALKING_API_KEY!,
        senderId: config.AFRICASTALKING_SENDER_ID,
      });
  }
};

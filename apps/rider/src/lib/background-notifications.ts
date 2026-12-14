import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";

import { getApiUrl } from "./config";
import { parseBackgroundPushData } from "./notification-helpers";

/**
 * Acknowledges job-assignment pushes that arrive while the app is in the
 * background, so the server doesn't also text the rider. The in-app listeners
 * only run in the foreground or on a tap.
 *
 * Uses the unauthenticated receipt endpoint: the task may run without the app
 * open, and refreshing tokens here could race the app's own refresh.
 *
 * Android only runs this for a killed app if the push is data-only, so a
 * rider whose app was swiped away still gets the SMS if they don't tap.
 */
export const JOB_PUSH_RECEIPT_TASK = "job-push-receipt";

TaskManager.defineTask<Notifications.NotificationTaskPayload>(
  JOB_PUSH_RECEIPT_TASK,
  async ({ data, error }) => {
    if (error) return;
    const push = parseBackgroundPushData(data);
    if (!push) return;
    try {
      await fetch(
        `${getApiUrl()}/v1/notifications/${encodeURIComponent(push.notificationId)}/ack`,
        { method: "POST" },
      );
    } catch {
      // Offline: the server's SMS fallback will reach the rider instead.
    }
  },
);

/** Must run at module scope, early, so the task exists when the OS wakes the app. */
export const registerJobPushReceiptTask = () => {
  void Notifications.registerTaskAsync(JOB_PUSH_RECEIPT_TASK).catch(() => {
    // Unsupported (e.g. Expo Go): foreground and tap acks still work.
  });
};

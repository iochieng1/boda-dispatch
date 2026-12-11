import type { PushPlatform } from "@boda-dispatch/shared";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { JOB_ASSIGNED_CHANNEL_ID } from "./notification-helpers";

export {
  JOB_ASSIGNED_CHANNEL_ID,
  parseJobDeepLink,
  parseJobPushData,
} from "./notification-helpers";

/** Ensures foreground notifications still show an alert and play sound. */
export const configureForegroundNotifications = () => {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });
};

/** Creates the high-importance Android channel used for job assignments. */
export const setupAndroidNotificationChannel = async (): Promise<void> => {
  if (Platform.OS !== "android") return;
  await Notifications.setNotificationChannelAsync(JOB_ASSIGNED_CHANNEL_ID, {
    name: "Job Assignments",
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: "#16a34a",
    sound: "default",
  });
};

export type PushTokenRegistration = {
  token: string;
  platform: PushPlatform;
};

/**
 * Requests notification permission and retrieves the device's Expo Push Token
 * (backed by FCM on Android and APNs on iOS). Returns null on simulators or
 * when permission is denied — the server will automatically fall back to SMS.
 */
export const acquirePushToken =
  async (): Promise<PushTokenRegistration | null> => {
    await setupAndroidNotificationChannel();

    if (!Device.isDevice) {
      return null;
    }

    const { status: existingStatus } =
      await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;
    if (existingStatus !== "granted") {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }
    if (finalStatus !== "granted") {
      return null;
    }

    const projectId =
      (
        Constants.expoConfig?.extra as
          { eas?: { projectId?: string } } | undefined
      )?.eas?.projectId ?? Constants.easConfig?.projectId;

    const response = projectId
      ? await Notifications.getExpoPushTokenAsync({ projectId })
      : await Notifications.getExpoPushTokenAsync();

    return {
      token: response.data,
      platform: Platform.OS === "ios" ? "ios" : "android",
    };
  };

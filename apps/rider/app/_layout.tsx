import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { Stack, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import {
  configureForegroundNotifications,
  parseJobDeepLink,
  parseJobPushData,
  setupAndroidNotificationChannel,
} from "../src/lib/notifications";
import { RiderProvider, useRider } from "../src/state/rider-context";

configureForegroundNotifications();

const NavigationShell = () => {
  const {
    authStatus,
    pendingJobId,
    setPendingJobId,
    ackNotification,
    refreshJobs,
  } = useRider();
  const router = useRouter();
  const segments = useSegments();
  const handledNotificationIds = useRef(new Set<string>());

  // Ensure Android high-priority channel exists on launch.
  useEffect(() => {
    void setupAndroidNotificationChannel();
  }, []);

  // Push notification received (foreground) + tapped (background or cold start).
  useEffect(() => {
    const handleResponse = (
      response: Notifications.NotificationResponse | null,
    ) => {
      if (!response) return;
      const data = parseJobPushData(response.notification.request.content.data);
      if (!data) return;
      if (handledNotificationIds.current.has(data.notificationId)) return;
      handledNotificationIds.current.add(data.notificationId);

      void ackNotification(data.notificationId);
      setPendingJobId(data.jobId);
    };

    // Cold-start tap: the app was completely closed when the rider tapped the push.
    void Notifications.getLastNotificationResponseAsync().then(handleResponse);

    const receivedSub = Notifications.addNotificationReceivedListener(
      (notification) => {
        const data = parseJobPushData(notification.request.content.data);
        if (!data) return;
        void ackNotification(data.notificationId);
        void refreshJobs();
      },
    );

    const responseSub =
      Notifications.addNotificationResponseReceivedListener(handleResponse);

    return () => {
      receivedSub.remove();
      responseSub.remove();
    };
  }, [ackNotification, refreshJobs, setPendingJobId]);

  // Handle SMS fallback deep links (bodadispatch://jobs/<id>?code=...).
  useEffect(() => {
    const handleUrl = (url: string | null) => {
      if (!url) return;
      const parsed = parseJobDeepLink(url);
      if (parsed) {
        setPendingJobId(parsed.jobId);
      }
    };

    void Linking.getInitialURL().then(handleUrl);
    const sub = Linking.addEventListener("url", ({ url }) => handleUrl(url));
    return () => sub.remove();
  }, [setPendingJobId]);

  // Auth route guard + open any pending job tapped from a push or deep link.
  useEffect(() => {
    if (authStatus === "loading") return;

    const firstSegment = segments[0];
    if (authStatus === "unauthenticated") {
      if (firstSegment !== "login") {
        router.replace("/login");
      }
      return;
    }

    if (pendingJobId) {
      const target = pendingJobId;
      setPendingJobId(null);
      if (firstSegment !== "jobs") {
        router.replace("/jobs");
      }
      router.push(`/jobs/${target}`);
      return;
    }

    if (firstSegment !== "jobs") {
      router.replace("/jobs");
    }
  }, [authStatus, segments, pendingJobId, router, setPendingJobId]);

  if (authStatus === "loading") {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" color="#16a34a" />
      </View>
    );
  }

  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: "#0f172a" },
        headerTintColor: "#ffffff",
        headerTitleStyle: { fontWeight: "700" },
        contentStyle: { backgroundColor: "#f8fafc" },
      }}
    >
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen
        name="login"
        options={{ title: "Rider Sign In", headerShown: false }}
      />
      <Stack.Screen name="jobs/index" options={{ title: "My Jobs" }} />
      <Stack.Screen name="jobs/[id]" options={{ title: "Job Details" }} />
    </Stack>
  );
};

export default function RootLayout() {
  return (
    <RiderProvider>
      <StatusBar style="light" />
      <NavigationShell />
    </RiderProvider>
  );
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#0f172a",
  },
});

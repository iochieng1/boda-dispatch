import type { ConfigContext, ExpoConfig } from "expo/config";

const DEFAULT_EAS_PROJECT_ID = "c9f6b47b-3b08-4a0c-8ff2-2b2d2b4cbd92";

export default ({ config }: ConfigContext): ExpoConfig => {
  const easProjectId =
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID || DEFAULT_EAS_PROJECT_ID;
  const googleServicesFile = process.env.GOOGLE_SERVICES_JSON;

  return {
    ...config,
    owner: "iochieng1",
    name: "Boda Dispatch Rider",
    slug: "boda-dispatch-rider",
    scheme: "bodadispatch",
    version: "0.1.0",
    orientation: "portrait",
    icon: "./assets/icon.png",
    userInterfaceStyle: "light",
    ios: {
      supportsTablet: false,
      bundleIdentifier: "com.bodadispatch.rider",
      // Lets the push receipt task run when a job push arrives in the background.
      infoPlist: { UIBackgroundModes: ["remote-notification"] },
    },
    android: {
      package: "com.bodadispatch.rider",
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#0f172a",
      },
      ...(googleServicesFile ? { googleServicesFile } : {}),
    },
    plugins: [
      "expo-router",
      "expo-secure-store",
      "expo-sqlite",
      [
        "expo-splash-screen",
        {
          image: "./assets/splash.png",
          resizeMode: "contain",
          backgroundColor: "#0f172a",
        },
      ],
      [
        "expo-notifications",
        {
          icon: "./assets/notification-icon.png",
          color: "#16a34a",
          defaultChannel: "job-assignments",
        },
      ],
    ],
    experiments: {
      typedRoutes: false,
    },
    extra: {
      router: {},
      eas: { projectId: easProjectId },
    },
  };
};

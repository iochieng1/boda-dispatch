import { Platform } from "react-native";

const DEFAULT_API_URL =
  Platform.OS === "android" ? "http://10.0.2.2:4000" : "http://localhost:4000";

/** Base URL of the Boda Dispatch Fastify API (no trailing slash). */
export const getApiUrl = (): string => {
  const configured = process.env.EXPO_PUBLIC_API_URL?.trim();
  return (configured || DEFAULT_API_URL).replace(/\/+$/, "");
};

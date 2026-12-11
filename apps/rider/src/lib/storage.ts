import type { Rider } from "@boda-dispatch/shared";
import * as SecureStore from "expo-secure-store";

const SESSION_KEY = "boda_dispatch_rider_session_v1";
const PUSH_TOKEN_KEY = "boda_dispatch_rider_push_token_v1";

export type StoredSession = {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds when accessToken expires. */
  expiresAt: number;
  rider: Rider;
};

export const loadStoredSession = async (): Promise<StoredSession | null> => {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (
      typeof parsed.accessToken !== "string" ||
      typeof parsed.refreshToken !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      !parsed.rider?.id
    ) {
      return null;
    }
    return parsed as StoredSession;
  } catch {
    return null;
  }
};

export const saveStoredSession = async (
  session: StoredSession,
): Promise<void> => {
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(session));
};

export const clearStoredSession = async (): Promise<void> => {
  await SecureStore.deleteItemAsync(SESSION_KEY);
};

export const loadStoredPushToken = async (): Promise<string | null> => {
  try {
    return await SecureStore.getItemAsync(PUSH_TOKEN_KEY);
  } catch {
    return null;
  }
};

export const saveStoredPushToken = async (token: string): Promise<void> => {
  await SecureStore.setItemAsync(PUSH_TOKEN_KEY, token);
};

export const clearStoredPushToken = async (): Promise<void> => {
  await SecureStore.deleteItemAsync(PUSH_TOKEN_KEY);
};

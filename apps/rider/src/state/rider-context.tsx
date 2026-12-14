import type { Job, Rider } from "@boda-dispatch/shared";
import NetInfo from "@react-native-community/netinfo";
import * as Crypto from "expo-crypto";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState } from "react-native";

import {
  createRiderApiClient,
  OfflineError,
  type RiderApiClient,
  SignedOutError,
} from "../lib/api";
import { getApiUrl } from "../lib/config";
import {
  clearCachedJobs,
  loadCachedJobs,
  replaceCachedJobs,
  sqliteOutboxStore,
  upsertCachedJob,
} from "../lib/db";
import { acquirePushToken } from "../lib/notifications";
import {
  applyPendingToJobs,
  applyPendingToRider,
  type DisplayJob,
  flushRiderOutbox,
  type QueuedRiderMutation,
  type RiderMutationPayload,
} from "../lib/outbox";
import { connectRiderSocket, type SocketConnectionState } from "../lib/socket";
import {
  clearPendingLogout,
  clearStoredPushToken,
  clearStoredSession,
  loadPendingLogout,
  loadStoredPushToken,
  loadStoredSession,
  savePendingLogout,
  saveStoredPushToken,
  saveStoredSession,
  type StoredSession,
} from "../lib/storage";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated";

type RiderContextValue = {
  authStatus: AuthStatus;
  rider: Rider | null;
  jobs: DisplayJob[];
  outbox: QueuedRiderMutation[];
  isOnline: boolean;
  isSyncing: boolean;
  isRefreshing: boolean;
  socketState: SocketConnectionState;
  pendingJobId: string | null;
  setPendingJobId: (jobId: string | null) => void;
  requestCode: (phone: string) => Promise<void>;
  signIn: (phone: string, code: string) => Promise<void>;
  signOut: () => Promise<void>;
  refreshJobs: () => Promise<void>;
  fetchJobById: (jobId: string) => Promise<Job | null>;
  acceptJob: (jobId: string) => Promise<void>;
  declineJob: (jobId: string, reason?: string) => Promise<void>;
  markPickedUp: (job: Job) => Promise<void>;
  markDelivered: (job: Job) => Promise<void>;
  setAvailability: (status: "AVAILABLE" | "OFFLINE") => Promise<void>;
  acceptJobByCode: (code: string) => Promise<Job>;
  ackNotification: (notificationId: string) => Promise<void>;
  dismissRefused: (seq: number) => Promise<void>;
  retrySync: () => Promise<void>;
};

const RiderContext = createContext<RiderContextValue | null>(null);

const mergeServerJob = (
  current: Job[],
  incoming: Job,
  riderId: string,
): Job[] => {
  const belongsAndOpen =
    incoming.assignedRiderId === riderId &&
    (incoming.status === "ASSIGNED" || incoming.status === "PICKED_UP");

  const existing = current.find((j) => j.id === incoming.id);
  if (existing && incoming.version < existing.version) {
    return current;
  }

  const without = current.filter((j) => j.id !== incoming.id);
  if (!belongsAndOpen) {
    return without;
  }
  return [incoming, ...without].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
};

export const RiderProvider = ({ children }: { children: ReactNode }) => {
  const [authStatus, setAuthStatus] = useState<AuthStatus>("loading");
  const [session, setSession] = useState<StoredSession | null>(null);
  const [serverJobs, setServerJobs] = useState<Job[]>([]);
  const [outbox, setOutbox] = useState<QueuedRiderMutation[]>([]);
  const [isOnline, setIsOnline] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [socketState, setSocketState] =
    useState<SocketConnectionState>("disconnected");
  const [pendingJobId, setPendingJobId] = useState<string | null>(null);

  const sessionRef = useRef<StoredSession | null>(null);
  const flushingRef = useRef(false);
  const flushAgainRef = useRef(false);

  const updateSession = useCallback(async (next: StoredSession) => {
    sessionRef.current = next;
    setSession(next);
    setAuthStatus("authenticated");
    await saveStoredSession(next);
  }, []);

  const clearSessionState = useCallback(async () => {
    const previousRiderId = sessionRef.current?.rider.id;
    sessionRef.current = null;
    setSession(null);
    setServerJobs([]);
    setOutbox([]);
    setSocketState("disconnected");
    setAuthStatus("unauthenticated");
    await clearStoredSession();
    if (previousRiderId) {
      await clearCachedJobs(previousRiderId);
    }
  }, []);

  const api: RiderApiClient = useMemo(
    () =>
      createRiderApiClient({
        baseUrl: getApiUrl(),
        session: {
          get: () => sessionRef.current,
          set: updateSession,
          clear: clearSessionState,
        },
      }),
    [updateSession, clearSessionState],
  );

  const applySyncedJob = useCallback((job: Job) => {
    const riderId = sessionRef.current?.rider.id;
    if (!riderId) return;
    setServerJobs((prev) => mergeServerJob(prev, job, riderId));
    void upsertCachedJob(riderId, job);
  }, []);

  const applySyncedRider = useCallback((rider: Rider) => {
    const current = sessionRef.current;
    if (!current) return;
    const updated: StoredSession = { ...current, rider };
    sessionRef.current = updated;
    setSession(updated);
    void saveStoredSession(updated);
  }, []);

  const reloadOutbox = useCallback(async (riderId: string) => {
    const rows = await sqliteOutboxStore.list(riderId);
    setOutbox(rows);
    return rows;
  }, []);

  const refreshJobs = useCallback(async () => {
    const riderId = sessionRef.current?.rider.id;
    if (!riderId) return;
    setIsRefreshing(true);
    try {
      const [jobs, me] = await Promise.all([api.listJobs(), api.getMe()]);
      setServerJobs(jobs);
      await replaceCachedJobs(riderId, jobs);
      applySyncedRider(me);
    } catch (err) {
      if (err instanceof OfflineError) return;
      if (err instanceof SignedOutError) return;
    } finally {
      setIsRefreshing(false);
    }
  }, [api, applySyncedRider]);

  const flushOutbox = useCallback(async () => {
    if (!sessionRef.current) return;
    if (flushingRef.current) {
      // A flush is running with its own snapshot of the queue: ask it to go
      // round again so mutations queued meanwhile aren't left waiting.
      flushAgainRef.current = true;
      return;
    }

    flushingRef.current = true;
    setIsSyncing(true);
    try {
      let refresh = false;
      do {
        flushAgainRef.current = false;
        const riderId = sessionRef.current?.rider.id;
        if (!riderId) break;
        const outcome = await flushRiderOutbox({
          riderId,
          store: sqliteOutboxStore,
          transport: api,
          onJobSynced: applySyncedJob,
          onRiderSynced: applySyncedRider,
        });
        await reloadOutbox(riderId);
        if (outcome.stoppedOffline || outcome.signedOut) break;
        if (outcome.applied > 0) refresh = true;
      } while (flushAgainRef.current);
      if (refresh) await refreshJobs();
    } finally {
      flushingRef.current = false;
      flushAgainRef.current = false;
      setIsSyncing(false);
    }
  }, [api, applySyncedJob, applySyncedRider, reloadOutbox, refreshJobs]);

  const enqueueMutation = useCallback(
    async (payload: RiderMutationPayload) => {
      const riderId = sessionRef.current?.rider.id;
      if (!riderId) return;
      await sqliteOutboxStore.add({
        id: Crypto.randomUUID(),
        riderId,
        queuedAt: new Date().toISOString(),
        state: { kind: "pending" },
        payload,
      });
      await reloadOutbox(riderId);
      void flushOutbox();
    },
    [reloadOutbox, flushOutbox],
  );

  // Hydrate persisted session, SQLite cached jobs, and SQLite outbox on startup.
  useEffect(() => {
    let active = true;
    void (async () => {
      const stored = await loadStoredSession();
      if (!active) return;
      if (!stored) {
        setAuthStatus("unauthenticated");
        return;
      }
      sessionRef.current = stored;
      setSession(stored);
      const [cached, queued] = await Promise.all([
        loadCachedJobs(stored.rider.id),
        sqliteOutboxStore.list(stored.rider.id),
      ]);
      if (!active) return;
      setServerJobs(cached);
      setOutbox(queued);
      setAuthStatus("authenticated");
    })();
    return () => {
      active = false;
    };
  }, []);

  // Replays a sign-out made offline, if any.
  const retryPendingLogout = useCallback(async () => {
    const pending = await loadPendingLogout();
    if (!pending) return;
    if (await api.sendLogout(pending.refreshToken, pending.pushToken)) {
      await clearPendingLogout();
    }
  }, [api]);

  // Monitor network reachability and automatically replay outbox when online returns.
  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const reachable =
        Boolean(state.isConnected) && state.isInternetReachable !== false;
      setIsOnline(reachable);
      if (!reachable) return;
      void retryPendingLogout();
      if (sessionRef.current) {
        void flushOutbox().then(() => refreshJobs());
      }
    });
    return () => unsubscribe();
  }, [flushOutbox, refreshJobs, retryPendingLogout]);

  // Flush & catch up whenever the app returns to the foreground.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active" && sessionRef.current) {
        void flushOutbox().then(() => refreshJobs());
      }
    });
    return () => subscription.remove();
  }, [flushOutbox, refreshJobs]);

  const riderId = session?.rider.id ?? null;

  // Register Expo/FCM push token, connect Socket.IO, and run initial sync on auth.
  useEffect(() => {
    if (authStatus !== "authenticated" || !riderId) return;

    void (async () => {
      try {
        const reg = await acquirePushToken();
        if (reg) {
          await saveStoredPushToken(reg.token);
          await api.registerPushToken(reg.token, reg.platform);
        }
      } catch {
        // Offline or simulator: server SMS fallback covers missing push tokens.
      }
    })();

    void flushOutbox().then(() => refreshJobs());

    const conn = connectRiderSocket({
      baseUrl: getApiUrl(),
      getToken: () => api.getValidAccessToken(),
      getExpiresAt: () => sessionRef.current?.expiresAt ?? null,
      onJobAssigned: (job) => applySyncedJob(job),
      onJobUpdated: (job) => applySyncedJob(job),
      onConnectionChange: setSocketState,
      onReconnect: () => {
        void flushOutbox().then(() => refreshJobs());
      },
    });

    return () => {
      conn.disconnect();
    };
  }, [authStatus, riderId, api, applySyncedJob, flushOutbox, refreshJobs]);

  const requestCode = useCallback(
    async (phone: string) => {
      await api.requestCode(phone);
    },
    [api],
  );

  const signIn = useCallback(
    async (phone: string, code: string) => {
      const next = await api.login(phone, code);
      const [cached, queued] = await Promise.all([
        loadCachedJobs(next.rider.id),
        sqliteOutboxStore.list(next.rider.id),
      ]);
      setServerJobs(cached);
      setOutbox(queued);
    },
    [api],
  );

  const signOut = useCallback(async () => {
    const pushToken = await loadStoredPushToken();
    const refreshToken = sessionRef.current?.refreshToken;
    const delivered = await api.logout(pushToken);
    if (!delivered && refreshToken) {
      // Offline: finish the server-side sign-out (revoke + drop push token)
      // when the network returns.
      await savePendingLogout({ refreshToken, pushToken });
    }
    await clearStoredPushToken();
  }, [api]);

  const fetchJobById = useCallback(
    async (jobId: string): Promise<Job | null> => {
      try {
        const job = await api.getJob(jobId);
        applySyncedJob(job);
        return job;
      } catch {
        return null;
      }
    },
    [api, applySyncedJob],
  );

  const acceptJob = useCallback(
    async (jobId: string) => {
      await enqueueMutation({ kind: "accept", jobId });
    },
    [enqueueMutation],
  );

  const declineJob = useCallback(
    async (jobId: string, reason?: string) => {
      await enqueueMutation({
        kind: "decline",
        jobId,
        ...(reason ? { reason } : {}),
      });
    },
    [enqueueMutation],
  );

  const markPickedUp = useCallback(
    async (job: Job) => {
      await enqueueMutation({
        kind: "job_status",
        jobId: job.id,
        status: "PICKED_UP",
        baseVersion: job.version,
      });
    },
    [enqueueMutation],
  );

  const markDelivered = useCallback(
    async (job: Job) => {
      await enqueueMutation({
        kind: "job_status",
        jobId: job.id,
        status: "DELIVERED",
        baseVersion: job.version,
      });
    },
    [enqueueMutation],
  );

  const setAvailability = useCallback(
    async (status: "AVAILABLE" | "OFFLINE") => {
      await enqueueMutation({ kind: "rider_status", status });
    },
    [enqueueMutation],
  );

  const acceptJobByCode = useCallback(
    async (code: string) => {
      const job = await api.acceptJobByCode(code, Crypto.randomUUID());
      applySyncedJob(job);
      return job;
    },
    [api, applySyncedJob],
  );

  const ackNotification = useCallback(
    async (notificationId: string) => {
      if (!sessionRef.current) return;
      try {
        await api.ackNotification(notificationId);
      } catch {
        // If offline, the server's SMS fallback will fire after the timeout.
      }
    },
    [api],
  );

  const dismissRefused = useCallback(
    async (seq: number) => {
      await sqliteOutboxStore.remove(seq);
      const id = sessionRef.current?.rider.id;
      if (id) await reloadOutbox(id);
    },
    [reloadOutbox],
  );

  const retrySync = useCallback(async () => {
    await flushOutbox();
    await refreshJobs();
  }, [flushOutbox, refreshJobs]);

  const jobs = useMemo(
    () => applyPendingToJobs(serverJobs, outbox),
    [serverJobs, outbox],
  );
  const rider = useMemo(
    () => applyPendingToRider(session?.rider ?? null, outbox),
    [session?.rider, outbox],
  );

  const value = useMemo<RiderContextValue>(
    () => ({
      authStatus,
      rider,
      jobs,
      outbox,
      isOnline,
      isSyncing,
      isRefreshing,
      socketState,
      pendingJobId,
      setPendingJobId,
      requestCode,
      signIn,
      signOut,
      refreshJobs,
      fetchJobById,
      acceptJob,
      declineJob,
      markPickedUp,
      markDelivered,
      setAvailability,
      acceptJobByCode,
      ackNotification,
      dismissRefused,
      retrySync,
    }),
    [
      authStatus,
      rider,
      jobs,
      outbox,
      isOnline,
      isSyncing,
      isRefreshing,
      socketState,
      pendingJobId,
      requestCode,
      signIn,
      signOut,
      refreshJobs,
      fetchJobById,
      acceptJob,
      declineJob,
      markPickedUp,
      markDelivered,
      setAvailability,
      acceptJobByCode,
      ackNotification,
      dismissRefused,
      retrySync,
    ],
  );

  return (
    <RiderContext.Provider value={value}>{children}</RiderContext.Provider>
  );
};

export const useRider = (): RiderContextValue => {
  const ctx = useContext(RiderContext);
  if (!ctx) throw new Error("useRider must be used within RiderProvider");
  return ctx;
};

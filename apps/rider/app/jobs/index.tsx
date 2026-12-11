import { useRouter } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";

import { JobCard } from "../../src/components/JobCard";
import { OfflineBanner } from "../../src/components/OfflineBanner";
import { useRider } from "../../src/state/rider-context";

export default function MyJobsScreen() {
  const {
    rider,
    jobs,
    outbox,
    isOnline,
    isSyncing,
    isRefreshing,
    socketState,
    refreshJobs,
    setAvailability,
    acceptJobByCode,
    dismissRefused,
    retrySync,
    signOut,
  } = useRider();
  const router = useRouter();

  const [showCodeBox, setShowCodeBox] = useState(false);
  const [smsCode, setSmsCode] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);

  const isBusy = rider?.status === "BUSY";
  const isAvailable = rider?.status === "AVAILABLE";

  const handleToggleCall = (nextOnCall: boolean) => {
    if (isBusy) return;
    void setAvailability(nextOnCall ? "AVAILABLE" : "OFFLINE");
  };

  const handleAcceptByCode = async () => {
    setCodeError(null);
    const trimmed = smsCode.trim().toUpperCase();
    if (trimmed.length < 6) {
      setCodeError("Enter the code from your SMS");
      return;
    }
    setCodeBusy(true);
    try {
      const job = await acceptJobByCode(trimmed);
      setSmsCode("");
      setShowCodeBox(false);
      router.push(`/jobs/${job.id}`);
    } catch (err) {
      setCodeError(
        err instanceof Error ? err.message : "Could not accept job with code",
      );
    } finally {
      setCodeBusy(false);
    }
  };

  const confirmSignOut = () => {
    Alert.alert(
      "Sign out",
      "You won't receive push notifications while signed out.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Sign out",
          style: "destructive",
          onPress: () => {
            void signOut();
          },
        },
      ],
    );
  };

  const connectionColor =
    !isOnline || socketState === "disconnected"
      ? "#ef4444"
      : socketState === "connected"
        ? "#22c55e"
        : "#f59e0b";

  const connectionLabel = !isOnline
    ? "Offline"
    : socketState === "connected"
      ? "Live"
      : socketState === "reconnecting"
        ? "Reconnecting…"
        : "Connecting…";

  return (
    <View style={styles.root}>
      {/* Rider status & availability bar */}
      <View style={styles.statusCard}>
        <View style={styles.riderInfo}>
          <Text style={styles.riderName}>{rider?.name ?? "Rider"}</Text>
          <View style={styles.connectionRow}>
            <View style={[styles.dot, { backgroundColor: connectionColor }]} />
            <Text style={styles.connectionText}>{connectionLabel}</Text>
          </View>
        </View>

        <View style={styles.toggleRow}>
          <View>
            <Text style={styles.toggleLabel}>
              {isBusy
                ? "Busy (set by dispatcher)"
                : isAvailable
                  ? "On call"
                  : "Off call"}
            </Text>
            <Text style={styles.toggleHint}>
              {isBusy
                ? "Ask dispatcher to release"
                : isAvailable
                  ? "Ready for new jobs"
                  : "Not taking new jobs"}
            </Text>
          </View>
          <Switch
            value={isAvailable}
            disabled={isBusy}
            onValueChange={handleToggleCall}
            trackColor={{ false: "#cbd5e1", true: "#86efac" }}
            thumbColor={isAvailable ? "#16a34a" : "#64748b"}
          />
        </View>
      </View>

      <OfflineBanner
        isOnline={isOnline}
        isSyncing={isSyncing}
        outbox={outbox}
        onRetry={() => void retrySync()}
        onDismissRefused={(seq) => void dismissRefused(seq)}
      />

      {/* Optional SMS accept code bar */}
      <View style={styles.actionsBar}>
        <Pressable onPress={() => setShowCodeBox((v) => !v)}>
          <Text style={styles.actionLink}>
            {showCodeBox ? "Hide SMS code" : "Accept via SMS code"}
          </Text>
        </Pressable>
        <Pressable onPress={confirmSignOut}>
          <Text style={styles.signOutLink}>Sign out</Text>
        </Pressable>
      </View>

      {showCodeBox && (
        <View style={styles.codeBox}>
          <View style={styles.codeRow}>
            <TextInput
              style={styles.codeInput}
              placeholder="SMS code (e.g. ABCD2345)"
              placeholderTextColor="#94a3b8"
              autoCapitalize="characters"
              value={smsCode}
              onChangeText={setSmsCode}
              editable={!codeBusy}
            />
            <Pressable
              style={styles.codeSubmit}
              disabled={codeBusy}
              onPress={handleAcceptByCode}
            >
              {codeBusy ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <Text style={styles.codeSubmitText}>Accept</Text>
              )}
            </Pressable>
          </View>
          {codeError && <Text style={styles.codeError}>{codeError}</Text>}
        </View>
      )}

      <FlatList
        data={jobs}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={() => void refreshJobs()}
            tintColor="#16a34a"
          />
        }
        renderItem={({ item }) => (
          <JobCard job={item} onPress={() => router.push(`/jobs/${item.id}`)} />
        )}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>No active jobs</Text>
            <Text style={styles.emptySub}>
              {isAvailable
                ? "You are on call. New jobs will notify you automatically."
                : "Switch yourself On call above when you are ready for deliveries."}
            </Text>
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    padding: 16,
    backgroundColor: "#f8fafc",
  },
  statusCard: {
    backgroundColor: "#ffffff",
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: "#e2e8f0",
    marginBottom: 12,
  },
  riderInfo: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#f1f5f9",
  },
  riderName: {
    fontSize: 16,
    fontWeight: "700",
    color: "#0f172a",
  },
  connectionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 999,
  },
  connectionText: {
    fontSize: 12,
    fontWeight: "600",
    color: "#475569",
  },
  toggleRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  toggleLabel: {
    fontSize: 15,
    fontWeight: "700",
    color: "#0f172a",
  },
  toggleHint: {
    fontSize: 12,
    color: "#64748b",
    marginTop: 2,
  },
  actionsBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  actionLink: {
    fontSize: 13,
    fontWeight: "600",
    color: "#1d4ed8",
  },
  signOutLink: {
    fontSize: 13,
    fontWeight: "600",
    color: "#64748b",
  },
  codeBox: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: "#cbd5e1",
    marginBottom: 12,
  },
  codeRow: {
    flexDirection: "row",
    gap: 8,
  },
  codeInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: "#cbd5e1",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 15,
    color: "#0f172a",
  },
  codeSubmit: {
    backgroundColor: "#16a34a",
    borderRadius: 8,
    paddingHorizontal: 16,
    justifyContent: "center",
  },
  codeSubmitText: {
    color: "#ffffff",
    fontWeight: "700",
    fontSize: 14,
  },
  codeError: {
    color: "#b91c1c",
    fontSize: 12,
    marginTop: 6,
  },
  listContent: {
    paddingBottom: 24,
  },
  empty: {
    alignItems: "center",
    paddingVertical: 48,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: "#334155",
  },
  emptySub: {
    fontSize: 14,
    color: "#64748b",
    textAlign: "center",
    marginTop: 6,
    lineHeight: 20,
  },
});

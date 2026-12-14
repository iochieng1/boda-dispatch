import { Pressable, StyleSheet, Text, View } from "react-native";

import type { QueuedRiderMutation } from "../lib/outbox";

export const OfflineBanner = ({
  isOnline,
  isSyncing,
  outbox,
  onRetry,
  onDismissRefused,
}: {
  isOnline: boolean;
  isSyncing: boolean;
  outbox: QueuedRiderMutation[];
  onRetry: () => void;
  onDismissRefused: (seq: number) => void;
}) => {
  const pendingCount = outbox.filter((m) => m.state.kind === "pending").length;
  const refused = outbox.filter((m) => m.state.kind === "refused");

  if (isOnline && pendingCount === 0 && refused.length === 0) {
    return null;
  }

  return (
    <View style={styles.container}>
      {(!isOnline || pendingCount > 0) && (
        <View
          style={[
            styles.banner,
            !isOnline ? styles.offlineBanner : styles.syncBanner,
          ]}
        >
          <View style={styles.bannerCopy}>
            <Text style={styles.bannerTitle}>
              {!isOnline
                ? "Offline — changes saved on phone"
                : isSyncing
                  ? "Syncing queued updates…"
                  : `${pendingCount} update${pendingCount === 1 ? "" : "s"} waiting to sync`}
            </Text>
            {pendingCount > 0 && !isOnline && (
              <Text style={styles.bannerSub}>
                {pendingCount} queued update{pendingCount === 1 ? "" : "s"} will
                sync automatically when network returns.
              </Text>
            )}
          </View>
          {isOnline && pendingCount > 0 && !isSyncing && (
            <Pressable style={styles.retryBtn} onPress={onRetry}>
              <Text style={styles.retryText}>Sync now</Text>
            </Pressable>
          )}
        </View>
      )}

      {refused.map((item) => (
        <View key={item.seq} style={[styles.banner, styles.refusedBanner]}>
          <View style={styles.bannerCopy}>
            <Text style={styles.refusedTitle}>
              Update couldn&apos;t be applied
            </Text>
            <Text style={styles.refusedSub}>
              {item.state.kind === "refused" ? item.state.message : ""}
            </Text>
          </View>
          <Pressable
            style={styles.dismissBtn}
            onPress={() => onDismissRefused(item.seq)}
          >
            <Text style={styles.dismissText}>Dismiss</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    gap: 8,
    marginBottom: 12,
  },
  banner: {
    borderRadius: 10,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  offlineBanner: {
    backgroundColor: "#fef3c7",
    borderWidth: 1,
    borderColor: "#f59e0b",
  },
  syncBanner: {
    backgroundColor: "#eff6ff",
    borderWidth: 1,
    borderColor: "#93c5fd",
  },
  refusedBanner: {
    backgroundColor: "#fef2f2",
    borderWidth: 1,
    borderColor: "#fca5a5",
  },
  bannerCopy: {
    flex: 1,
  },
  bannerTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: "#1e293b",
  },
  bannerSub: {
    fontSize: 12,
    color: "#475569",
    marginTop: 2,
  },
  refusedTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: "#991b1b",
  },
  refusedSub: {
    fontSize: 12,
    color: "#7f1d1d",
    marginTop: 2,
  },
  retryBtn: {
    backgroundColor: "#1d4ed8",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  retryText: {
    color: "#fff",
    fontSize: 12,
    fontWeight: "700",
  },
  dismissBtn: {
    backgroundColor: "#fee2e2",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  dismissText: {
    color: "#991b1b",
    fontSize: 12,
    fontWeight: "700",
  },
});

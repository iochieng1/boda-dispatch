import type { Job } from "@boda-dispatch/shared";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { OfflineBanner } from "../../src/components/OfflineBanner";
import { StatusBadge } from "../../src/components/StatusBadge";
import { useRider } from "../../src/state/rider-context";

const openMaps = (lat: number, lng: number, label: string) => {
  const encoded = encodeURIComponent(label);
  const url =
    Platform.OS === "ios"
      ? `maps:0,0?q=${encoded}@${lat},${lng}`
      : `geo:${lat},${lng}?q=${lat},${lng}(${encoded})`;
  void Linking.openURL(url).catch(() => {
    void Linking.openURL(
      `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}`,
    );
  });
};

export default function JobDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const {
    jobs,
    outbox,
    isOnline,
    isSyncing,
    fetchJobById,
    acceptJob,
    declineJob,
    markPickedUp,
    markDelivered,
    dismissRefused,
    retrySync,
  } = useRider();

  const [loadingRemote, setLoadingRemote] = useState(false);
  // Set when the job isn't (or is no longer) an open job of this rider: the
  // server's status when it still returned the job (e.g. DELIVERED), else null.
  const [closed, setClosed] = useState<{ status: Job["status"] | null } | null>(
    null,
  );

  const job = jobs.find((j) => j.id === id);

  // Cold-start push tap or deep link may arrive before the job list finishes fetching.
  useEffect(() => {
    if (job || !id) return;
    let active = true;
    setLoadingRemote(true);
    void fetchJobById(id).then((fetched) => {
      if (!active) return;
      setLoadingRemote(false);
      // My Jobs only holds open jobs, so a job the server still returns but
      // that isn't open (delivered, cancelled, reassigned) is closed here.
      const open =
        fetched &&
        (fetched.status === "ASSIGNED" || fetched.status === "PICKED_UP");
      if (!open) setClosed({ status: fetched?.status ?? null });
    });
    return () => {
      active = false;
    };
  }, [job, id, fetchJobById]);

  if (!job) {
    return (
      <View style={styles.centered}>
        {loadingRemote ? (
          <>
            <ActivityIndicator size="large" color="#16a34a" />
            <Text style={styles.muted}>Loading job…</Text>
          </>
        ) : closed?.status === "DELIVERED" ? (
          <>
            <Text style={styles.notFoundTitle}>Job delivered</Text>
            <Text style={styles.muted}>This job is complete.</Text>
            <Pressable
              style={styles.backBtn}
              onPress={() => router.replace("/jobs")}
            >
              <Text style={styles.backBtnText}>Back to My Jobs</Text>
            </Pressable>
          </>
        ) : closed ? (
          <>
            <Text style={styles.notFoundTitle}>Job unavailable</Text>
            <Text style={styles.muted}>
              This job may have been completed, cancelled, or reassigned.
            </Text>
            <Pressable
              style={styles.backBtn}
              onPress={() => router.replace("/jobs")}
            >
              <Text style={styles.backBtnText}>Back to My Jobs</Text>
            </Pressable>
          </>
        ) : null}
      </View>
    );
  }

  const handleDecline = () => {
    Alert.alert(
      "Decline this job?",
      "It will return to dispatch so another rider can take it.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Decline",
          style: "destructive",
          onPress: () => {
            void declineJob(job.id);
          },
        },
      ],
    );
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <OfflineBanner
        isOnline={isOnline}
        isSyncing={isSyncing}
        outbox={outbox}
        onRetry={() => void retrySync()}
        onDismissRefused={(seq) => void dismissRefused(seq)}
      />

      <View style={styles.card}>
        <StatusBadge
          status={job.status}
          accepted={job.acceptedAt !== null}
          pendingSync={job.hasPendingSync}
        />

        <Text style={styles.parcel}>{job.parcelDescription}</Text>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>PICKUP</Text>
          <Text style={styles.address}>{job.pickup.address}</Text>
          <Pressable
            style={styles.mapBtn}
            onPress={() =>
              openMaps(job.pickup.lat, job.pickup.lng, job.pickup.address)
            }
          >
            <Text style={styles.mapBtnText}>Open pickup in Maps</Text>
          </Pressable>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>DROP-OFF</Text>
          <Text style={styles.address}>{job.dropoff.address}</Text>
          <Pressable
            style={styles.mapBtn}
            onPress={() =>
              openMaps(job.dropoff.lat, job.dropoff.lng, job.dropoff.address)
            }
          >
            <Text style={styles.mapBtnText}>Open drop-off in Maps</Text>
          </Pressable>
        </View>
      </View>

      {/* Action buttons — all go through the offline SQLite outbox */}
      <View style={styles.actions}>
        {job.pendingDecline ? (
          <View style={styles.infoBox}>
            <Text style={styles.infoText}>
              Decline saved offline. It will sync when your connection returns.
            </Text>
          </View>
        ) : job.status === "ASSIGNED" ? (
          <>
            {job.acceptedAt === null && (
              <Pressable
                style={({ pressed }) => [
                  styles.btn,
                  styles.acceptBtn,
                  pressed && styles.pressed,
                ]}
                onPress={() => void acceptJob(job.id)}
              >
                <Text style={styles.btnText}>Accept Job</Text>
              </Pressable>
            )}

            <Pressable
              style={({ pressed }) => [
                styles.btn,
                styles.pickupBtn,
                pressed && styles.pressed,
              ]}
              onPress={() => void markPickedUp(job)}
            >
              <Text style={styles.btnText}>Mark Picked Up</Text>
            </Pressable>

            {job.acceptedAt === null && (
              <Pressable
                style={({ pressed }) => [
                  styles.btn,
                  styles.declineBtn,
                  pressed && styles.pressed,
                ]}
                onPress={handleDecline}
              >
                <Text style={styles.declineBtnText}>Decline Job</Text>
              </Pressable>
            )}
          </>
        ) : job.status === "PICKED_UP" ? (
          <Pressable
            style={({ pressed }) => [
              styles.btn,
              styles.deliverBtn,
              pressed && styles.pressed,
            ]}
            onPress={() => void markDelivered(job)}
          >
            <Text style={styles.btnText}>Mark Delivered</Text>
          </Pressable>
        ) : job.status === "DELIVERED" ? (
          <View style={styles.deliveredBox}>
            <Text style={styles.deliveredTitle}>Marked Delivered</Text>
            <Text style={styles.deliveredSub}>
              {job.hasPendingSync
                ? "Saved on your phone — will sync automatically as soon as network returns."
                : "Synced with dispatch."}
            </Text>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#f8fafc",
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 10,
  },
  notFoundTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: "#0f172a",
  },
  muted: {
    fontSize: 14,
    color: "#64748b",
    textAlign: "center",
  },
  backBtn: {
    marginTop: 10,
    backgroundColor: "#0f172a",
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
  },
  backBtnText: {
    color: "#ffffff",
    fontWeight: "700",
  },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
    borderColor: "#e2e8f0",
  },
  parcel: {
    fontSize: 21,
    fontWeight: "800",
    color: "#0f172a",
    marginTop: 12,
    marginBottom: 16,
  },
  section: {
    paddingTop: 14,
    marginTop: 14,
    borderTopWidth: 1,
    borderTopColor: "#f1f5f9",
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: "#64748b",
    letterSpacing: 0.6,
  },
  address: {
    fontSize: 16,
    color: "#0f172a",
    marginTop: 4,
    lineHeight: 22,
  },
  mapBtn: {
    alignSelf: "flex-start",
    marginTop: 8,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: "#eff6ff",
  },
  mapBtnText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#1d4ed8",
  },
  actions: {
    marginTop: 18,
    gap: 12,
  },
  btn: {
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: "center",
  },
  pressed: {
    opacity: 0.85,
  },
  acceptBtn: {
    backgroundColor: "#16a34a",
  },
  pickupBtn: {
    backgroundColor: "#1d4ed8",
  },
  deliverBtn: {
    backgroundColor: "#15803d",
  },
  declineBtn: {
    backgroundColor: "#ffffff",
    borderWidth: 1.5,
    borderColor: "#dc2626",
  },
  btnText: {
    color: "#ffffff",
    fontSize: 17,
    fontWeight: "800",
  },
  declineBtnText: {
    color: "#dc2626",
    fontSize: 16,
    fontWeight: "700",
  },
  infoBox: {
    backgroundColor: "#fef3c7",
    borderRadius: 12,
    padding: 14,
  },
  infoText: {
    color: "#92400e",
    fontSize: 14,
    fontWeight: "600",
  },
  deliveredBox: {
    backgroundColor: "#dcfce7",
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: "#86efac",
  },
  deliveredTitle: {
    fontSize: 17,
    fontWeight: "800",
    color: "#166534",
  },
  deliveredSub: {
    fontSize: 14,
    color: "#166534",
    marginTop: 4,
    lineHeight: 20,
  },
});

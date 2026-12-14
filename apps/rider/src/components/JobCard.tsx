import { Pressable, StyleSheet, Text, View } from "react-native";

import type { DisplayJob } from "../lib/outbox";
import { StatusBadge } from "./StatusBadge";

export const JobCard = ({
  job,
  onPress,
}: {
  job: DisplayJob;
  onPress: () => void;
}) => (
  <Pressable
    style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
    onPress={onPress}
  >
    <View style={styles.header}>
      <StatusBadge
        status={job.status}
        accepted={job.acceptedAt !== null}
        pendingSync={job.hasPendingSync}
      />
      {job.pendingDecline && (
        <Text style={styles.declinedTag}>Decline queued</Text>
      )}
    </View>

    <Text style={styles.parcel}>{job.parcelDescription}</Text>

    <View style={styles.stop}>
      <Text style={styles.stopLabel}>PICKUP</Text>
      <Text style={styles.stopAddress}>{job.pickup.address}</Text>
    </View>

    <View style={styles.stop}>
      <Text style={styles.stopLabel}>DROP-OFF</Text>
      <Text style={styles.stopAddress}>{job.dropoff.address}</Text>
    </View>

    <Text style={styles.tapHint}>Tap to view &amp; update →</Text>
  </Pressable>
);

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: "#e2e8f0",
    marginBottom: 12,
    shadowColor: "#0f172a",
    shadowOpacity: 0.04,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
  },
  cardPressed: {
    opacity: 0.85,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  declinedTag: {
    fontSize: 12,
    fontWeight: "600",
    color: "#b91c1c",
  },
  parcel: {
    fontSize: 17,
    fontWeight: "700",
    color: "#0f172a",
    marginBottom: 10,
  },
  stop: {
    marginBottom: 8,
  },
  stopLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: "#64748b",
    letterSpacing: 0.5,
  },
  stopAddress: {
    fontSize: 14,
    color: "#1e293b",
    marginTop: 2,
  },
  tapHint: {
    fontSize: 12,
    fontWeight: "600",
    color: "#16a34a",
    marginTop: 4,
  },
});

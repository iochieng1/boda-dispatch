import type { JobStatus } from "@boda-dispatch/shared";
import { StyleSheet, Text, View } from "react-native";

const STATUS_STYLES: Record<
  JobStatus,
  { bg: string; fg: string; label: string }
> = {
  CREATED: { bg: "#e2e8f0", fg: "#334155", label: "New" },
  ASSIGNED: { bg: "#fef3c7", fg: "#92400e", label: "Assigned" },
  PICKED_UP: { bg: "#dbeafe", fg: "#1e40af", label: "Picked up" },
  DELIVERED: { bg: "#dcfce7", fg: "#166534", label: "Delivered" },
  CANCELLED: { bg: "#fee2e2", fg: "#991b1b", label: "Cancelled" },
};

export const StatusBadge = ({
  status,
  accepted,
  pendingSync,
}: {
  status: JobStatus;
  accepted?: boolean;
  pendingSync?: boolean;
}) => {
  const tone = STATUS_STYLES[status];
  const label = status === "ASSIGNED" && accepted ? "Accepted" : tone.label;

  return (
    <View style={styles.row}>
      <View style={[styles.badge, { backgroundColor: tone.bg }]}>
        <Text style={[styles.text, { color: tone.fg }]}>{label}</Text>
      </View>
      {pendingSync && (
        <View style={[styles.badge, styles.pendingBadge]}>
          <Text style={styles.pendingText}>Queued offline</Text>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    alignItems: "center",
  },
  badge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  text: {
    fontSize: 12,
    fontWeight: "700",
  },
  pendingBadge: {
    backgroundColor: "#ede9fe",
  },
  pendingText: {
    fontSize: 12,
    fontWeight: "600",
    color: "#5b21b6",
  },
});

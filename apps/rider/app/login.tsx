import { kenyanPhoneSchema, RIDER_CODE_LENGTH } from "@boda-dispatch/shared";
import { useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { useRider } from "../src/state/rider-context";

export default function LoginScreen() {
  const { requestCode, signIn } = useRider();
  const [step, setStep] = useState<"phone" | "code">("phone");
  const [phone, setPhone] = useState("");
  const [normalisedPhone, setNormalisedPhone] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleRequestCode = async () => {
    setError(null);
    const parsed = kenyanPhoneSchema.safeParse(phone);
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.message ??
          "Enter a valid Kenyan mobile number (e.g. 0712 345 678)",
      );
      return;
    }

    setBusy(true);
    try {
      await requestCode(parsed.data);
      setNormalisedPhone(parsed.data);
      setCode("");
      setStep("code");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not send sign-in code",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async () => {
    setError(null);
    const trimmed = code.trim();
    if (!new RegExp(`^\\d{${RIDER_CODE_LENGTH}}$`).test(trimmed)) {
      setError(`Enter the ${RIDER_CODE_LENGTH}-digit code from your SMS`);
      return;
    }

    setBusy(true);
    try {
      await signIn(normalisedPhone, trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Wrong or expired code");
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.card}>
        <Text style={styles.brand}>Boda Dispatch</Text>
        <Text style={styles.subtitle}>
          {step === "phone"
            ? "Sign in with the phone number your dispatcher registered."
            : `Enter the ${RIDER_CODE_LENGTH}-digit SMS code sent to +${normalisedPhone}.`}
        </Text>

        {step === "phone" ? (
          <>
            <Text style={styles.label}>Phone number</Text>
            <TextInput
              style={styles.input}
              placeholder="0712 345 678"
              placeholderTextColor="#94a3b8"
              keyboardType="phone-pad"
              autoComplete="tel"
              value={phone}
              onChangeText={setPhone}
              editable={!busy}
            />
          </>
        ) : (
          <>
            <Text style={styles.label}>One-time code</Text>
            <TextInput
              style={[styles.input, styles.codeInput]}
              placeholder="123456"
              placeholderTextColor="#94a3b8"
              keyboardType="number-pad"
              maxLength={RIDER_CODE_LENGTH}
              value={code}
              onChangeText={setCode}
              editable={!busy}
              autoFocus
            />
          </>
        )}

        {error && <Text style={styles.error}>{error}</Text>}

        <Pressable
          style={({ pressed }) => [
            styles.primaryBtn,
            busy && styles.btnDisabled,
            pressed && styles.btnPressed,
          ]}
          disabled={busy}
          onPress={step === "phone" ? handleRequestCode : handleVerifyCode}
        >
          {busy ? (
            <ActivityIndicator color="#ffffff" />
          ) : (
            <Text style={styles.primaryBtnText}>
              {step === "phone" ? "Send SMS Code" : "Sign In"}
            </Text>
          )}
        </Pressable>

        {step === "code" && (
          <View style={styles.secondaryRow}>
            <Pressable
              disabled={busy}
              onPress={() => {
                setError(null);
                setStep("phone");
              }}
            >
              <Text style={styles.link}>Change number</Text>
            </Pressable>
            <Pressable disabled={busy} onPress={handleRequestCode}>
              <Text style={styles.link}>Resend code</Text>
            </Pressable>
          </View>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#0f172a",
    justifyContent: "center",
    padding: 20,
  },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 18,
    padding: 24,
  },
  brand: {
    fontSize: 26,
    fontWeight: "800",
    color: "#0f172a",
  },
  subtitle: {
    fontSize: 14,
    color: "#475569",
    marginTop: 6,
    marginBottom: 20,
    lineHeight: 20,
  },
  label: {
    fontSize: 13,
    fontWeight: "700",
    color: "#334155",
    marginBottom: 6,
  },
  input: {
    borderWidth: 1,
    borderColor: "#cbd5e1",
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: "#0f172a",
    backgroundColor: "#f8fafc",
  },
  codeInput: {
    letterSpacing: 8,
    textAlign: "center",
    fontSize: 22,
    fontWeight: "700",
  },
  error: {
    marginTop: 10,
    color: "#b91c1c",
    fontSize: 13,
    fontWeight: "600",
  },
  primaryBtn: {
    marginTop: 18,
    backgroundColor: "#16a34a",
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: "center",
  },
  btnDisabled: {
    opacity: 0.6,
  },
  btnPressed: {
    opacity: 0.85,
  },
  primaryBtnText: {
    color: "#ffffff",
    fontSize: 16,
    fontWeight: "700",
  },
  secondaryRow: {
    marginTop: 16,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  link: {
    color: "#1d4ed8",
    fontSize: 14,
    fontWeight: "600",
  },
});

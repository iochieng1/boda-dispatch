import { Redirect } from "expo-router";

import { useRider } from "../src/state/rider-context";

export default function Index() {
  const { authStatus } = useRider();
  if (authStatus === "authenticated") {
    return <Redirect href="/jobs" />;
  }
  return <Redirect href="/login" />;
}

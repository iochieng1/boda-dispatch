import type { Metadata } from "next";

import { AppHeader } from "../app-header";
import { ConnectionStatus } from "../connection-status";
import { RidersProvider } from "../riders-provider";
import { SocketProvider } from "../socket-provider";
import { RiderManager } from "./rider-manager";

export const metadata: Metadata = { title: "Riders · Boda Dispatch" };

export default function RidersPage() {
  return (
    <SocketProvider>
      <RidersProvider>
        <main className="mx-auto max-w-4xl p-6">
          <AppHeader current="riders" />
          <ConnectionStatus />
          <RiderManager />
        </main>
      </RidersProvider>
    </SocketProvider>
  );
}

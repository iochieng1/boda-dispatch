import { AppHeader } from "./app-header";
import { ConnectionStatus } from "./connection-status";
import { JobBoard } from "./job-board";
import { NewJobForm } from "./new-job-form";
import { OfflineBanner } from "./offline-banner";
import { OutboxProvider } from "./outbox-provider";
import { RidersProvider } from "./riders-provider";
import { SocketProvider } from "./socket-provider";

export default function Home() {
  return (
    <SocketProvider>
      <RidersProvider>
        <OutboxProvider>
          <main className="mx-auto max-w-6xl p-6">
            <AppHeader current="board" />
            <OfflineBanner />
            <ConnectionStatus />
            <JobBoard />
            <div className="max-w-3xl">
              <NewJobForm />
            </div>
          </main>
        </OutboxProvider>
      </RidersProvider>
    </SocketProvider>
  );
}

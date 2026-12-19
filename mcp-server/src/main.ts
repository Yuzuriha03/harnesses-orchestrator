import { attachStdio, OrchestratorServer } from "./server.ts";

const SHUTDOWN_TIMEOUT_MS = 2500;

const server = new OrchestratorServer();

let exiting = false;
const shutdownAndExit = async (): Promise<void> => {
  if (exiting) return;
  exiting = true;
  try {
    await server.shutdownAndWait(SHUTDOWN_TIMEOUT_MS);
  } catch {
    // Never block exit on shutdown errors.
  } finally {
    process.exit(0);
  }
};

attachStdio(server, process.stdin, process.stdout, {
  onEnd: () => {
    void shutdownAndExit();
  },
});

const handleSignal = (): void => {
  void shutdownAndExit();
};

process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);

import { Daemon } from "../daemon/daemon.js";

export async function runDaemonForeground(workspaceRoot: string): Promise<void> {
  const daemon = new Daemon(workspaceRoot);
  await daemon.listen();
  const shutdown = (): void => {
    daemon.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Keep the process alive while the server is listening.
  await new Promise(() => {
    /* runs until signal or idle exit */
  });
}

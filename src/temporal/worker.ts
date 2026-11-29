import { fileURLToPath } from "node:url";
import { NativeConnection, Runtime, Worker } from "@temporalio/worker";
import * as activities from "@/lib/temporal/activities";
import { assertTemporalConfigured } from "@/lib/temporal/config";

async function main() {
  const config = assertTemporalConfigured();
  Runtime.install({ shutdownSignals: ["SIGINT", "SIGTERM"] });
  const connection = await NativeConnection.connect({
    address: config.address,
    ...(config.tls ? { tls: true } : {}),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  });
  const agentWorker = await Worker.create({
    connection,
    namespace: config.namespace,
    taskQueue: config.agentTaskQueue,
    workflowsPath: fileURLToPath(new URL("../lib/temporal/workflows.ts", import.meta.url)),
    activities,
    maxConcurrentActivityTaskExecutions: Number(process.env.TEMPORAL_MAX_CONCURRENT_AGENT_RUNS || 4),
  });
  const publishWorker = await Worker.create({
    connection,
    namespace: config.namespace,
    taskQueue: config.publishTaskQueue,
    workflowsPath: fileURLToPath(new URL("../lib/temporal/workflows.ts", import.meta.url)),
    activities,
    maxConcurrentActivityTaskExecutions: Number(process.env.TEMPORAL_MAX_CONCURRENT_PUBLISH_JOBS || 2),
  });

  console.log(`Cognix Temporal workers listening on ${config.agentTaskQueue} and ${config.publishTaskQueue}`);
  try {
    await Promise.all([agentWorker.run(), publishWorker.run()]);
  } finally {
    await connection.close();
  }
}

main().catch((error) => {
  console.error("Temporal worker failed to start", error);
  process.exitCode = 1;
});

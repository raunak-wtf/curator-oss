import { proxyActivities } from "@temporalio/workflow";

// Short deadlines keep the local crash test independent of production worker settings.
const { processBatch } = proxyActivities({
  startToCloseTimeout: "30 seconds", heartbeatTimeout: "4 seconds",
  retry: { maximumAttempts: 2, initialInterval: "1 second" },
});
export async function recoverySmoke() {
  return processBatch();
}

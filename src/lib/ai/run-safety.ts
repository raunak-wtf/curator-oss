/** Read-only check. A failed inspection never means a database has zero tables. */
export async function checkSchemaTables(expected: string[], inspect: () => Promise<{ name: string }[]>) {
  if (!expected.length) return null;
  const tables = await inspect().catch(() => null);
  if (!tables) return "Database inspection failed. Check connectivity and retry inspection before making schema changes.";
  const live = new Set(tables.map(table => table.name));
  const missing = expected.filter(name => !live.has(name));
  if (!missing.length) return null;
  return `Missing database tables: ${missing.join(", ")}. Inspect the existing schema and migration history. Generate and review versioned migrations before applying additive changes with drizzle-kit migrate. Ask for approval before destructive changes, then recheck the live tables.`;
}

/** Retrying is safe only because the unique ledger key and balance update share a transaction. */
export async function settleUsage<T extends { idempotencyKey: string }, R>(
  entry: T, write: (entry: T) => Promise<R>,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(entry);
    } catch {
      if (attempt === 3) {
        console.error("agent.settlement_unconfirmed", { runId: entry.idempotencyKey });
        throw new Error("Could not confirm credit settlement. Check usage before retrying the build.");
      }
      await new Promise(resolve => setTimeout(resolve, attempt * 250));
    }
  }
}

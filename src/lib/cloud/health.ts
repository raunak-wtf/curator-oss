import type { CloudFeature } from "../cloud-features";
import { isBucketlineConfigured, listProjectBuckets } from "./bucketline";
import { inspectProjectTables } from "./neon";
import { verifyResendApiKey } from "./resend";

async function probe<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 12_000); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Return only fixed summaries. Provider errors may contain connection details.
export async function checkCloudServices(projectId: string, secrets: Record<string, string>): Promise<Record<CloudFeature, string>> {
  const [tables, buckets, email] = await Promise.all([
    secrets.DATABASE_URL ? probe(() => inspectProjectTables(secrets.DATABASE_URL)) : null,
    secrets.S3_BUCKET && isBucketlineConfigured() ? probe(() => listProjectBuckets(projectId)) : null,
    secrets.RESEND_API_KEY ? probe(() => verifyResendApiKey(secrets.RESEND_API_KEY)) : null,
  ]);
  const names = new Set(tables?.filter(table => table.schema === "public").map(table => table.name));
  const authTables = ["user", "session", "account", "verification"].every(name => names.has(name) || names.has(name + "s"));
  const sender = secrets.EMAIL_FROM?.match(/@([^>\s]+)>?$/)?.[1].toLowerCase();
  return {
    database: !secrets.DATABASE_URL ? "Set up a database" : tables ? "Connected" : "Inspection failed. Check database settings.",
    auth: !secrets.BETTER_AUTH_SECRET ? "Set up authentication"
      : !tables ? "Check the database connection"
      : authTables ? "Core tables found" : "Review authentication tables",
    storage: !secrets.S3_BUCKET ? "Set up storage"
      : !isBucketlineConfigured() ? "Bucket check unavailable"
      : buckets?.some(bucket => bucket.name === secrets.S3_BUCKET) ? "Bucket found" : "Check bucket settings",
    email: !secrets.RESEND_API_KEY ? "Connect an email API key"
      : !email ? "Check email credentials"
      : !sender ? "Configure a sender address"
      : email.restrictedKey ? "Restricted key. Check sender in Resend."
      : email.domains.some(domain => domain.name.toLowerCase() === sender && domain.status === "verified")
        ? "Sender domain verified" : "Review sender domain",
  };
}

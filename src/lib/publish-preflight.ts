import { runPublishCheck } from "./publish-check";
import { getDecryptedSecrets, listProjectFiles, listSecretNames } from "./store";

// The secret store also holds ordinary settings used by generated apps.
const PUBLIC_SETTINGS = new Set([
  "S3_BUCKET", "S3_REGION", "S3_ENDPOINT", "S3_CDN_URL", "S3_ACCESS_MODE", "EMAIL_FROM", "BETTER_AUTH_URL",
]);

/** Both the report and the deployment request check the latest saved source on the server. */
export async function checkSavedProject(projectId: string) {
  try {
    const [files, names, secrets] = await Promise.all([
      listProjectFiles(projectId),
      listSecretNames(projectId),
      getDecryptedSecrets(projectId),
    ]);
    // A decryption failure omits just that key. Never treat a partial check as a pass.
    if (names.some(({ name }) => !Object.hasOwn(secrets, name))) {
      throw new Error("Incomplete secret check");
    }
    const secretValues = Object.entries(secrets)
      .filter(([name]) => !name.startsWith("NEXT_PUBLIC_") && !PUBLIC_SETTINGS.has(name))
      .map(([, value]) => value);
    return runPublishCheck(files, { secretValues });
  } catch {
    throw Object.assign(
      new Error("Could not check all saved files and secrets. Review Cloud settings and run the checks again."),
      { status: 503 },
    );
  }
}

export type RouteEntryPoint = {
  file: string;
  kind: "next_api" | "server_action" | "express_like" | "python_route";
  methods: string[];
  hasAuthSignal: boolean;
  hasValidationSignal: boolean;
};

export type AttackSurfaceMap = {
  totalFilesIndexed: number;
  skippedEnvFiles: string[];
  languages: Record<string, number>;
  manifests: string[];
  entryPoints: RouteEntryPoint[];
  unauthenticatedCandidates: string[];
  authAndMiddlewareFiles: string[];
  dataStoreFiles: string[];
  iacAndCiFiles: string[];
  outboundNetworkFiles: string[];
  uploadAndFsFiles: string[];
};

const AUTH_SIGNAL_PATTERN =
  /\b(?:getViewer|getSession|auth\.api\.getSession|requireAuth|requireUser|requireAdmin|getServerSession|verifySession|authenticate|authorize|currentUser|isAuthenticated|jwt\.verify|jwtVerify|session\.user|x-api-key|authorization)\b/i;

const VALIDATION_SIGNAL_PATTERN =
  /\b(?:z\.object|safeParse|\.parse\(|zod|yup|joi|valibot|pydantic|BaseModel)\b/;

const DATA_STORE_PATTERN =
  /\b(?:pgTable|drizzle\(|prisma\.|mongoose\.|createPool|new\s+Pool|sequelize|typeorm|sqlalchemy|SELECT\s+.+\s+FROM|INSERT\s+INTO)\b/i;

const OUTBOUND_NET_PATTERN =
  /\b(?:fetch\s*\(|axios\.|got\s*\(|requests\.(?:get|post|put|delete)|httpx\.|http\.request)\b/;

const UPLOAD_FS_PATTERN =
  /\b(?:formData\(|multipart|multer|busboy|S3Client|PutObjectCommand|writeFile|createWriteStream|unzip|tar\.x)\b/;

function languageForPath(filePath: string): string | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "TypeScript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "JavaScript";
  if (lower.endsWith(".py")) return "Python";
  if (lower.endsWith(".go")) return "Go";
  if (lower.endsWith(".rs")) return "Rust";
  if (lower.endsWith(".java")) return "Java";
  if (lower.endsWith(".rb")) return "Ruby";
  if (lower.endsWith(".php")) return "PHP";
  if (lower.endsWith(".sql")) return "SQL";
  if (lower.endsWith(".tf")) return "Terraform";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "YAML";
  return null;
}

function detectNextApiMethods(content: string): string[] {
  const methods = new Set<string>();
  for (const match of content.matchAll(/\bexport\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)) {
    if (match[1]) methods.add(match[1]);
  }
  return [...methods];
}

/**
 * Builds a structured repository intelligence & trust-boundary map from project files.
 * Strictly excludes `.env*` files and records them as explicit coverage exclusions.
 */
export function buildAttackSurfaceMap(
  files: ReadonlyArray<{ path: string; content: string }>,
): AttackSurfaceMap {
  const languages: Record<string, number> = {};
  const manifests: string[] = [];
  const entryPoints: RouteEntryPoint[] = [];
  const authAndMiddlewareFiles: string[] = [];
  const dataStoreFiles: string[] = [];
  const iacAndCiFiles: string[] = [];
  const outboundNetworkFiles: string[] = [];
  const uploadAndFsFiles: string[] = [];
  const skippedEnvFiles: string[] = [];

  let totalFilesIndexed = 0;

  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/").replace(/^\/+/, "");
    const base = normalized.split("/").at(-1) ?? normalized;

    if (base.startsWith(".env")) {
      skippedEnvFiles.push(normalized);
      continue;
    }

    totalFilesIndexed += 1;
    const lang = languageForPath(normalized);
    if (lang) languages[lang] = (languages[lang] ?? 0) + 1;

    if (/^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements.*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Cargo\.lock|Gemfile|composer\.json)$/i.test(base)) {
      manifests.push(normalized);
    }

    if (/(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|docker-compose\.ya?ml|Caddyfile(?:\.[^/]+)?|vercel\.json|fly\.toml|next\.config\.[cm]?[jt]s)$/i.test(normalized)
      || /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(normalized)
      || /\.tf$/i.test(normalized)) {
      iacAndCiFiles.push(normalized);
    }

    if (/(?:^|\/)(?:middleware|proxy)\.[cm]?[jt]sx?$/i.test(normalized)
      || /(?:^|\/)[^/]*(?:auth|rbac|session|permission|guard)[^/]*\.[cm]?[jt]sx?$/i.test(normalized)) {
      authAndMiddlewareFiles.push(normalized);
    }

    const hasAuthSignal = AUTH_SIGNAL_PATTERN.test(file.content);
    const hasValidationSignal = VALIDATION_SIGNAL_PATTERN.test(file.content);

    // Next.js App Router API routes
    if (/(?:^|\/)route\.[cm]?[jt]sx?$/i.test(normalized)) {
      const methods = detectNextApiMethods(file.content);
      if (methods.length > 0) {
        entryPoints.push({
          file: normalized,
          kind: "next_api",
          methods,
          hasAuthSignal,
          hasValidationSignal,
        });
      }
    } else if (/^\s*["']use server["']\s*;?/m.test(file.content) && /\.[jt]sx?$/i.test(normalized)) {
      entryPoints.push({
        file: normalized,
        kind: "server_action",
        methods: ["ACTION"],
        hasAuthSignal,
        hasValidationSignal,
      });
    } else if (/\b(?:app|router)\.(?:get|post|put|patch|delete)\s*\(\s*["'`]\//i.test(file.content) && /\.[cm]?[jt]s$/i.test(normalized)) {
      const methods = [...new Set([...file.content.matchAll(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(/gi)].map((m) => m[1].toUpperCase()))];
      entryPoints.push({
        file: normalized,
        kind: "express_like",
        methods,
        hasAuthSignal,
        hasValidationSignal,
      });
    } else if (/@(?:app|router|bp)\.(?:route|get|post|put|patch|delete)\s*\(/i.test(file.content) && normalized.endsWith(".py")) {
      entryPoints.push({
        file: normalized,
        kind: "python_route",
        methods: ["ROUTE"],
        hasAuthSignal,
        hasValidationSignal,
      });
    }

    if (DATA_STORE_PATTERN.test(file.content) && dataStoreFiles.length < 40) {
      dataStoreFiles.push(normalized);
    }
    if (OUTBOUND_NET_PATTERN.test(file.content) && outboundNetworkFiles.length < 40) {
      outboundNetworkFiles.push(normalized);
    }
    if (UPLOAD_FS_PATTERN.test(file.content) && uploadAndFsFiles.length < 40) {
      uploadAndFsFiles.push(normalized);
    }
  }

  const unauthenticatedCandidates = entryPoints
    .filter((entry) => !entry.hasAuthSignal && !/(?:^|\/)(?:health|public|webhook|auth|callback|login|signup|sign-in|sign-up)(?:\/|$)/i.test(entry.file))
    .map((entry) => `${entry.file} [${entry.methods.join(",")}]`);

  return {
    totalFilesIndexed,
    skippedEnvFiles,
    languages,
    manifests: manifests.sort(),
    entryPoints: entryPoints.sort((a, b) => a.file.localeCompare(b.file)),
    unauthenticatedCandidates,
    authAndMiddlewareFiles: authAndMiddlewareFiles.sort().slice(0, 40),
    dataStoreFiles: dataStoreFiles.sort(),
    iacAndCiFiles: iacAndCiFiles.sort(),
    outboundNetworkFiles: outboundNetworkFiles.sort(),
    uploadAndFsFiles: uploadAndFsFiles.sort(),
  };
}

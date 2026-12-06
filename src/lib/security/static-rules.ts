export type SecuritySeverity = "critical" | "high" | "medium" | "low";

export type SecurityRuleCategory =
  | "secrets"
  | "injection"
  | "auth"
  | "web"
  | "crypto"
  | "iac"
  | "ai";

export type StaticFinding = {
  ruleId: string;
  title: string;
  cwe: string;
  category: SecurityRuleCategory;
  severity: SecuritySeverity;
  confidence: "high" | "medium" | "low";
  file: string;
  line: number;
  snippet: string;
  remediationHint: string;
};

type CompiledRule = {
  id: string;
  title: string;
  cwe: string;
  category: SecurityRuleCategory;
  severity: SecuritySeverity;
  confidence: "high" | "medium" | "low";
  pattern: RegExp;
  fileFilter?: RegExp;
  excludeFilter?: RegExp;
  maskSecret?: boolean;
  remediationHint: string;
};

const CODE_FILES = /\.(?:[cm]?[jt]sx?|py|go|rb|php|java|cs|rs|sh|bash|zsh)$/i;
const JS_TS_FILES = /\.(?:[cm]?[jt]sx?)$/i;
const PYTHON_FILES = /\.py$/i;
const IAC_FILES = /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|docker-compose\.ya?ml|[^/]+\.tf|[^/]+\.ya?ml|Caddyfile(?:\.[^/]+)?|nginx\.conf|next\.config\.[cm]?[jt]s|vercel\.json)$/i;
const WORKFLOW_FILES = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const TEST_OR_FIXTURE = /(?:^|\/)(?:__tests__|__mocks__|fixtures?|testdata)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

/**
 * Masks any secret-looking literal to at most 4 leading characters followed by `…`
 * so full credentials are never printed or returned to the model.
 */
export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim().replace(/^["'`]|["'`]$/g, "");
  if (trimmed.length <= 4) return "…";
  return `${trimmed.slice(0, 4)}…`;
}

function sanitizeSnippet(line: string, matchText: string, maskSecret: boolean): string {
  const clipped = line.trim().slice(0, 220);
  if (!maskSecret) return clipped;
  const masked = maskSecretValue(matchText);
  return clipped.replace(matchText, masked).slice(0, 220);
}

const RULES: readonly CompiledRule[] = [
  // ── Secrets & Credential Exposure ───────────────────────────────────────────
  {
    id: "secret-aws-access-key",
    title: "Hardcoded AWS Access Key ID",
    cwe: "CWE-798",
    category: "secrets",
    severity: "critical",
    confidence: "high",
    pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
    maskSecret: true,
    remediationHint: "Revoke the exposed AWS key, rotate credentials, and load them via server-side environment variables or IAM roles.",
  },
  {
    id: "secret-github-token",
    title: "Hardcoded GitHub Personal Access Token",
    cwe: "CWE-798",
    category: "secrets",
    severity: "critical",
    confidence: "high",
    pattern: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\b/,
    maskSecret: true,
    remediationHint: "Revoke the GitHub token immediately and inject it via server-only environment secrets.",
  },
  {
    id: "secret-stripe-live-key",
    title: "Hardcoded Stripe Live Secret Key",
    cwe: "CWE-798",
    category: "secrets",
    severity: "critical",
    confidence: "high",
    pattern: /\b(?:sk_live_|rk_live_)[A-Za-z0-9]{20,}\b/,
    maskSecret: true,
    remediationHint: "Rotate the Stripe live secret key and read it strictly from server-side process.env.",
  },
  {
    id: "secret-private-key-block",
    title: "Committed Private Key Material",
    cwe: "CWE-321",
    category: "secrets",
    severity: "critical",
    confidence: "high",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
    maskSecret: true,
    remediationHint: "Remove the private key from version control, rotate the keypair, and mount it from a secret store.",
  },
  {
    id: "secret-slack-token",
    title: "Hardcoded Slack Token",
    cwe: "CWE-798",
    category: "secrets",
    severity: "high",
    confidence: "high",
    pattern: /\bxox[baprs]-[0-9]{10,13}-[0-9A-Za-z-]{16,}\b/,
    maskSecret: true,
    remediationHint: "Revoke the Slack token and move it into server-side secrets.",
  },
  {
    id: "secret-db-url-inline-password",
    title: "Database Connection String With Inline Credentials",
    cwe: "CWE-798",
    category: "secrets",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s:@"'`]+:[^/\s@"'`]{6,}@(?!localhost\b|127\.0\.0\.1\b|example\.com\b|host\b)[A-Za-z0-9._-]+/,
    excludeFilter: TEST_OR_FIXTURE,
    maskSecret: true,
    remediationHint: "Remove inline database credentials from source and read DATABASE_URL from server environment variables.",
  },
  {
    id: "secret-next-public-exposure",
    title: "Sensitive Secret Exposed via NEXT_PUBLIC_ Variable",
    cwe: "CWE-200",
    category: "secrets",
    severity: "high",
    confidence: "high",
    pattern: /\bNEXT_PUBLIC_[A-Z0-9_]*(?:SECRET|PRIVATE_KEY|SERVICE_ROLE|API_SECRET|AUTH_SECRET|PASSWORD|TOKEN)\b/,
    fileFilter: CODE_FILES,
    remediationHint: "Remove the NEXT_PUBLIC_ prefix so the secret is never inlined into client-side JavaScript bundles.",
  },
  {
    id: "secret-hardcoded-assignment",
    title: "Hardcoded Secret or API Key Literal",
    cwe: "CWE-798",
    category: "secrets",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:api_?key|api_?secret|jwt_?secret|auth_?secret|client_?secret|webhook_?secret|encryption_?key)\s*[:=]\s*["'][A-Za-z0-9_\-/+=]{20,}["']/i,
    fileFilter: CODE_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    maskSecret: true,
    remediationHint: "Move hardcoded credentials to server-side environment variables and rotate the exposed value.",
  },

  // ── Injection & Code Execution ──────────────────────────────────────────────
  {
    id: "inj-child-process-exec-interp",
    title: "Shell Command Execution With String Interpolation",
    cwe: "CWE-78",
    category: "injection",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use execFile/spawn with an explicit argument array and shell: false instead of interpolating into a shell string.",
  },
  {
    id: "inj-spawn-shell-true",
    title: "Child Process Spawned With shell: true",
    cwe: "CWE-78",
    category: "injection",
    severity: "medium",
    confidence: "medium",
    pattern: /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\([^)]*shell\s*:\s*true/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Avoid shell: true when invoking child processes; pass arguments as an array.",
  },
  {
    id: "inj-python-subprocess-shell",
    title: "Python Subprocess Invoked With shell=True",
    cwe: "CWE-78",
    category: "injection",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:subprocess\.(?:run|Popen|call|check_output|check_call)\s*\([^)]*shell\s*=\s*True|os\.system\s*\()/,
    fileFilter: PYTHON_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Pass a list of arguments to subprocess with shell=False to prevent shell command injection.",
  },
  {
    id: "inj-sql-raw-interpolation",
    title: "Potential SQL Injection via Raw String Interpolation",
    cwe: "CWE-89",
    category: "injection",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:sql\.raw|pool\.query|client\.query|db\.execute|\$queryRawUnsafe|\$executeRawUnsafe)\s*\(\s*`[^`]*\$\{/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use parameterized queries ($1, $2) or tagged sql`...` templates rather than interpolating values into raw SQL.",
  },
  {
    id: "inj-python-sql-fstring",
    title: "Potential Python SQL Injection via f-string or Format",
    cwe: "CWE-89",
    category: "injection",
    severity: "high",
    confidence: "medium",
    pattern: /\.execute\s*\(\s*(?:f["']|["'][^"']*["']\s*%\s*|["'][^"']*["']\.format\s*\()/,
    fileFilter: PYTHON_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use parameterized DB-API placeholders instead of f-strings or string formatting in SQL queries.",
  },
  {
    id: "inj-eval-or-new-function",
    title: "Dynamic Code Evaluation via eval() or new Function()",
    cwe: "CWE-94",
    category: "injection",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Replace dynamic code evaluation with static logic or a safe parser (e.g., JSON.parse).",
  },
  {
    id: "inj-dangerously-set-inner-html",
    title: "Unescaped HTML Injection Sink (dangerouslySetInnerHTML)",
    cwe: "CWE-79",
    category: "web",
    severity: "medium",
    confidence: "medium",
    pattern: /\bdangerouslySetInnerHTML\s*=\s*\{\s*\{\s*__html\s*:/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Avoid dangerouslySetInnerHTML or strictly sanitize HTML with DOMPurify/allowlist before rendering.",
  },
  {
    id: "inj-dom-innerhtml-sink",
    title: "Direct DOM HTML Sink (innerHTML / outerHTML / document.write)",
    cwe: "CWE-79",
    category: "web",
    severity: "medium",
    confidence: "medium",
    pattern: /(?:\.innerHTML\s*=|\.outerHTML\s*=|\bdocument\.write\s*\()/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use textContent or framework-escaped rendering; sanitize any intentional HTML.",
  },
  {
    id: "inj-python-unsafe-deserialization",
    title: "Unsafe Python Deserialization (pickle / yaml.load)",
    cwe: "CWE-502",
    category: "injection",
    severity: "high",
    confidence: "high",
    pattern: /\b(?:pickle\.loads?\s*\(|yaml\.load\s*\((?![^)]*Loader\s*=\s*(?:yaml\.)?SafeLoader))/,
    fileFilter: PYTHON_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use JSON or yaml.safe_load() for untrusted input; never unpickle untrusted bytes.",
  },

  // ── Auth, Session & Web Boundaries ──────────────────────────────────────────
  {
    id: "auth-jwt-decode-unverified",
    title: "JWT Decoded Without Signature Verification",
    cwe: "CWE-347",
    category: "auth",
    severity: "high",
    confidence: "medium",
    pattern: /\bjwt\.decode\s*\(/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Verify JWT signatures and claims (iss, aud, exp, alg) with jwt.verify() or jose jwtVerify().",
  },
  {
    id: "auth-jwt-none-alg",
    title: "JWT Algorithm Set to 'none' or Weak Verification Disabled",
    cwe: "CWE-347",
    category: "auth",
    severity: "critical",
    confidence: "high",
    pattern: /(?:algorithms\s*:\s*\[[^\]]*["']none["']|verify_signature["']?\s*:\s*False)/i,
    fileFilter: CODE_FILES,
    remediationHint: "Pin explicit strong JWT algorithms (e.g., RS256/ES256/HS256) and always require signature verification.",
  },
  {
    id: "web-cors-wildcard-credentials",
    title: "Permissive Wildcard CORS Header",
    cwe: "CWE-942",
    category: "web",
    severity: "medium",
    confidence: "medium",
    pattern: /Access-Control-Allow-Origin["']?\s*[:,]\s*["']\*["']/i,
    fileFilter: CODE_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Restrict Access-Control-Allow-Origin to an explicit allowlist of trusted origins, especially on authenticated endpoints.",
  },
  {
    id: "web-cookie-not-httponly",
    title: "Session/Auth Cookie Explicitly Disables httpOnly or secure",
    cwe: "CWE-1004",
    category: "auth",
    severity: "medium",
    confidence: "medium",
    pattern: /\b(?:httpOnly\s*:\s*false|secure\s*:\s*false)\b/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Set httpOnly: true, secure: true (in HTTPS/production), and an appropriate sameSite policy on sensitive cookies.",
  },
  {
    id: "web-open-redirect",
    title: "Potential Open Redirect Using Request-Controlled URL",
    cwe: "CWE-601",
    category: "web",
    severity: "medium",
    confidence: "low",
    pattern: /\b(?:NextResponse\.redirect|res\.redirect)\s*\([^)]*(?:searchParams\.get|req\.query|request\.nextUrl\.searchParams)/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Validate redirect targets against a relative-path allowlist (starting with '/' and not '//') or trusted host list.",
  },
  {
    id: "web-ssrf-fetch-param",
    title: "Potential SSRF via Outbound Fetch Using Request Input",
    cwe: "CWE-918",
    category: "web",
    severity: "medium",
    confidence: "low",
    pattern: /\bfetch\s*\(\s*(?:body\.|input\.|params\.|query\.|req\.|searchParams\.get)/,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Validate outbound URLs against an allowlist of hosts/schemes and block private, loopback, and link-local IP ranges after DNS resolution.",
  },

  // ── Cryptography & TLS ──────────────────────────────────────────────────────
  {
    id: "crypto-tls-verify-disabled",
    title: "TLS Certificate Verification Disabled",
    cwe: "CWE-295",
    category: "crypto",
    severity: "high",
    confidence: "high",
    pattern: /(?:rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|verify\s*=\s*False\b)/,
    fileFilter: CODE_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Keep TLS certificate verification enabled in production to prevent MITM attacks.",
  },
  {
    id: "crypto-weak-hash",
    title: "Weak Hash Algorithm (MD5 or SHA-1) Usage",
    cwe: "CWE-328",
    category: "crypto",
    severity: "low",
    confidence: "medium",
    pattern: /\bcreateHash\s*\(\s*["'](?:md5|sha1)["']\s*\)/i,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use SHA-256/SHA-512 for integrity hashes and Argon2/scrypt/bcrypt for password hashing.",
  },
  {
    id: "crypto-insecure-random-token",
    title: "Math.random() Used in Security-Sensitive Context",
    cwe: "CWE-338",
    category: "crypto",
    severity: "medium",
    confidence: "medium",
    pattern: /(?:token|secret|nonce|otp|code|session|password|key)[^\n=]{0,40}=\s*[^\n;]*Math\.random\s*\(/i,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Use crypto.randomBytes() or crypto.randomUUID() for security tokens, nonces, and secrets.",
  },

  // ── Infrastructure, CI/CD & Containers ──────────────────────────────────────
  {
    id: "iac-gha-pull-request-target",
    title: "GitHub Actions pull_request_target Trigger (Potential Pwn Request)",
    cwe: "CWE-829",
    category: "iac",
    severity: "high",
    confidence: "medium",
    pattern: /\bpull_request_target\b/,
    fileFilter: WORKFLOW_FILES,
    remediationHint: "Avoid checking out or executing untrusted PR head code inside pull_request_target workflows with write/secret privileges.",
  },
  {
    id: "iac-gha-script-injection",
    title: "GitHub Actions Expression Injection in Shell Step",
    cwe: "CWE-78",
    category: "iac",
    severity: "high",
    confidence: "high",
    pattern: /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|head_commit|discussion)\.(?:title|body|head\.ref|message)\s*\}\}/,
    fileFilter: WORKFLOW_FILES,
    remediationHint: "Pass untrusted GitHub event fields through an intermediate env: variable instead of interpolating directly into run: scripts.",
  },
  {
    id: "iac-gha-write-all-permissions",
    title: "Overly Broad GitHub Actions permissions: write-all",
    cwe: "CWE-269",
    category: "iac",
    severity: "medium",
    confidence: "high",
    pattern: /\bpermissions\s*:\s*write-all\b/,
    fileFilter: WORKFLOW_FILES,
    remediationHint: "Grant least-privilege per-job permissions (e.g., contents: read) instead of write-all.",
  },
  {
    id: "iac-docker-curl-pipe-sh",
    title: "Dockerfile Executes Remote Script via curl/wget Pipe to Shell",
    cwe: "CWE-829",
    category: "iac",
    severity: "medium",
    confidence: "high",
    pattern: /(?:curl|wget)[^\n|]+\|\s*(?:ba)?sh\b/,
    fileFilter: IAC_FILES,
    remediationHint: "Download version-pinned artifacts and verify SHA-256 checksums before execution.",
  },
  {
    id: "iac-k8s-privileged-container",
    title: "Privileged Container or Host Namespace Enabled",
    cwe: "CWE-250",
    category: "iac",
    severity: "high",
    confidence: "high",
    pattern: /\b(?:privileged\s*:\s*true|hostNetwork\s*:\s*true|hostPID\s*:\s*true)\b/,
    fileFilter: IAC_FILES,
    remediationHint: "Disable privileged mode and host namespaces; drop Linux capabilities and run as a non-root user.",
  },
  {
    id: "iac-terraform-open-cidr",
    title: "Overly Permissive 0.0.0.0/0 Security Group / Firewall Rule",
    cwe: "CWE-284",
    category: "iac",
    severity: "medium",
    confidence: "low",
    pattern: /cidr_blocks\s*=\s*\[\s*["']0\.0\.0\.0\/0["']\s*\]/,
    fileFilter: /\.tf$/i,
    remediationHint: "Restrict ingress CIDR blocks to known administrative or load-balancer ranges where possible.",
  },

  // ── AI / LLM Boundaries ─────────────────────────────────────────────────────
  {
    id: "ai-unbounded-tool-exec",
    title: "LLM Output Passed Directly to Shell or Eval",
    cwe: "CWE-94",
    category: "ai",
    severity: "high",
    confidence: "medium",
    pattern: /\b(?:exec|execSync|eval)\s*\([^)]*(?:completion|assistant|llm|modelOutput|aiResponse)/i,
    fileFilter: JS_TS_FILES,
    excludeFilter: TEST_OR_FIXTURE,
    remediationHint: "Never pass model output directly to eval or an unsandboxed shell; enforce strict allowlists and isolated sandboxes.",
  },
];

const SEVERITY_RANK: Record<SecuritySeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export type StaticScanOptions = {
  categories?: readonly SecurityRuleCategory[];
  maxFindings?: number;
};

/**
 * Runs deterministic SAST, secret, auth, crypto, and IaC rules over in-memory repository files.
 * Strictly skips `.env*` files so environment secrets are never inspected or leaked.
 */
export function scanFilesWithStaticRules(
  files: ReadonlyArray<{ path: string; content: string }>,
  options: StaticScanOptions = {},
): {
  findings: StaticFinding[];
  filesScanned: number;
  skippedEnvFiles: string[];
  truncated: boolean;
} {
  const allowedCategories = options.categories?.length ? new Set(options.categories) : null;
  const maxFindings = Math.max(1, Math.min(500, options.maxFindings ?? 150));
  const activeRules = allowedCategories
    ? RULES.filter((rule) => allowedCategories.has(rule.category))
    : RULES;

  const findings: StaticFinding[] = [];
  const skippedEnvFiles: string[] = [];
  let filesScanned = 0;

  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/").replace(/^\/+/, "");
    const baseName = normalized.split("/").at(-1) ?? normalized;
    if (baseName.startsWith(".env")) {
      skippedEnvFiles.push(normalized);
      continue;
    }

    const applicableRules = activeRules.filter((rule) => {
      if (rule.fileFilter && !rule.fileFilter.test(normalized)) return false;
      if (rule.excludeFilter && rule.excludeFilter.test(normalized)) return false;
      return true;
    });
    if (applicableRules.length === 0) continue;

    filesScanned += 1;
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || line.length > 4_000) continue;
      for (const rule of applicableRules) {
        const match = rule.pattern.exec(line);
        if (!match) continue;
        findings.push({
          ruleId: rule.id,
          title: rule.title,
          cwe: rule.cwe,
          category: rule.category,
          severity: rule.severity,
          confidence: rule.confidence,
          file: normalized,
          line: i + 1,
          snippet: sanitizeSnippet(line, match[0], Boolean(rule.maskSecret)),
          remediationHint: rule.remediationHint,
        });
      }
    }
  }

  findings.sort((a, b) => {
    const sev = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sev !== 0) return sev;
    const byFile = a.file.localeCompare(b.file);
    return byFile !== 0 ? byFile : a.line - b.line;
  });

  const truncated = findings.length > maxFindings;
  return {
    findings: findings.slice(0, maxFindings),
    filesScanned,
    skippedEnvFiles,
    truncated,
  };
}

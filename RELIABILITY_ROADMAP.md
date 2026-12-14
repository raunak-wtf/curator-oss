# Curator reliability roadmap

## Production-model follow-up, 2026-12-14

The [seven baseline runs](benchmarks/results/production-model-2026-12-14.json) used the worker's Olympus Apex connection and disposable projects. Six emitted a preview after scaffolding. Five stopped at checkpoints, notes completed with an unverified redirect and chat timed out. Browser interactions and screenshot fidelity still need independent grading.

- [x] Give Apex up to 70 seconds for response startup, limit retries and skip attempts without a useful time window. Allow one compatibility fallback without optional usage reporting on an unsupported field error.
- [x] Extend the time budget by at most two minutes for recent writes and successful builds. Repeated inspection alone earns no extension.
- [x] Skip redundant, simple root build commands when a prior successful build and the Next build identifier and file metadata match. Keep compound commands, flags and background tasks outside reuse.
- [x] Include Playwright and Chromium in new starter images. In a disposable Daytona sandbox, verify a responsive page, mobile overflow, a client-side exception and build revision invalidation.
- [ ] Repeat all seven cases across multiple trials. Distinguish redirects from errors, check interactive behavior and measure the full cost of failed attempts.

## Generation and performance review, 2026-12-14

The four historical marketing canaries ran for 379–855 seconds. All reached 22 turns, returned a checkpoint and served the home page. Every probe for `/services`, `/pricing` and `/contact` returned 404. The original prompt requested sections, while the judge required separate routes. Suite 1.1 supplies the route and interaction contract to the generator. Keep old and new cohorts separate.

| Historical trial | Elapsed seconds | Model seconds | Model retries | Input tokens | Output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stage 1 | 855 | 731 | 6 | 837,085 | 40,073 |
| Stage 2 | 461 | 356 | 1 | 618,780 | 42,968 |
| Stage 3 | 379 | 264 | 0 | 697,628 | 38,679 |
| Tuned | 770 | 678 | 6 | 592,295 | 30,707 |

Model time accounted for 82% of total elapsed time across these trials. None recorded unchanged single-file reads. Measure retries, turn count, output length and cache usage before attributing any improvement to repeated-read suppression. A short scaffold startup does not establish time to a working application.

- [x] Keep the latest matching read result, preserve tool IDs and retain a complete final tool group across context compaction. Combine outstanding build and design prompts. Keep scaffold events separate from preview timing.
- [x] Match benchmark metrics by run and owner. Require explicit review evidence for each interaction, route and viewport. Reject missing build attempts and report missing cases.
- [x] Run 32 local Temporal workflows with four activity slots and simulated 150 ms activities. All 32 completed. Peak concurrency was four, median elapsed time was 1,061 ms and p95 was 1,711 ms. This measures local orchestration only.
- [ ] Gather fresh independent evaluations for marketing, notes, authentication, realtime chat with uploads, existing-project edits, screenshot reconstruction and runtime repair. Only the marketing scenario had stored tagged trials. Local model connectivity timed out during this review.
- [ ] Supply disposable cloud resources for the full-stack scenarios, seed the edit and repair projects and attach a reference image for reconstruction. Capture browser evidence before fixture cleanup. Compare matched scenarios and models under concurrent sandbox load.

Start date 2026-12-14. Baseline b30d24c. This tracks the existing-feature review and the work needed before rollout. A checked item means locally implemented and tested. Live acceptance and rollout are separate.

## Release procedure for each phase

- Reproduce the failure, add regression coverage, implement the smallest compatible patch, run targeted Vitest suites, npm run lint, npm test and npm run build.
- Test service changes on disposable projects with isolated accounts and a development database. Record the commit, run ID, expected result, observed result and cleanup. Keep credentials, prompts and customer data out of logs.
- Deploy to staging, compare failure rate, time to first preview, duplicate operations, costs and recovery time against baseline. Canary one change at a time. Stop on data loss, billing drift, broken login or repeated side effects. Preserve the previous app, compatible worker and data recovery point. Never roll back database data automatically with code.

## 0. Data, identity and credits

- [x] Remove forced Drizzle pushes from the agent, scaffold and instructions. Keep verification read-only, distinguish unknown from empty, and surface missing tables. Instruct the agent to generate versioned migrations and review SQL before applying.
- [ ] Add structured migration previews, destructive-change approval, recovery branches and snapshots, migration history, post-apply column and constraint checks, and explicit dev/production separation. Handle existing schemas with a reviewed baseline.
- [x] Use exact project-owned preview, published and verified custom origins in generated Better Auth configuration. Keep local origins local. Update agent examples too.
- [x] Retry ledger writes under one immutable run key. Never report an unconfirmed charge as settled.
- [x] Record unused agent reservations as zero-cost ledger entries under the same run key. Test repeated delivery in the memory store.
- [x] Persist queued usage and run refunds in PostgreSQL. Post ledger and balance atomically through Neon HTTP. Retry queued entries on worker startup and once per minute.
- [ ] Reconcile holds without a persisted intent, interrupted starts and abandoned runs. Deduplicate refunds, prevent double charges and separate platform retry costs. Label estimated vs measured tokens per provider request, expose receipts, split model and infrastructure usage and add spending caps.

Acceptance — simulate an unreachable database, schema drift, an existing populated database, an unverified domain, a lost commit response, a worker restart and a duplicate refund. Assert no unapproved mutation, no data loss and exactly one net ledger entry.

## 1. Background jobs and Temporal

- [x] Repair missing terminal state from persisted events on redelivery. Skip failed runs and pending cancellation on activity redelivery.
- [x] Save versioned, encrypted turn state including sandbox ID, conversation, file changes, commands, usage and elapsed budget. Fence checkpoint updates by worker attempt. Resume on safe activity redelivery and stop on uncertain effects.
- [x] Persist completed tool groups in order and resume the remaining calls without requesting the model turn again. Stop for review on uncertain writes.
- [ ] Validate sandbox file revision beyond sandbox identity, restore pending approvals, reconcile interruptions inside parallel writes and refresh expired attachment references.
- [ ] Separate workspace preparation, model turns, approved tool execution, verification, publishing and settlement into replay-compatible stages. Give actions durable IDs. Reconcile uncertain external writes before retrying. Classify transient errors separately from validation failures.
- [ ] Propagate cancellation to requests and sandbox processes, drain workers on deploy, reconcile stale workflows and orphaned runs, provide opt-in completion notifications. Recover the browser from server status after event replay gaps, exhausted retries, offline periods and page refresh.

Acceptance — close the browser, restart a worker mid-write, disconnect the provider, interrupt approval, cancel during a command and replay an event twice. Verify one effect, one charge, a consistent terminal event and an accurate reopened workspace.

## 2. Cloud readiness

- [x] Keep first-time managed database, auth secret and storage activation in provisioning until setup and any active sandbox sync finish. Persist actionable setup failures and prevent the workspace continuing after failure.
- [x] Add on-demand, read-only Cloud overview checks for database inspection, auth table presence, project bucket existence and sender-domain verification. Do not infer readiness from stored variable names.
- [ ] Separate consent from per-service state for Neon, Better Auth, Bucketline, Resend, migrations and environment sync. Only request needed features, explain dependencies and allow frontend-only builds. Preserve working services during partial failures.
- [ ] Queue provisioning through Temporal with durable resource identifiers, retry/backoff, live connection and permission probes, last-checked times, per-service progress and repair/reconnect actions. Reconcile interrupted provisioning and concurrent enable/disable requests.

Acceptance — landing page creates zero resources. Exercise each feature independently and in combination, missing credentials, provider timeout, stale secrets, unavailable sandbox and retry. Confirm no duplicate resources or false success.

## 3. Authentication and accounts

- [x] Exercise the scaffold?s Better Auth email and password flow in a standalone local browser with a disposable database.
- [ ] Refresh allowed origins and OAuth callbacks on publish, custom-domain verification, removal and preview replacement. Offer an explicit upgrade for existing generated apps. Add provider setup diagnostics for Google/GitHub, password resets, email verification, roles and session revocation.
- [ ] Exercise disposable signup, login, authenticated navigation, refresh, logout and protected-route behavior in iframe and standalone sessions. Clean up test users and report unsupported checks.
- [ ] Curator Auth0 accounts need device/session management, sign-out elsewhere, verified provider linking, recovery, login history, optional MFA, export and deletion with ownership confirmation.

Acceptance — test allowed and rejected origins, cookie persistence, callback changes, expired sessions, account linking and role boundaries in separate test tenants.

## 4. Sandbox and preview

- [x] Build visual editor updates in a separate directory, serialize rebuilds per process and restore the previous Next.js build on failed startup.
- [x] Inspect the first successful HTML route with sandbox Playwright when available. Check three widths, document overflow, content, image markup, console errors and failed requests. Label HTTP-only results.
- [ ] Preserve the last healthy revision while starting the candidate separately. Promote only after health and revision checks. Reconnect sleeping sandboxes, recover port conflicts, cache dependencies, install in the background and show accurate startup progress.
- [ ] Add cross-route screenshots at 390/768/1440, interaction and accessibility tests. Repair runtime failures with bounded retries. Distinguish HTTP checks from browser evidence.

Acceptance — break a candidate, wake a stopped sandbox, change dependencies and refresh during startup. Verify the previous working version remains accessible until the new revision passes.

## 5. Agent execution

- [ ] Probe streaming, tool, vision and usage capabilities. Add operator-configured provider fallback, context compression, persistent project decisions, revision-aware tool caching, loop detection and targeted repair.
- [ ] Persist follow-up instructions with ordering, cancellation and editing. Apply at a safe checkpoint, never start conflicting mutations.

Acceptance — simulate missing usage, unsupported tools, rate limits, duplicate requests, edits during a run and large contexts. Compare token cost and build time with baseline.

## 6. Publishing and recovery

- [x] Stage the candidate environment independently and retain the prior release through process and proxy checks. Attempt automatic restoration on activation failure.
- [ ] Keep immutable release artifacts, environment versions, preview deployments, history and logs. Verify health before atomic promotion, keep the current release on failure, and support rollback by release ID.
- [ ] Track DNS validation, certificate issuance and renewal, HTTPS probes and authentication synchronization. Retry pending verification.

Acceptance — fail build, certificate and health steps independently. Verify the old site continues serving and rollback restores the correct code and environment.

## 7. History and operations

- [ ] Snapshot successful builds with prompt references, named checkpoints, previews, diffs, file restore, full restore, duplication and undo. Explain separate database recovery requirements.
- [ ] Provide searchable run timelines and admin views for active/queued/failed work, worker health, model latency, tokens, first preview, sandbox startup, provisioning, auth, billing, deployment failures, rate limits and job history. Redact sensitive data and enforce retention.

Acceptance — restore one file and a full revision without affecting live data. Correlate a synthetic failure across worker, billing and preview via run ID.

## 8. Generated application jobs

- [ ] Isolate generated jobs from internal workflows with tenant-specific credentials, quotas and queues. Support schedules, recurring tasks, events, webhooks, retries, cancellation, logs, history and failed-job recovery.

Acceptance — test duplicate deliveries, quota exhaustion, tenant isolation and schedule changes with a fake webhook receiver.

## 9. Visual quality

- [ ] Add optional vision critique, asset selection and licensing, persistent design tokens and component memory, reference matching, design exploration and bounded refinement. Use responsive screenshots and functional checks from phase 4.

Acceptance — compare new builds, existing edits and reference tasks against fixed fixtures. Track visual defects, consistency, keyboard support, motion preferences, cost and preview latency.

## Verification log

### 2026-12-14 · Initial patches in phases 0–2

- Local workspace based on b30d24c. Targeted safety and stack-policy tests passed (34). Full Vitest run passed (439 tests across 54 files), ESLint passed and the Next.js production build completed with TypeScript and 21 static pages.
- Tests use mock providers and the in-memory ledger. They cover failed and empty schema inspection, forced command rejection, scaffold defaults, project origin filtering, lost settlement acknowledgements, duplicate hold releases, terminal event redelivery, cancellation, provisioning failure and sandbox sync failure.
- No live migrations, customer project edits, deployments, OAuth sign-ins, external billing operations or real worker restarts were performed. Existing generated auth code needs an explicit upgrade. Origin changes are applied on environment sync. Provider setup success does not prove end-to-end service health.
- Next staging gate — exercise a disposable app through database creation, an additive migration, a failed migration, preview login, verified domain change and worker interruption. Compare the resulting run, event history, ledger and project state. Do not enable unattended mid-turn retries until the side-effect journal is in place.

### 2026-12-14 - Recovery, accounting and Cloud checks

- Local verification passed with 449 tests across 56 files, ESLint, TypeScript and production build (21 static pages). The isolated PGlite suite applies migration 0014, injects a failed balance update, verifies transaction rollback, retries the queued entry and checks duplicate delivery. It also rejects stale worker and cancelled checkpoint writes.
- Worker tests mock Temporal and the runner. They verify encrypted state handoff, run binding, claim conflicts and refusal to replay uncertain work. Cloud tests use mocked providers. No live customer database, provider or worker was changed.
- Rollout requires the 0014 tables, a shared stable COGNIX_SECRETS_KEY for encrypted recovery, and a running worker for reconciliation. Drain previous workers before switching. State larger than 32 MiB before compression cannot resume automatically. Do not replay historical billing without checking prior holds.
- Staging still needs a real worker interruption during a model turn and during a write, a browser refresh, live provider permission checks and confirmation of ledger balances after restart. The service checks report limited read-only evidence, not login, upload or email delivery.

### 2026-12-14 - Interruption, authentication, previews and releases

- Run `node --import tsx scripts/test-worker-recovery.mjs` with the Temporal CLI installed. A local server redelivered an activity after a worker exited between two synthetic operations. The replacement loaded an encrypted file checkpoint. Each operation ran once. This exercise excludes production services, the real model, billing and mid-write crashes.
- Browser session against scaffold Better Auth 1.3.7 with Drizzle and disposable PGlite passed signup, refresh, logout, incorrect password rejection, login and protected-route checks. The standalone fixture omitted the Next.js cookie plugin. Embedded previews, OAuth and deployed domains still need verification.
- An Edge fixture with intercepted HTML reproduced 150 px overflow at 390 px and none at 768 or 1440 px. The corrected fixture passed all three widths. The sandbox needs Playwright and Chromium installed for these checks. The probe does not submit forms or check visual fidelity.
- Mock sandbox tests cover failed directory switches, failed public proxy verification, retained backups and rollback failure. Run a staging publish on Daytona before rollout. Verify a failed activation serves the old release and environment, then confirm the new release after retry. Process switching can briefly interrupt service.
- Final local checks passed with 458 tests across 59 files, ESLint, the Next.js production build including TypeScript, and git diff --check.

### 2026-12-14 - Staging evidence and product review

- A private Daytona sandbox served a minimal Node release. A second version passed loopback but returned 503 through the signed proxy. The public response body reverted to the original version. A third release served the updated body. The fixture deleted the sandbox. This excludes custom DNS, TLS issuance, Next.js environment rotation and concurrent deployments.
- A local Temporal worker exited during an HTTP write to a separate loopback service. The service recorded one effect. On redelivery the fixture verified that the checkpoint reader rejected automatic resume. The production workflow and real billing provider were not exercised.
- Edge exercised signup, reload, sign-out and sign-in inside a cross-site iframe with intercepted HTTPS routes, the generated auth configuration and PGlite. The isolated handler omits the Next.js cookie plugin. GitHub OAuth tests use a mocked token endpoint and cover the authorization challenge, callback, account, state and expiry. Live provider consent and generated-app social login remain unverified.
- 461 tests across 61 files passed along with lint, production build and whitespace checks. Reproduction commands are in the README.

| Concern | Evidence and next check |
| --- | --- |
| Generation quality | The benchmark CLI now separates explicit assessments from completion and filters tagged scenarios. Collect independent reviews of all seven cases with reproducible inputs and redacted evidence. |
| Scale | Single-sandbox rollback and local worker interruption passed. Measure queue delay, error rates and duplicate effects under concurrent builds in a staging tenant. |
| Infrastructure | The local tests can exercise auth and worker failures separately. Document minimum provider sets and rehearse provider outages before production rollout. |
| Time and token cost | Compare first preview, final duration, turns and input tokens per scenario on the same model. Include retries, output tokens and cost per accepted result. No measured speedup yet. |
| Module size | At review, store.ts had 3970 lines, workspace-client.tsx 2997 and runner.ts 1942. Extract persistence and orchestration responsibilities behind existing public interfaces with contract tests. |
| Framework support | The default scaffold targets Next.js. The Node publish fixture demonstrates runtime flexibility only. Benchmark a Vite project before claiming comparable generation support. |
| Branding | UI labels, metadata and README use Curator. Legacy identifiers, headers and environment variables remain stable. Audit server-provided messages separately. |
| Community | Local history has two author identities. This does not measure active users. The README now describes how to submit reproducible evaluations. Track external contributions and repeat participation. |

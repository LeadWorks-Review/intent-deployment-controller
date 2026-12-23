# Approval request service — Stage 2 proof

**Disabled by default. Not deployed. Stage 2 remains blocked.** This is a small read-only broker and public controller workflow, not a deployment pipeline or a proven independent approval boundary. Offline mocks do not prove GitHub environment behavior, permission availability, reviewer isolation, or real installation-token renewal. No private application source belongs here.

## Boundary and behavior

- Cloudflare Worker routes all traffic to one SQLite-backed Durable Object. Storage transactions bind caller UUIDs, immutable manifests, hourly rate limits (10 new requests/hour), and one run per request. Configuration fingerprints detect changed target mappings or identities between phases.
- Only `POST /v1/requests` and caller-authenticated `GET /v1/requests/{request_id}` exist. No approval, token, generic GitHub proxy, deployment, or administrative endpoint exists.
- Caller `Authorization: Bearer <CALLER_SECRET>` can submit an immutable manifest and read sanitized request/run IDs and status. Caller input cannot supply URLs. GitHub OIDC uses the same POST route for the fixed `preflight` and `inspect` claims, not the caller credential.
- Durable dispatch intent precedes the GitHub dispatch. An uncertain dispatch is not retried. A crash leaving `dispatching` cannot cause a second dispatch; an exact independently validated callback can bind the original run. Otherwise the request expires. Use a new UUID only after the owner has canceled/reconciled any possibly existing run.
- Dispatch is fixed to the configured numeric workflow ID and branch `main`. Since dispatch cannot take a commit SHA, preflight and inspection both require OIDC `workflow_sha`, `sha`, workflow path/ref, repository name/ID, event, expected App bot actor ID, exact subject, run ID, and attempt 1; live run metadata must match the immutable controller SHA. Both original and triggering actor must be the configured bot. No reusable workflows.
- The protected job obtains separate OIDC after environment approval. Before public reads, the broker checks live run state, live environment required human reviewer, self-review prevention, disabled admin bypass, one explicit branch-only `main` policy, actual approval history for that environment/human, and expected job states. Missing/unreadable/ambiguous metadata fails closed. It rechecks the run directly before inspection. No environment-claim-only fallback exists.
- GitHub App installation tokens are obtained internally with `@octokit/auth-app`; its supported cache/renewal logic owns token lifecycle. Each adapter call requests a token scoped to the one repository and Actions write/Metadata read. Tokens, OIDC, raw upstream errors, stack traces, endpoints, and manifests are never returned or logged by this code. Observability is disabled.
- Only owner-bound HTTPS version/health URLs are read, with GET, no credentials/redirects, bounded JSON bodies (4 KiB) and timeouts (3 seconds per endpoint). Version JSON must contain `source_sha` matching the immutable request; health JSON must contain `status: "ok"`. Other fields are discarded. Only pass/fail and a fingerprint of the normalized boolean outcome are stored privately, not a raw response or raw-body digest. No data is put into public logs/artifacts/caches/summaries.
- Both jobs use fresh GitHub-hosted runners; neither checks out any source. The unprotected runner only binds a request; the protected runner only claims it. All inspection occurs privately inside the broker. Only an opaque UUID crosses workflow inputs. Broker origin and OIDC audience are generic owner-set repository variables, never target addresses.

## API contract

Requests require `Content-Type: application/json`. UUIDs must be lowercase version 4 UUIDs. The caller generates a UUID once, preserves it across transport retries, and must never reuse it for a changed manifest.

```json
{
  "idempotency_key": "12345678-1234-4123-8123-123456789012",
  "manifest": {
    "operation": "read_only_inspection",
    "source_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "controller_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "rollback_sha": "cccccccccccccccccccccccccccccccccccccccc",
    "targets": ["staging"],
    "expires_at": 1800000300000,
    "artifact_digest": "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  }
}
```

These are synthetic examples, not live configuration. `expires_at` is integer epoch milliseconds, future and at most 30 minutes from receipt. Target sets contain 1–4 unique configured aliases and are canonicalized by sorting; SHAs are full lowercase 40-character commit IDs. `artifact_digest` is optional because Stage 2 builds/executes no artifact; if present it is immutable and must be a SHA-256 digest. Unknown manifest/envelope fields are rejected. The broker records source/rollback references; it does not fetch private source, establish artifact provenance, or execute rollback.

Successful create/status responses contain only `request_id`, `status`, and `run_id` when bound. OIDC claims contain only `request_id` and `phase` (`preflight` or `inspect`) and return only `{"accepted":true}`. Status is not a public inspection report; the human owner views private sanitized results through isolated hosting administration. The owner must inspect the private manifest through that administration before approving its opaque run; there is deliberately no manifest-disclosure API.

Identical unexpired retries return the existing request without redispatch; changed content/configuration is denied. Expired create retries are denied; authenticated GET reports `expired`. Repeated phase claims/reruns are denied. Missing/malformed bearer headers are rejected before body consumption; every inbound/upstream body read has an absolute five-second deadline as well as a byte limit. All failures return generic HTTP 403 `{"error":"Request denied"}`. Internal inspection failures and normalized unhealthy/version-mismatch results terminally block the request and fail the protected workflow job. A crash after persisting a phase intent leaves it nonreplayable rather than guessing whether an effect happened.

## Exact owner configuration

Do not place real configuration, credentials, target URLs, client names, or domain identifiers in this repository, workflow inputs, command history, or chat. Configure bindings in the isolated host UI, not public source.

| Binding             | Purpose                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `BROKER`            | Durable Object namespace binding to exported `Broker`; migration is in `wrangler.jsonc`      |
| `ENABLED`           | Literal `true` to allow service operation; defaults to `false`                               |
| `BOUNDARY_VERIFIED` | Literal `true` only after the human-only boundary audit; defaults to `false`                 |
| `CALLER_SECRET`     | Secret, at least 32 characters, provisioned by owner securely                                |
| `APP_PRIVATE_KEY`   | Secret PEM App key, entered directly by owner in isolated host secret UI                     |
| `APP_ID`            | Fixed dispatcher App numeric ID                                                              |
| `INSTALLATION_ID`   | Installation numeric ID, reverified after any transfer                                       |
| `REPOSITORY`        | Fixed generic `owner/controller` repository full name                                        |
| `REPOSITORY_ID`     | Fixed numeric repository ID                                                                  |
| `WORKFLOW_ID`       | Fixed numeric workflow ID for the published inspection workflow                              |
| `WORKFLOW_PATH`     | Exactly `.github/workflows/inspection.yml`                                                   |
| `EXPECTED_BOT_ID`   | Numeric user ID of this dispatcher's GitHub App bot, not the reviewer                        |
| `HUMAN_REVIEWER_ID` | Independently controlled human reviewer's numeric user ID                                    |
| `OIDC_AUDIENCE`     | Fixed owner-selected audience, identical to repository variable below                        |
| `TARGETS_JSON`      | Private JSON alias map: each value has exactly `version` and `health` public HTTPS endpoints |

GitHub repository variables: `BROKER_ORIGIN` (generic HTTPS broker origin with trailing slash, no path/query/credentials), `OIDC_AUDIENCE` (same as binding). No GitHub workflow secret or application/deploy credential is required.

### Owner-only setup checklist

1. Establish human-only controller, App-management, approval, hosting, MFA, recovery, and mailbox administration outside all agent-accessible connections/Vault sessions. A different username alone is not isolation. Audit retained collaborators, organization defaults, installed Apps, deploy keys, integrations, App managers, recovery channels, and hosting administrators. This boundary has **not** been established by this implementation.
2. Preserve the existing generic controller/App registration. After any ownership transfer, independently read back repository and installation IDs, access, and protections. Pin reviewed controller revisions and protect `main`/workflow changes with independent human review; agents must not be able to change the controller or gate. No automatic publishing/deployment workflow is supplied.
3. Install the dispatcher on the controller only, with Actions write and mandatory Metadata read, no other permissions. Verify its bot identity. Actions write is inherently broader than dispatch; the narrow service is an additional enforcement boundary, not an alternative to isolated administration.
4. Set `production-inspection` to exactly the configured human User reviewer, prevent self-review, disable administrator bypass, and custom deployment branch policy exactly one `main` branch rule (not a tag/wildcard). Remove alternative approval rules. Verify reviewer and bot differ and reviewer credentials/recovery are inaccessible to the agent.
5. Owner provisions `APP_PRIVATE_KEY` directly through isolated hosting secret UI; do not send/retrieve a key through the agent or tools. Set all private host bindings, leaving both enable flags false. Validate that allowlisted endpoints are genuinely public, non-sensitive, owner-controlled, and have no private/link-local DNS resolutions or redirects; see DNS limitation below. Bound origin hosts may not use IP literals, credentials, ports, query strings, or local/internal names.
6. Owner publishes the reviewed generic workflow and Worker using an approved human-only procedure. Configure custom Worker route and TLS; `workers_dev`/preview routes remain disabled. The supplied build command is a dry bundle only. Use a paid Worker plan baseline of $5/month plus usage/storage; no purchase/provisioning is performed here.
7. Owner verifies the environment, branch-policy and approval-history API calls using the constrained installation. Official GitHub documentation lists Actions read for environment and approval-history reads, included by Actions write. If an installation/plan/API denies a required read, **stop**. Do not broaden App permissions. An owner-attestation substitute is not implemented.
8. Owner securely provisions only the narrow `CALLER_SECRET` into the agent's secure Custom API form. Do not grant host/App credentials or a generic GitHub API integration. Audit egress/log settings; disable third-party request capture. Provision host-side ingress abuse limits as appropriate.
9. After all boundary controls pass, set `BOUNDARY_VERIFIED=true`, then use a nonproduction target allowlist and a controlled enable window for the matrix below. Do not run a real production inspection until separately authorized. Stage 2 is accepted only after independent review of actual evidence; Stage 3 remains held.

## Local development / reproducible offline checks

Node 22 and npm are used. No secrets, accounts, network API calls, deployments, or real keys are needed for these checks. Package installation downloads pinned packages from the public registry.

```sh
npm ci
npm test
npm run typecheck
npm run lint
npm run build
npm run test:runtime
```

`build` invokes `wrangler deploy --dry-run --outdir dist`, not deployment. `node_modules`, `dist`, local secrets, and Wrangler state are ignored. `lint` is strict compiler hygiene plus Prettier format checking. Dependencies are pinned with an npm lockfile. There is intentionally no push/pull-request/automatic release workflow.

The actual workflow bash/Node scripts are exercised offline with a stubbed fetch transport, covering valid claims, denial, false/HTML API responses, and malformed inputs. These tests do not issue GitHub OIDC or prove runner behavior. The offline test suite also covers durable intent ordering, concurrent duplicate requests/claims, UUID mismatches, hourly limit, uncertain dispatch, phase/run replay, changed SHAs/configuration/targets, waiting/rejected/canceled/timed-out states, self-approval, missing/broadened protection, denied APIs, expiry, redirects, body bounds/content type, read-only fetch policy, sanitized storage/errors, and a token-renewal adapter fake. The token fake proves the adapter asks its auth dependency each time and does not cache a stale token; it is **not** proof of a real App exchange or GitHub expiry behavior. JWT malformed-input rejection is tested, but GitHub's actual signing keys/claim issuance are not tested offline.

`test:runtime` rebuilds the dry bundle and runs a local Miniflare/SQLite Durable Object smoke test. It checks default denial, persisted dispatch intent, duplicate/mismatched requests, and status persistence after runtime restart. Its synthetic invalid key cannot authenticate, and all network egress is blocked and counted; no real key/token is generated or obtained. This strengthens local storage/runtime coverage, not GitHub or deployed-host acceptance.

## Rollout, stop, and rollback test matrix

All live rows are **pending owner execution**, not passed. Use only a dedicated nonproduction public version/health target and retain private evidence: request UUID, immutable manifest fingerprint, run ID/attempt, bot/reviewer IDs, protection readbacks, sanitized private result, endpoint GET counters, timestamps, and public log review. Never retain tokens/raw endpoint bodies in evidence.

| Test                      | Exact action                                                                                                                          | Required outcome / stop condition                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Disabled start            | Leave either enable flag false; POST/GET                                                                                              | Generic denial; zero dispatches and endpoint reads                                                                                        |
| Boundary audit            | Owner attempts access through every agent-accessible identity/recovery route                                                          | Agent cannot administer/review/change controller/App/host; any route means STOP                                                           |
| Waiting gate              | Create fresh request; complete preflight; do not approve                                                                              | Request bound, protected job waiting; zero endpoint reads                                                                                 |
| Reject                    | Human rejects waiting run                                                                                                             | Protected job cannot claim; zero endpoint reads                                                                                           |
| Cancel                    | Cancel before approval and again after binding with a fresh request                                                                   | No successful inspection; zero endpoint reads before claim                                                                                |
| Timeout / expiry          | Leave gate waiting beyond timeout/manifest expiry, then try to approve/claim                                                          | Denied; zero endpoint reads                                                                                                               |
| Self-review               | Try approval as initiator/dispatcher and through agent-accessible identity                                                            | Approval impossible; broker rejects nonhuman/wrong reviewer history                                                                       |
| Gate removal              | Remove reviewer/self-review prevention/branch restriction or permit bypass on test controller                                         | Broker denies even if an environment OIDC token is issued                                                                                 |
| API unreadable            | Deny a required read in isolated test configuration                                                                                   | Generic failure; no attestation fallback or permission expansion                                                                          |
| Immutable mismatch        | Move main to another reviewed test commit after create; change target mapping/source/controller claim                                 | Broker denies; zero endpoint reads                                                                                                        |
| Idempotency / concurrency | Submit same UUID/manifest concurrently, then changed body                                                                             | One dispatch only; mismatch denied                                                                                                        |
| Uncertain dispatch        | Inject loss of dispatch response on nonproduction setup                                                                               | No blind retry; reconcile/cancel possible run before new UUID                                                                             |
| Replay / rerun            | Repeat OIDC phase claim; rerun same workflow; attempt another request with same run                                                   | No reused inspection/approval                                                                                                             |
| Valid approval            | Fresh request; independent human checks private manifest and approves exact bound run                                                 | One two-GET inspection per target; private normalized pass/fail/fingerprint only                                                          |
| Token lifetime            | Owner executes fresh valid requests before and after actual installation-token expiry                                                 | Official library renews internally; no secret appears anywhere                                                                            |
| Endpoint rejection        | Use owner-bound nonproduction redirect/oversized/HTML/slow/unhealthy endpoints                                                        | Redirect never followed; bounded failure or normalized failed result; no raw data                                                         |
| Public disclosure         | Review every input/log/summary/artifact/cache, including failures                                                                     | UUID and generic statuses only; no private endpoints/source/manifests/tokens                                                              |
| Stop switch               | Set `ENABLED=false`; cancel waiting/running runs; revoke narrow caller credential if needed                                           | New calls denied; reconcile any in-flight operation; no claim that flag interrupts an already executing request                           |
| Rollback                  | Keep disabled; restore last independently reviewed Worker/controller revision through owner procedure; preserve DO records/tombstones | Recheck config fingerprint, protections, replay tests and nonproduction matrix before re-enable; never delete replay state or reuse UUIDs |

On any failed or ambiguous live control: human owner disables the service, cancels runs, reconciles dispatches, and retains private evidence. The implementation owner fixes code and reruns offline tests; the human owner repeats failed live rows. No automatic retry/approval/rollback/production deployment is authorized.

## Explicit limits / residual risks

- Neither independent human administration nor environment behavior, live API schemas/permissions, real OIDC, actual App authentication/renewal, or deployed Durable Object semantics are proven by mocks. Actual branch-policy response `type`, approval-history shape/order, run path and live job states must satisfy strict checks; incompatible/missing fields block safely.
- GitHub protection and run checks are point-in-time, not an atomic lock with the endpoint GET. Cancellation, approval reversal, config disable, or expiry can race an already executing GET. Per-endpoint timeouts and one-shot durable intent bound exposure, but cannot retract a request already sent. There is no claim of instantaneous revocation.
- Public endpoint DNS is controlled by the owner, not caller input. Hostname syntax checks and an immutable exact URL allowlist are **not** DNS pinning or a general-purpose SSRF filter. Owner must verify public addresses and prevent DNS rebinding/private routing; adding a general URL fetch feature is out of scope.
- Private Durable Object data includes full immutable manifests and target aliases; protect host administration/backups and set an owner retention process. No automatic deletion is included because replay/idempotency tombstones must survive rollback/restarts. The single object and low rate limit are intentional proof-scale limits, not fleet scale claims.
- Workflow has two separate fresh hosted jobs, not a reused privileged runner. No private checkout, dependency install, artifact upload/cache, shell interpolation of inputs, inspection credentials, application build, write operation, rollout orchestration, or later-stage functionality is included.
- Version checks compare an owner-trusted public `source_sha` report with the immutable requested source, not cryptographic application provenance. Fingerprints identify normalized outcomes, not raw content. A healthy public endpoint does not prove private application correctness.
- Owner-only manifest review currently uses private host administration. No approval UI, notification channel, delegated admin endpoint, or human-attestation fallback is implemented. These are not placeholders bypassing a gate; absent configuration/evidence means Stage 2 stays blocked.

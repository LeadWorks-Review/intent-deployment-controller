import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

// Entirely synthetic bindings. No valid key, token exchange, or live egress.
const directory = await mkdtemp(join(tmpdir(), "broker-runtime-test-"));
const id = "12345678-1234-4123-8123-123456789012";
const secret = "synthetic-local-caller-value-not-a-real-credential";
let egress = 0;
const options = (enabled) =>
  convertV4MiniflareOptions({
    modules: true,
    name: "offline-broker",
    scriptPath: "dist/index.js",
    compatibilityDate: "2025-12-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { BROKER: { className: "Broker", useSQLite: true } },
    resourcePersistencePath: directory,
    outboundService: () => {
      egress++;
      return new Response(null, { status: 503 });
    },
    bindings: {
      ENABLED: enabled ? "true" : "false",
      BOUNDARY_VERIFIED: enabled ? "true" : "false",
      CALLER_SECRET: secret,
      APP_PRIVATE_KEY: "INVALID-SYNTHETIC-TEST-KEY",
      APP_ID: "11",
      INSTALLATION_ID: "12",
      REPOSITORY: "owner/controller",
      REPOSITORY_ID: "13",
      WORKFLOW_ID: "14",
      WORKFLOW_PATH: ".github/workflows/inspection.yml",
      EXPECTED_BOT_ID: "15",
      HUMAN_REVIEWER_ID: "16",
      OIDC_AUDIENCE: "offline-test",
      TARGETS_JSON: JSON.stringify({
        staging: {
          version: "https://public.service.org/version",
          health: "https://public.service.org/health",
        },
      }),
    },
  });
const input = {
  idempotency_key: id,
  manifest: {
    operation: "read_only_inspection",
    source_sha: "a".repeat(40),
    controller_sha: "b".repeat(40),
    rollback_sha: "c".repeat(40),
    targets: ["staging"],
    expires_at: Date.now() + 300_000,
  },
};
const post = (body = input) => ({
  method: "POST",
  headers: {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(body),
});
const origin = "https://broker.service.org/v1/requests";
let runtime;
try {
  runtime = new Miniflare(options(false));
  assert.equal((await runtime.dispatchFetch(origin, post())).status, 403);
  await runtime.dispose();
  runtime = new Miniflare(options(true));
  const first = await runtime.dispatchFetch(origin, post());
  assert.equal(first.status, 200);
  assert.equal((await first.json()).status, "dispatch_uncertain");
  const duplicate = await runtime.dispatchFetch(origin, post());
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).status, "dispatch_uncertain");
  const mismatch = structuredClone(input);
  mismatch.manifest.source_sha = "d".repeat(40);
  assert.equal(
    (await runtime.dispatchFetch(origin, post(mismatch))).status,
    403,
  );
  await runtime.dispose();
  runtime = new Miniflare(options(true));
  const restored = await runtime.dispatchFetch(`${origin}/${id}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(await restored.json(), {
    request_id: id,
    status: "dispatch_uncertain",
  });
  assert.equal(egress, 0);
  console.log(
    "Local runtime smoke passed: disabled denial, durable intent, idempotency mismatch, restart persistence, zero egress.",
  );
} finally {
  await runtime?.dispose();
  await rm(directory, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHub, verifyOidc } from "../src/github";
import worker, { handle, type Env } from "../src/index";
import {
  approvalValid,
  boundedText,
  claimsValid,
  environmentValid,
  publicEndpoint,
  validateManifest,
  type Config,
  type Manifest,
  type Protection,
  type Run,
} from "../src/policy";
import { Service, type RecordState, type Store } from "../src/service";

const id = "12345678-1234-4123-8123-123456789012";
const controller = "a".repeat(40);
const source = "b".repeat(40);
const now = 1_800_000_000_000;
const config: Config = {
  repository: "owner/controller",
  repositoryId: "11",
  workflowId: 12,
  workflowPath: ".github/workflows/inspection.yml",
  botId: "13",
  reviewerId: "14",
  audience: "inspection-broker",
  targets: {
    staging: {
      version: "https://public.service.org/version",
      health: "https://public.service.org/health",
    },
  },
};
const manifest: Manifest = {
  operation: "read_only_inspection",
  source_sha: source,
  controller_sha: controller,
  rollback_sha: "c".repeat(40),
  targets: ["staging"],
  expires_at: now + 300_000,
};
const environment: Protection = {
  id: 15,
  name: "production-inspection",
  can_admins_bypass: false,
  protection_rules: [
    {
      type: "required_reviewers",
      prevent_self_review: true,
      reviewers: [{ type: "User", reviewer: { id: 14 } }],
    },
  ],
  deployment_branch_policy: {
    protected_branches: false,
    custom_branch_policies: true,
  },
};
const policies = {
  total_count: 1,
  branch_policies: [{ name: "main", type: "branch" }],
};
const approval = [
  {
    state: "approved",
    user: { id: 14, type: "User" },
    environments: [{ id: 15, name: "production-inspection" }],
  },
];
function claims(phase: "preflight" | "inspect") {
  return {
    repository: config.repository,
    repository_id: config.repositoryId,
    workflow_ref: `${config.repository}/${config.workflowPath}@refs/heads/main`,
    workflow_sha: controller,
    sha: controller,
    ref: "refs/heads/main",
    event_name: "workflow_dispatch",
    actor_id: config.botId,
    run_attempt: "1",
    run_id: "16",
    sub: `repo:${config.repository}:${phase === "preflight" ? "ref:refs/heads/main" : "environment:production-inspection"}`,
  };
}
const run: Run = {
  id: 16,
  run_attempt: 1,
  workflow_id: 12,
  head_sha: controller,
  head_branch: "main",
  event: "workflow_dispatch",
  status: "in_progress",
  conclusion: null,
  actor: { id: 13 },
  triggering_actor: { id: 13 },
  repository: { id: 11, full_name: "owner/controller" },
  path: ".github/workflows/inspection.yml",
};
class Memory implements Store {
  data = new Map<string, unknown>();
  private queue: Promise<unknown> = Promise.resolve();
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T) {
    this.data.set(key, structuredClone(value));
  }
  transaction<T>(callback: (store: Store) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const snapshot = structuredClone(this.data);
      try {
        return await callback(this);
      } catch (error) {
        this.data = snapshot;
        throw error;
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }
}
function fixture() {
  const store = new Memory();
  const requests: Array<{ url: string; init: RequestInit }> = [];
  let clock = now;
  const overrides = new Map<string, unknown>();
  let dispatchFailure = false;
  const transport = (async (
    url: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const path = String(url);
    requests.push({ url: path, init });
    if (path.includes("/dispatches")) {
      // Validate durable intent was saved before the outbound side effect.
      assert.equal(
        (await store.get<RecordState>(`request:${id}`))?.status,
        "dispatching",
      );
      if (dispatchFailure) throw new Error("PRIVATE_KEY=do-not-leak");
      return new Response(null, { status: 204 });
    }
    for (const [suffix, value] of overrides)
      if (path.endsWith(suffix)) {
        if (value === "WAIT_FOR_ABORT")
          return new Promise<Response>((_resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("timeout was not enforced")),
              4000,
            );
            init.signal!.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(init.signal!.reason);
              },
              { once: true },
            );
          });
        if (value === "EXPIRE_AFTER_VERSION") {
          clock = manifest.expires_at;
          return Response.json({ source_sha: source });
        }
        if (value instanceof Error) throw value;
        if (value instanceof Response) return value;
        return Response.json(value);
      }
    if (path.endsWith("/16")) return Response.json(run);
    if (path.endsWith("/approvals")) return Response.json(approval);
    if (path.endsWith("/production-inspection"))
      return Response.json(environment);
    if (path.includes("/deployment-branch-policies"))
      return Response.json(policies);
    if (path.includes("/attempts/1/jobs"))
      return Response.json({
        total_count: 2,
        jobs: [
          { name: "preflight", status: "completed", conclusion: "success" },
          { name: "inspect", status: "in_progress", conclusion: null },
        ],
      });
    assert.ok(path.startsWith("https://public.service.org/"));
    return Response.json(
      path.endsWith("/version")
        ? { source_sha: source, private: "never persist this" }
        : { status: "ok" },
    );
  }) as typeof fetch;
  const service = new Service({
    config: structuredClone(config),
    store,
    auth: async () => ({ token: "mock-token" }),
    verify: async (token) => claims(token as "preflight" | "inspect"),
    transport,
    now: () => clock,
  });
  return {
    store,
    service,
    requests,
    overrides,
    tick: (value: number) => {
      clock = value;
    },
    failDispatch: () => {
      dispatchFailure = true;
    },
    create: () => service.create({ idempotency_key: id, manifest }),
    preflight: () =>
      service.claim({ request_id: id, phase: "preflight" }, "preflight"),
    inspect: () =>
      service.claim({ request_id: id, phase: "inspect" }, "inspect"),
    reads: () =>
      requests.filter((r) => r.url.startsWith("https://public.service.org/")),
  };
}
test("valid independent approval permits exactly two bounded public reads and private sanitized result", async () => {
  const f = fixture();
  assert.equal((await f.create()).status, "dispatched");
  assert.equal(f.reads().length, 0);
  await f.preflight();
  assert.equal(f.reads().length, 0);
  await f.inspect();
  assert.equal(f.reads().length, 2);
  for (const request of f.reads()) {
    assert.equal(request.init.method, "GET");
    assert.equal(request.init.redirect, "error");
    assert.deepEqual(request.init.headers, { Accept: "application/json" });
  }
  const record = await f.store.get<RecordState>(`request:${id}`);
  assert.equal(record?.status, "complete");
  assert.equal(record?.result?.pass, true);
  assert.match(record!.result!.fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(record?.result).includes("never persist"));
  assert.deepEqual(Object.keys(await f.service.status(id)).sort(), [
    "request_id",
    "run_id",
    "status",
  ]);
  await assert.rejects(f.inspect());
  await assert.rejects(f.preflight());
  assert.equal(f.reads().length, 2);
});
test("waiting/unbound requests cannot inspect", async () => {
  const f = fixture();
  await f.create();
  await assert.rejects(f.inspect());
  assert.equal(f.reads().length, 0);
});
for (const state of [
  "rejected",
  "pending",
  "waiting",
  "cancelled",
  "timed_out",
]) {
  test(`${state} approval history cannot inspect`, async () => {
    const f = fixture();
    await f.create();
    await f.preflight();
    f.overrides.set("/approvals", [{ ...approval[0], state }]);
    await assert.rejects(f.inspect());
    assert.equal(f.reads().length, 0);
    assert.equal((await f.service.status(id)).status, "blocked");
  });
}
for (const status of [
  "waiting",
  "queued",
  "completed",
  "cancelled",
  "timed_out",
]) {
  test(`live run ${status} cannot inspect`, async () => {
    const f = fixture();
    await f.create();
    await f.preflight();
    f.overrides.set("/16", { ...run, status });
    await assert.rejects(f.inspect());
    assert.equal(f.reads().length, 0);
  });
}
test("missing, duplicate, bot, self, unrelated environment, and changed human approvals fail closed", async () => {
  for (const approvals of [
    [],
    [...approval, ...approval],
    [{ ...approval[0], user: { id: 13, type: "Bot" } }],
    [{ ...approval[0], user: { id: 13, type: "User" } }],
    [{ ...approval[0], user: { id: 99, type: "User" } }],
    [
      {
        ...approval[0],
        environments: [{ id: 99, name: "production-inspection" }],
      },
    ],
  ])
    assert.throws(() => approvalValid(approvals, config, 15));
  assert.throws(() =>
    approvalValid(approval, { ...config, reviewerId: "13" }, 15),
  );
});
test("environment bypass, self-review, missing reviewer and broadened branch restriction fail closed", () => {
  for (const changed of [
    { ...environment, can_admins_bypass: true },
    { ...environment, protection_rules: [] },
    {
      ...environment,
      protection_rules: [
        { ...environment.protection_rules[0], prevent_self_review: false },
      ],
    },
    { ...environment, deployment_branch_policy: null },
  ])
    assert.throws(() => environmentValid(changed, policies, "14"));
  for (const changed of [
    { total_count: 0, branch_policies: [] },
    { total_count: 1, branch_policies: [{ name: "*", type: "branch" }] },
    { total_count: 1, branch_policies: [{ name: "main", type: "tag" }] },
    { total_count: 2, branch_policies: policies.branch_policies },
  ])
    assert.throws(() => environmentValid(environment, changed, "14"));
});
test("environment/approval API permission errors block rather than fall back to OIDC environment claim", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  f.overrides.set(
    "/production-inspection",
    new Response('{"secret":"never expose"}', { status: 403 }),
  );
  await assert.rejects(f.inspect());
  assert.equal(f.reads().length, 0);
});
test("expired requests cannot bind or inspect", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  f.tick(manifest.expires_at);
  await assert.rejects(f.inspect());
  assert.equal(f.reads().length, 0);
  assert.equal((await f.service.status(id)).status, "expired");
});
test("caller UUID idempotency, concurrent duplicates, and mismatches", async () => {
  const f = fixture();
  await Promise.all([f.create(), f.create(), f.create()]);
  assert.equal(
    f.requests.filter((r) => r.url.endsWith("/dispatches")).length,
    1,
  );
  await assert.rejects(
    f.service.create({
      idempotency_key: id,
      manifest: { ...manifest, source_sha: "d".repeat(40) },
    }),
  );
  await assert.rejects(
    f.service.create({
      idempotency_key: id,
      manifest: { ...manifest, expires_at: now + 60_000 },
    }),
  );
  await assert.rejects(
    f.service.create({
      idempotency_key: id,
      manifest: { ...manifest, targets: [] },
    }),
  );
});
test("durable rate limit persists across service instances and allows no eleventh new request", async () => {
  const f = fixture();
  // First intent uses the fixture's dispatch assertion. Others fail dispatch safely.
  await f.create();
  for (let i = 1; i < 10; i++)
    await f.service.create({
      idempotency_key: `12345678-1234-4123-8123-${String(i).padStart(12, "0")}`,
      manifest,
    });
  await assert.rejects(
    f.service.create({
      idempotency_key: "12345678-1234-4123-8123-999999999999",
      manifest,
    }),
  );
  assert.equal((await f.store.get<{ count: number }>("rate"))?.count, 10);
});
test("uncertain dispatch is persisted, never retried, and cannot bind", async () => {
  const f = fixture();
  f.failDispatch();
  assert.equal((await f.create()).status, "dispatch_uncertain");
  await f.create();
  assert.equal(f.requests.length, 1);
  await assert.rejects(f.preflight());
  assert.equal(f.reads().length, 0);
});
test("changed workflow/controller/source binding claims, actor, event, ref and rerun attempts are rejected", () => {
  for (const [key, value] of Object.entries({
    workflow_sha: "d".repeat(40),
    sha: "d".repeat(40),
    actor_id: "99",
    run_attempt: "2",
    ref: "refs/heads/other",
    event_name: "pull_request",
    repository_id: "99",
    repository: "other/repo",
    workflow_ref:
      "owner/controller/.github/workflows/other.yml@refs/heads/main",
    sub: "repo:owner/controller:environment:other",
  }))
    assert.throws(() =>
      claimsValid(
        { ...claims("inspect"), [key]: value },
        config,
        manifest,
        "inspect",
      ),
    );
});
test("live changed SHA, workflow ID, actor, branch and attempt are rejected", async () => {
  for (const change of [
    { head_sha: "d".repeat(40) },
    { workflow_id: 99 },
    { run_attempt: 2 },
    { head_branch: "other" },
    { triggering_actor: { id: 99 } },
  ]) {
    const f = fixture();
    await f.create();
    f.overrides.set("/16", { ...run, ...change });
    await assert.rejects(f.preflight());
    assert.equal(f.reads().length, 0);
  }
});
test("concurrent inspection claims are one-shot", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  const results = await Promise.allSettled([f.inspect(), f.inspect()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(f.reads().length, 2);
});
test("changed persisted manifest, owner targets or config fingerprint fails closed", async () => {
  for (const change of ["manifest", "config"]) {
    const f = fixture();
    await f.create();
    await f.preflight();
    const record = (await f.store.get<RecordState>(`request:${id}`))!;
    if (change === "manifest") record.manifest.targets = ["other"];
    else record.configHash = "changed";
    await f.store.put(`request:${id}`, record);
    await assert.rejects(f.inspect());
    assert.equal(f.reads().length, 0);
  }
});
test("one run cannot bind two different requests", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  const nextId = "12345678-1234-4123-8123-999999999999";
  await f.service.create({ idempotency_key: nextId, manifest });
  await assert.rejects(
    f.service.claim({ request_id: nextId, phase: "preflight" }, "preflight"),
  );
});
test("manifest target allowlist, fixed operation, immutable SHA format and bounded fields", () => {
  for (const change of [
    { operation: "deploy" },
    { targets: ["https://evil.org/"] },
    { targets: ["other"] },
    { targets: ["staging", "staging"] },
    { source_sha: "main" },
    { controller_sha: "main" },
    { rollback_sha: "main" },
    { expires_at: now - 1 },
    { expires_at: now + 31 * 60_000 },
    { artifact_digest: "raw" },
    { arbitrary: true },
  ])
    assert.throws(() =>
      validateManifest({ ...manifest, ...change }, config, now),
    );
});
test("endpoint policy rejects IPs, credentials, ports, HTTP and local/private-style names", () => {
  for (const url of [
    "http://public.service.org",
    "https://u:p@public.service.org",
    "https://127.0.0.1",
    "https://[::1]",
    "https://public.service.org:8443",
    "https://host.local",
    "https://host.internal",
    "https://localhost",
    "https://public.service.org/?key=x",
  ])
    assert.throws(() => publicEndpoint(url));
});
for (const [name, response] of [
  [
    "redirect",
    new Response(null, {
      status: 302,
      headers: { Location: "https://evil.org/" },
    }),
  ],
  [
    "HTML",
    new Response("raw private data", {
      headers: { "Content-Type": "text/html" },
    }),
  ],
  ["oversized body", Response.json({ payload: "x".repeat(5000) })],
] as const) {
  test(`${name} response is rejected without following redirects or persisting raw data`, async () => {
    const f = fixture();
    await f.create();
    await f.preflight();
    f.overrides.set("/version", response.clone());
    await assert.rejects(f.inspect());
    assert.equal(f.reads().length, 1);
    assert.ok(
      !JSON.stringify([...f.store.data.values()]).includes("raw private data"),
    );
  });
}
test("timeout and network failure block the request without raw errors", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  f.overrides.set("/version", new Error("private hostname or key"));
  await assert.rejects(f.inspect(), { message: "Request denied" });
  assert.equal((await f.service.status(id)).status, "blocked");
});
test("unexpected version and unhealthy body produce sanitized private fail", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  f.overrides.set("/version", { source_sha: "wrong" });
  f.overrides.set("/health", { status: "unhealthy" });
  await assert.rejects(f.inspect(), { message: "Request denied" });
  assert.equal((await f.service.status(id)).status, "blocked");
  assert.equal(
    (await f.store.get<RecordState>(`request:${id}`))?.result?.pass,
    false,
  );
});
test("adapter obtains token on every call and delegates expiry renewal to official auth adapter", async () => {
  let time = 0;
  let calls = 0;
  const headers: string[] = [];
  const github = new GitHub(
    config,
    async (options) => {
      calls++;
      assert.deepEqual(options.repositoryIds, [11]);
      assert.deepEqual(options.permissions, {
        actions: "write",
        metadata: "read",
      });
      return { token: time < 3600 ? "first-mock-token" : "renewed-mock-token" };
    },
    (async (_url: unknown, init: RequestInit) => {
      headers.push((init.headers as Record<string, string>).Authorization);
      return Response.json({});
    }) as typeof fetch,
  );
  await github.request("GET", "actions/runs/16");
  time = 3601;
  await github.request("GET", "actions/runs/16");
  assert.equal(calls, 2);
  assert.deepEqual(headers, [
    "Bearer first-mock-token",
    "Bearer renewed-mock-token",
  ]);
});
test("sanitized HTTP failures, no approval/proxy/token endpoints, status caller auth", async () => {
  const f = fixture();
  const env = { CALLER_SECRET: "mock-secret-only".repeat(3) } as Env;
  for (const request of [
    new Request("https://broker.service.org/v1/requests/" + id),
    new Request("https://broker.service.org/v1/token", { method: "POST" }),
    new Request("https://broker.service.org/v1/approve", { method: "POST" }),
    new Request("https://broker.service.org/v1/requests", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong",
      },
      body: '{"private":"raw-secret"}',
    }),
  ]) {
    const response = await handle(request, env, f.service);
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '{"error":"Request denied"}');
  }
});
test("bounded stream rejects body without content-length; malformed OIDC fails before network", async () => {
  await assert.rejects(boundedText(new Response("x".repeat(100)), 10));
  await assert.rejects(verifyOidc("not-a-jwt", config.audience));
});
test("disabled and incomplete owner configuration cannot reach namespace or GitHub", async () => {
  for (const env of [
    {},
    { ENABLED: "true" },
    { ENABLED: "true", BOUNDARY_VERIFIED: "true" },
  ]) {
    const response = await worker.fetch(
      new Request("https://broker.service.org/v1/requests"),
      env as Env,
    );
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '{"error":"Request denied"}');
  }
});
test("HTTP caller can only create/status and cannot use caller credential as approval", async () => {
  const f = fixture();
  const env = { CALLER_SECRET: "mock-caller-secret".repeat(3) } as Env;
  const headers = {
    Authorization: `Bearer ${env.CALLER_SECRET}`,
    "Content-Type": "application/json",
  };
  assert.equal(
    (
      await handle(
        new Request("https://broker.service.org/v1/requests", {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: id, manifest }),
        }),
        env,
        f.service,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await handle(
        new Request("https://broker.service.org/v1/requests/" + id, {
          headers,
        }),
        env,
        f.service,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await handle(
        new Request("https://broker.service.org/v1/requests", {
          method: "POST",
          headers,
          body: JSON.stringify({ request_id: id, phase: "inspect" }),
        }),
        env,
        f.service,
      )
    ).status,
    403,
  );
  assert.equal(f.reads().length, 0);
});
test("network timeout signal actually aborts a stalled inspection", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  f.overrides.set("/version", "WAIT_FOR_ABORT");
  await assert.rejects(f.inspect(), { message: "Request denied" });
  assert.equal((await f.service.status(id)).status, "blocked");
  assert.equal(f.reads().length, 1);
});
test("expiry between version and health stops further endpoint reads", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  f.overrides.set("/version", "EXPIRE_AFTER_VERSION");
  await assert.rejects(f.inspect());
  assert.equal(f.reads().length, 1);
});
test("durable replay state survives replacement service instance", async () => {
  const f = fixture();
  await f.create();
  await f.preflight();
  await f.inspect();
  const replacement = new Service({
    config,
    store: f.store,
    auth: async () => {
      throw new Error("must not contact GitHub");
    },
    verify: async () => claims("inspect"),
    now: () => now,
  });
  await assert.rejects(
    replacement.claim({ request_id: id, phase: "inspect" }, "inspect"),
  );
  assert.equal((await replacement.status(id)).status, "complete");
});

test("bounded request and upstream streams have an absolute read deadline", async () => {
  let canceled = false;
  const stalled = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
    },
  });
  await assert.rejects(boundedText(new Response(stalled), 100, 20), {
    message: "Request denied",
  });
  assert.equal(canceled, true);
});
test("missing bearer is rejected before consuming a stalled request body", async () => {
  const f = fixture();
  const options = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: new ReadableStream<Uint8Array>({}),
    duplex: "half",
  };
  const request = new Request(
    "https://broker.service.org/v1/requests",
    options,
  );
  const response = await handle(request, {} as Env, f.service);
  assert.equal(response.status, 403);
  assert.equal(request.bodyUsed, false);
  assert.equal(f.requests.length, 0);
  await request.body?.cancel();
});

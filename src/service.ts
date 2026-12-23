import { GitHub, type Auth } from "./github";
import {
  Denied,
  approvalValid,
  boundedText,
  claimsValid,
  environmentValid,
  exact,
  fingerprint,
  object,
  publicEndpoint,
  requireThat,
  runValid,
  uuid,
  validateManifest,
  type Approval,
  type Config,
  type Manifest,
  type Protection,
  type Run,
} from "./policy";

export type RecordState = {
  id: string;
  manifest: Manifest;
  configHash: string;
  manifestHash: string;
  status:
    | "dispatching"
    | "dispatched"
    | "dispatch_uncertain"
    | "binding"
    | "bound"
    | "inspecting"
    | "complete"
    | "blocked";
  runId?: string;
  result?: { pass: boolean; fingerprint: string };
};
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<unknown>;
  transaction<T>(callback: (store: Store) => Promise<T>): Promise<T>;
}
export type Dependencies = {
  config: Config;
  store: Store;
  auth: Auth;
  verify: (token: string, audience: string) => Promise<Record<string, unknown>>;
  transport?: typeof fetch;
  now?: () => number;
};
export class Service {
  private github: GitHub;
  private now: () => number;
  constructor(private deps: Dependencies) {
    this.github = new GitHub(deps.config, deps.auth, deps.transport);
    this.now = deps.now ?? Date.now;
  }
  async create(input: unknown) {
    object(input);
    exact(input, ["idempotency_key", "manifest"]);
    requireThat(
      typeof input.idempotency_key === "string" &&
        uuid.test(input.idempotency_key),
    );
    const manifest = validateManifest(
      input.manifest,
      this.deps.config,
      this.now(),
    );
    const manifestHash = await fingerprint(manifest);
    const configHash = await fingerprint(this.deps.config);
    const outcome = await this.deps.store.transaction(async (store) => {
      const previous = await store.get<RecordState>(
        `request:${input.idempotency_key}`,
      );
      if (previous) {
        requireThat(
          previous.manifestHash === manifestHash &&
            previous.configHash === configHash,
        );
        return { record: previous, fresh: false };
      }
      const hour = Math.floor(this.now() / 3_600_000);
      const rate = await store.get<{ hour: number; count: number }>("rate");
      const count = rate?.hour === hour ? rate.count : 0;
      requireThat(count < 10);
      const record: RecordState = {
        id: input.idempotency_key as string,
        manifest,
        manifestHash,
        configHash,
        status: "dispatching",
      };
      await store.put("rate", { hour, count: count + 1 });
      await store.put(`request:${record.id}`, record);
      return { record, fresh: true };
    });
    if (!outcome.fresh) return this.summary(outcome.record);
    // Durable intent exists before the external POST. Never retry an ambiguous dispatch.
    try {
      await this.github.request(
        "POST",
        `actions/workflows/${this.deps.config.workflowId}/dispatches`,
        { ref: "main", inputs: { request_id: outcome.record.id } },
      );
      await this.deps.store.transaction(async (store) => {
        const record = await store.get<RecordState>(
          `request:${outcome.record.id}`,
        );
        if (record?.status === "dispatching") {
          record.status = "dispatched";
          await store.put(`request:${record.id}`, record);
        }
      });
    } catch {
      await this.deps.store.transaction(async (store) => {
        const record = await store.get<RecordState>(
          `request:${outcome.record.id}`,
        );
        if (record && ["dispatching", "dispatched"].includes(record.status)) {
          record.status = "dispatch_uncertain";
          await store.put(`request:${record.id}`, record);
        }
      });
    }
    return this.status(outcome.record.id);
  }
  private summary(record: RecordState) {
    return {
      request_id: record.id,
      status:
        record.manifest.expires_at <= this.now() ? "expired" : record.status,
      ...(record.runId ? { run_id: record.runId } : {}),
    };
  }
  async status(id: string) {
    requireThat(uuid.test(id));
    const record = await this.deps.store.get<RecordState>(`request:${id}`);
    requireThat(record);
    return this.summary(record);
  }
  async claim(input: unknown, token: string) {
    object(input);
    exact(input, ["request_id", "phase"]);
    requireThat(
      typeof input.request_id === "string" &&
        uuid.test(input.request_id) &&
        (input.phase === "preflight" || input.phase === "inspect"),
    );
    const phase = input.phase;
    const claims = await this.deps.verify(token, this.deps.config.audience);
    const record = await this.deps.store.transaction(async (store) => {
      const record = await store.get<RecordState>(
        `request:${input.request_id}`,
      );
      requireThat(
        record &&
          record.manifest.expires_at > this.now() &&
          record.configHash === (await fingerprint(this.deps.config)) &&
          record.manifestHash === (await fingerprint(record.manifest)),
      );
      claimsValid(claims, this.deps.config, record.manifest, phase);
      if (phase === "preflight") {
        requireThat(
          ["dispatching", "dispatched"].includes(record.status) &&
            !record.runId,
        );
        record.runId = claims.run_id as string;
        record.status = "binding";
        const used = await store.get<string>(`run:${record.runId}`);
        requireThat(!used);
        await store.put(`run:${record.runId}`, record.id);
      } else {
        requireThat(
          record.status === "bound" && record.runId === claims.run_id,
        );
        record.status = "inspecting";
      }
      await store.put(`request:${record.id}`, record);
      return record;
    });
    try {
      await this.liveRun(record);
      if (phase === "inspect") {
        await this.approved(record);
        // Re-read metadata after approval/config validation, directly before the read-only effects.
        await this.liveRun(record);
        requireThat(record.manifest.expires_at > this.now());
        const results = [];
        for (const alias of record.manifest.targets) {
          const endpoint = this.deps.config.targets[alias];
          const version = await this.inspect(
            endpoint.version,
            true,
            record.manifest.source_sha,
            record.manifest.expires_at,
          );
          const health = await this.inspect(
            endpoint.health,
            false,
            record.manifest.source_sha,
            record.manifest.expires_at,
          );
          results.push({
            pass: version.pass && health.pass,
            version: version.fingerprint,
            health: health.fingerprint,
          });
        }
        requireThat(record.manifest.expires_at > this.now());
        record.result = {
          pass: results.every((r) => r.pass),
          fingerprint: await fingerprint(results),
        };
        // A completed read is not a passing inspection. Keep the workflow red
        // and retain only the private normalized failed result on a mismatch.
        requireThat(record.result.pass);
        record.status = "complete";
      } else record.status = "bound";
      await this.deps.store.put(`request:${record.id}`, record);
      return { accepted: true };
    } catch {
      record.status = "blocked";
      await this.deps.store.put(`request:${record.id}`, record);
      throw new Denied();
    }
  }
  private async liveRun(record: RecordState) {
    const run = await this.github.request<Run>(
      "GET",
      `actions/runs/${record.runId}`,
    );
    runValid(run, this.deps.config, record.manifest, record.runId!);
  }
  private async approved(record: RecordState) {
    const environment = await this.github.request<Protection>(
      "GET",
      "environments/production-inspection",
    );
    const policies = await this.github.request<{
      total_count: number;
      branch_policies: Array<{ name: string; type: string }>;
    }>(
      "GET",
      "environments/production-inspection/deployment-branch-policies?per_page=100",
    );
    environmentValid(environment, policies, this.deps.config.reviewerId);
    const approvals = await this.github.request<Approval[]>(
      "GET",
      `actions/runs/${record.runId}/approvals`,
    );
    approvalValid(approvals, this.deps.config, environment.id);
    const jobs = await this.github.request<{
      total_count: number;
      jobs: Array<{ name: string; status: string; conclusion: string | null }>;
    }>("GET", `actions/runs/${record.runId}/attempts/1/jobs?per_page=100`);
    requireThat(
      jobs.total_count === 2 &&
        jobs.jobs.length === 2 &&
        jobs.jobs.some(
          (j) =>
            j.name === "preflight" &&
            j.status === "completed" &&
            j.conclusion === "success",
        ) &&
        jobs.jobs.some(
          (j) =>
            j.name === "inspect" &&
            j.status === "in_progress" &&
            j.conclusion === null,
        ),
    );
  }
  private async inspect(
    raw: string,
    version: boolean,
    expectedSha: string,
    expiresAt: number,
  ) {
    requireThat(expiresAt > this.now());
    const url = publicEndpoint(raw);
    // Worker fetch has no browser cookie jar. Send no Authorization or Cookie headers.
    const response = await (this.deps.transport ?? fetch)(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
      headers: { Accept: "application/json" },
    });
    requireThat(
      response.status === 200 &&
        response.headers.get("content-type")?.split(";")[0].trim() ===
          "application/json",
    );
    const body: unknown = JSON.parse(await boundedText(response, 4096));
    object(body);
    // Never persist raw body, text, URL, or echoed untrusted values.
    const pass = version
      ? body.source_sha === expectedSha
      : body.status === "ok";
    return {
      pass,
      fingerprint: await fingerprint(
        version ? { pass, source_matches: pass } : { pass },
      ),
    };
  }
}

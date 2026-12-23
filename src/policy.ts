export class Denied extends Error {
  constructor() {
    super("Request denied");
  }
}
export function requireThat(value: unknown): asserts value {
  if (!value) throw new Denied();
}
export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const sha = /^[0-9a-f]{40}$/;
export type Manifest = {
  operation: "read_only_inspection";
  source_sha: string;
  controller_sha: string;
  rollback_sha: string;
  targets: string[];
  expires_at: number;
  artifact_digest?: string;
};
export type Targets = Record<string, { version: string; health: string }>;
export type Config = {
  repository: string;
  repositoryId: string;
  workflowId: number;
  workflowPath: string;
  botId: string;
  reviewerId: string;
  audience: string;
  targets: Targets;
};
export function object(
  value: unknown,
): asserts value is Record<string, unknown> {
  requireThat(value && typeof value === "object" && !Array.isArray(value));
}
export function exact(value: Record<string, unknown>, keys: string[]) {
  requireThat(Object.keys(value).every((key) => keys.includes(key)));
}
export function publicEndpoint(raw: string): string {
  const url = new URL(raw);
  requireThat(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      /^[a-z][a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) &&
      !/(^|\.)(localhost|local|internal|test|invalid|example)$/.test(
        url.hostname,
      ),
  );
  return url.href;
}
export function validateManifest(
  value: unknown,
  config: Config,
  now: number,
): Manifest {
  object(value);
  exact(value, [
    "operation",
    "source_sha",
    "controller_sha",
    "rollback_sha",
    "targets",
    "expires_at",
    "artifact_digest",
  ]);
  requireThat(value.operation === "read_only_inspection");
  for (const key of ["source_sha", "controller_sha", "rollback_sha"])
    requireThat(
      typeof value[key] === "string" && sha.test(value[key] as string),
    );
  requireThat(
    Number.isSafeInteger(value.expires_at) &&
      (value.expires_at as number) > now &&
      (value.expires_at as number) <= now + 30 * 60_000,
  );
  requireThat(
    Array.isArray(value.targets) &&
      value.targets.length > 0 &&
      value.targets.length <= 4,
  );
  const targets = value.targets as unknown[];
  requireThat(
    targets.every(
      (alias) =>
        typeof alias === "string" &&
        /^[a-z][a-z0-9_-]{0,31}$/.test(alias) &&
        Object.hasOwn(config.targets, alias),
    ),
  );
  requireThat(new Set(targets).size === targets.length);
  requireThat(
    value.artifact_digest === undefined ||
      (typeof value.artifact_digest === "string" &&
        /^sha256:[0-9a-f]{64}$/.test(value.artifact_digest)),
  );
  return {
    operation: "read_only_inspection",
    source_sha: value.source_sha as string,
    controller_sha: value.controller_sha as string,
    rollback_sha: value.rollback_sha as string,
    targets: (targets as string[]).slice().sort(),
    expires_at: value.expires_at as number,
    ...(value.artifact_digest
      ? { artifact_digest: value.artifact_digest as string }
      : {}),
  };
}
export async function fingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
}
export function claimsValid(
  c: Record<string, unknown>,
  config: Config,
  manifest: Manifest,
  phase: "preflight" | "inspect",
) {
  const workflowRef = `${config.repository}/${config.workflowPath}@refs/heads/main`;
  requireThat(
    c.repository === config.repository &&
      c.repository_id === config.repositoryId &&
      c.workflow_ref === workflowRef &&
      c.workflow_sha === manifest.controller_sha &&
      c.sha === manifest.controller_sha &&
      c.ref === "refs/heads/main" &&
      c.event_name === "workflow_dispatch" &&
      c.actor_id === config.botId &&
      c.run_attempt === "1" &&
      typeof c.run_id === "string" &&
      /^[1-9][0-9]{0,19}$/.test(c.run_id) &&
      c.sub ===
        `repo:${config.repository}:${phase === "preflight" ? "ref:refs/heads/main" : "environment:production-inspection"}`,
  );
}
export type Run = {
  id: number;
  run_attempt: number;
  workflow_id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  actor: { id: number };
  triggering_actor: { id: number };
  repository: { id: number; full_name: string };
  path: string;
};
export function runValid(
  run: Run,
  config: Config,
  manifest: Manifest,
  runId: string,
) {
  requireThat(
    String(run.id) === runId &&
      run.run_attempt === 1 &&
      run.workflow_id === config.workflowId &&
      run.head_sha === manifest.controller_sha &&
      run.head_branch === "main" &&
      run.event === "workflow_dispatch" &&
      run.status === "in_progress" &&
      run.conclusion === null &&
      String(run.actor.id) === config.botId &&
      String(run.triggering_actor.id) === config.botId &&
      String(run.repository.id) === config.repositoryId &&
      run.repository.full_name === config.repository &&
      run.path === config.workflowPath,
  );
}
export type Protection = {
  id: number;
  name: string;
  can_admins_bypass: boolean;
  protection_rules: Array<{
    type: string;
    prevent_self_review?: boolean;
    reviewers?: Array<{
      type: string;
      reviewer: { id: number; type?: string };
    }>;
  }>;
  deployment_branch_policy: {
    protected_branches: boolean;
    custom_branch_policies: boolean;
  } | null;
};
export function environmentValid(
  env: Protection,
  policies: {
    total_count: number;
    branch_policies: Array<{ name: string; type?: string }>;
  },
  reviewerId: string,
) {
  const rules = env.protection_rules.filter(
    (rule) => rule.type === "required_reviewers",
  );
  requireThat(
    env.name === "production-inspection" &&
      Number.isSafeInteger(env.id) &&
      env.can_admins_bypass === false &&
      rules.length === 1 &&
      rules[0].prevent_self_review === true &&
      rules[0].reviewers?.length === 1 &&
      rules[0].reviewers[0].type === "User" &&
      String(rules[0].reviewers[0].reviewer.id) === reviewerId &&
      env.deployment_branch_policy?.protected_branches === false &&
      env.deployment_branch_policy.custom_branch_policies === true &&
      policies.total_count === 1 &&
      policies.branch_policies.length === 1 &&
      policies.branch_policies[0].name === "main" &&
      policies.branch_policies[0].type === "branch",
  );
}
export type Approval = {
  state: string;
  user: { id: number; type: string };
  environments: Array<{ id: number; name: string }>;
};
export function approvalValid(
  approvals: Approval[],
  config: Config,
  environmentId: number,
) {
  requireThat(
    config.reviewerId !== config.botId &&
      Array.isArray(approvals) &&
      approvals.length === 1,
  );
  const approval = approvals[0];
  requireThat(
    approval.state === "approved" &&
      approval.user.type === "User" &&
      String(approval.user.id) === config.reviewerId &&
      String(approval.user.id) !== config.botId &&
      approval.environments.length === 1 &&
      approval.environments[0].id === environmentId &&
      approval.environments[0].name === "production-inspection",
  );
}
export async function boundedText(
  response: Pick<Response, "body">,
  limit: number,
  timeoutMs = 5_000,
): Promise<string> {
  requireThat(response.body);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Denied()), timeoutMs);
  });
  const read = async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      requireThat(size <= limit);
      chunks.push(value);
    }
  };
  try {
    await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
    // Cancel without waiting for a potentially uncooperative upstream.
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
    bytes,
  );
}

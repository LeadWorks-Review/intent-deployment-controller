import { appAuth, verifyOidc } from "./github";
import {
  boundedText,
  object,
  publicEndpoint,
  requireThat,
  type Config,
} from "./policy";
import { Service, type Store } from "./service";

export interface Env {
  BROKER: DurableObjectNamespace;
  ENABLED?: string;
  BOUNDARY_VERIFIED?: string;
  CALLER_SECRET?: string;
  APP_PRIVATE_KEY?: string;
  APP_ID?: string;
  INSTALLATION_ID?: string;
  REPOSITORY?: string;
  REPOSITORY_ID?: string;
  WORKFLOW_ID?: string;
  WORKFLOW_PATH?: string;
  EXPECTED_BOT_ID?: string;
  HUMAN_REVIEWER_ID?: string;
  OIDC_AUDIENCE?: string;
  TARGETS_JSON?: string;
}
function config(env: Env): Config {
  requireThat(env.ENABLED === "true" && env.BOUNDARY_VERIFIED === "true");
  for (const value of [
    env.CALLER_SECRET,
    env.APP_PRIVATE_KEY,
    env.APP_ID,
    env.INSTALLATION_ID,
    env.REPOSITORY_ID,
    env.WORKFLOW_ID,
    env.EXPECTED_BOT_ID,
    env.HUMAN_REVIEWER_ID,
    env.OIDC_AUDIENCE,
    env.TARGETS_JSON,
  ])
    requireThat(value);
  requireThat(
    env.CALLER_SECRET!.length >= 32 &&
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.REPOSITORY ?? "") &&
      env.WORKFLOW_PATH === ".github/workflows/inspection.yml",
  );
  for (const value of [
    env.APP_ID,
    env.INSTALLATION_ID,
    env.REPOSITORY_ID,
    env.WORKFLOW_ID,
    env.EXPECTED_BOT_ID,
    env.HUMAN_REVIEWER_ID,
  ])
    requireThat(/^[1-9][0-9]{0,14}$/.test(value!));
  requireThat(env.EXPECTED_BOT_ID !== env.HUMAN_REVIEWER_ID);
  const targets: unknown = JSON.parse(env.TARGETS_JSON!);
  object(targets);
  requireThat(
    Object.keys(targets).length > 0 && Object.keys(targets).length <= 32,
  );
  for (const [alias, target] of Object.entries(targets)) {
    requireThat(/^[a-z][a-z0-9_-]{0,31}$/.test(alias));
    object(target);
    requireThat(
      Object.keys(target).length === 2 &&
        typeof target.version === "string" &&
        typeof target.health === "string",
    );
    publicEndpoint(target.version);
    publicEndpoint(target.health);
  }
  return {
    repository: env.REPOSITORY!,
    repositoryId: env.REPOSITORY_ID!,
    workflowId: Number(env.WORKFLOW_ID),
    workflowPath: env.WORKFLOW_PATH!,
    botId: env.EXPECTED_BOT_ID!,
    reviewerId: env.HUMAN_REVIEWER_ID!,
    audience: env.OIDC_AUDIENCE!,
    targets: targets as Config["targets"],
  };
}
export const failure = () =>
  Response.json(
    { error: "Request denied" },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
export async function handle(
  request: Request,
  env: Env,
  service: Service,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    requireThat(!url.search && !url.hash);
    const authorization = request.headers.get("authorization") ?? "";
    requireThat(
      authorization.startsWith("Bearer ") &&
        authorization.length > 7 &&
        authorization.length <= 16_391,
    );
    const caller =
      authorization.startsWith("Bearer ") &&
      env.CALLER_SECRET &&
      authorization === `Bearer ${env.CALLER_SECRET}`;
    let result: unknown;
    if (
      request.method === "GET" &&
      /^\/v1\/requests\/[0-9a-f-]{36}$/.test(url.pathname)
    ) {
      requireThat(caller);
      result = await service.status(url.pathname.split("/").pop()!);
    } else {
      requireThat(
        request.method === "POST" &&
          url.pathname === "/v1/requests" &&
          request.headers.get("content-type")?.split(";")[0] ===
            "application/json",
      );
      const input: unknown = JSON.parse(await boundedText(request, 8192));
      if (caller) result = await service.create(input);
      else {
        requireThat(authorization.startsWith("Bearer "));
        result = await service.claim(input, authorization.slice(7));
      }
    }
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return failure();
  }
}
export class Broker {
  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}
  async fetch(request: Request) {
    try {
      const settings = config(this.env);
      const service = new Service({
        config: settings,
        store: this.state.storage as unknown as Store,
        auth: appAuth(
          this.env.APP_ID!,
          this.env.INSTALLATION_ID!,
          this.env.APP_PRIVATE_KEY!,
        ),
        verify: verifyOidc,
      });
      return await handle(request, this.env, service);
    } catch {
      return failure();
    }
  }
}
export default {
  async fetch(request: Request, env: Env) {
    try {
      config(env);
      // One strongly consistent object serializes all idempotency/rate/run transactions.
      return await env.BROKER.get(env.BROKER.idFromName("broker-v1")).fetch(
        request,
      );
    } catch {
      return failure();
    }
  },
};

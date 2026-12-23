import { createAppAuth } from "@octokit/auth-app";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { boundedText, requireThat, type Config } from "./policy";

export type Auth = (options: {
  type: "installation";
  repositoryIds: number[];
  permissions: { actions: "write"; metadata: "read" };
}) => Promise<{ token: string }>;
export class GitHub {
  constructor(
    private config: Config,
    private auth: Auth,
    private transport: typeof fetch = fetch,
  ) {}
  async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    // The official library owns cached installation token expiry/renewal. No local token cache.
    const { token } = await this.auth({
      type: "installation",
      repositoryIds: [Number(this.config.repositoryId)],
      permissions: { actions: "write", metadata: "read" },
    });
    const response = await this.transport(
      `https://api.github.com/repos/${this.config.repository}/${path}`,
      {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
          "User-Agent": "approval-request-service",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    // Never expose an upstream error body, even to logs.
    requireThat(response.ok);
    if (response.status === 204) return undefined as T;
    requireThat(
      response.headers.get("content-type")?.includes("application/json"),
    );
    return JSON.parse(await boundedText(response, 262_144)) as T;
  }
}
export function appAuth(
  appId: string,
  installationId: string,
  privateKey: string,
): Auth {
  return createAppAuth({
    appId,
    installationId: Number(installationId),
    privateKey,
  }) as Auth;
}
const jwks = createRemoteJWKSet(
  new URL("https://token.actions.githubusercontent.com/.well-known/jwks"),
  { timeoutDuration: 5_000 },
);
export async function verifyOidc(
  token: string,
  audience: string,
): Promise<JWTPayload> {
  requireThat(token.length <= 16_384);
  const { payload } = await jwtVerify(token, jwks, {
    issuer: "https://token.actions.githubusercontent.com",
    audience,
    algorithms: ["RS256"],
    maxTokenAge: "5 minutes",
    requiredClaims: ["exp", "iat", "nbf", "sub", "jti"],
  });
  return payload;
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(".github/workflows/inspection.yml", "utf8");
// These literal runner blocks are intentionally exercised unchanged, through bash/node.
const blocks = [
  ...workflow.matchAll(/^        run: \|\n((?: {10}.*\n)+)/gm),
].map((m) =>
  m[1]
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n"),
);
const requestId = "12345678-1234-4123-8123-123456789012";
const stub = `
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.origin === 'https://oidc.service.org') {
      if (url.searchParams.get('audience') !== 'test-audience') throw new Error('Wrong audience');
      return Response.json({ value: 'synthetic-oidc-not-a-real-token' });
    }
    if (url.href !== 'https://broker.service.org/v1/requests' ||
        init.method !== 'POST' || init.redirect !== 'error' ||
        init.headers.Authorization !== 'Bearer synthetic-oidc-not-a-real-token') throw new Error('Unexpected request');
    const body = JSON.parse(init.body);
    if (body.request_id !== '${requestId}' || body.phase !== process.env.EXPECTED_PHASE) throw new Error('Wrong claim');
    if (process.env.FAKE_RESPONSE === 'deny') return Response.json({error:'Request denied'}, {status:403});
    if (process.env.FAKE_RESPONSE === 'html') return new Response('<html>not the API</html>');
    return Response.json({accepted:process.env.FAKE_RESPONSE !== 'false'});
  };
`;
function execute(
  block: string,
  phase: string,
  response: string,
  overrides: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-check-"));
  try {
    const preload = join(dir, "stub.mjs");
    writeFileSync(preload, stub);
    return spawnSync("bash", ["-e", "-o", "pipefail", "-c", block], {
      encoding: "utf8",
      timeout: 5000,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        NODE_OPTIONS: `--import=${preload}`,
        REQUEST_ID: requestId,
        BROKER_ORIGIN: "https://broker.service.org/",
        OIDC_AUDIENCE: "test-audience",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.service.org/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-local-only",
        EXPECTED_PHASE: phase,
        FAKE_RESPONSE: response,
        ...overrides,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
test("workflow is manual-only and carries no private checkout, cache, or artifacts", () => {
  assert.equal(blocks.length, 2);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(
    workflow,
    /^\s+(push|pull_request|pull_request_target|workflow_run|schedule):/m,
  );
  assert.doesNotMatch(
    workflow,
    /uses:|checkout|upload-artifact|actions\/cache/,
  );
  assert.match(workflow, /environment: production-inspection/);
  assert.equal((workflow.match(/runs-on: ubuntu-24.04/g) || []).length, 2);
});
for (const [i, phase] of ["preflight", "inspect"].entries()) {
  test(`${phase} actual runner script accepts a valid API claim`, () => {
    const result = execute(blocks[i], phase, "ok");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, "");
  });
  for (const response of ["deny", "html", "false"]) {
    test(`${phase} actual runner script rejects ${response} API response`, () => {
      const result = execute(blocks[i], phase, response);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, "Request denied\n");
      assert.equal(result.stdout, "");
    });
  }
  for (const overrides of [
    { REQUEST_ID: "$(echo invalid)" },
    { BROKER_ORIGIN: "http://broker.service.org/" },
    { BROKER_ORIGIN: "https://broker.service.org/?q=x" },
  ] as Record<string, string>[]) {
    test(`${phase} actual runner script rejects malformed input ${Object.keys(overrides)[0]}`, () => {
      const result = execute(blocks[i], phase, "ok", overrides);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, "Request denied\n");
      assert.equal(result.stdout, "");
    });
  }
}

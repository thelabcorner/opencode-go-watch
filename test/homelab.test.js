import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const compose = readFileSync(new URL("../compose.yml", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

test("homelab scheduler invokes both Go and Zen watcher namespaces", () => {
  assert.match(compose, /for path in check zen\/check/);
  assert.match(compose, /http:\/\/app:8787\/\$\$path/);
  assert.match(compose, /condition:\s*service_healthy/);
  assert.match(compose, /wrangler dev does not fire the Worker's scheduled\(\) handler/);
});

test("Docker liveness cannot deadlock semantic recovery", () => {
  assert.match(compose, /healthcheck:[\s\S]*http:\/\/127\.0\.0\.1:8787\/live/);
  assert.doesNotMatch(compose, /healthcheck:[\s\S]*http:\/\/127\.0\.0\.1:8787\/health/);
  assert.match(compose, /condition:\s*service_healthy/);
});

const verifier = readFileSync(new URL("../scripts/verify-deployment.mjs", import.meta.url), "utf8");

test("homelab deployment fails closed unless fresh Go and Zen economics are ready", () => {
  assert.match(workflow, /runs-on: \[self-hosted, homelab\]/);
  assert.match(workflow, /docker compose -f .*compose\.yml.* up -d --build --force-recreate/);
  assert.match(workflow, /docker exec opencode-go-watch node scripts\/verify-deployment\.mjs/);
  assert.match(workflow, /fresh Go\/Zen Console economics were not ready/);
  assert.match(verifier, /get\("\/health"\)/);
  assert.match(verifier, /get\("\/zen\/health"\)/);
  assert.match(verifier, /get\("\/catalog"\)/);
  assert.match(verifier, /get\("\/zen\/catalog"\)/);
  assert.match(verifier, /zen\.modelCount > 0/);
  assert.match(verifier, /catalog\.stale === false/);
  assert.match(verifier, /official-console-catalog/);
  assert.match(verifier, /"go", "go-plus", "go-teams"/);
});
